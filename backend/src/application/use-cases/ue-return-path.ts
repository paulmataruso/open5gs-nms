/**
 * Every UE pool needs a return path — routed or host-NAT (see
 * frr/ue-subnet-mode.ts, which states the rule: having NEITHER is a silent
 * outage). Nothing guaranteed one on a fresh install.
 *
 * Found end-to-end on a fresh host, 2027-01-01: UEs attached and got an
 * address, and no packet ever came back. The host had no MASQUERADE for any
 * pool, and Docker's FORWARD policy DROP swallowed the rest. Every piece that
 * COULD have provided it was opt-in or conditional:
 *
 *  - the Auto-Config wizard applies ip_forward + FORWARD accepts on every
 *    Apply, but only MASQUERADEs when its "Configure NAT" box is ticked, and
 *    that box defaults to off;
 *  - IMS Configure added the 10.46.0.0/24 MASQUERADE only in the same shell
 *    `||` branch that created ogstun2, so it never ran once upfd had created
 *    the device itself;
 *  - nothing at all covered the stock 10.45.0.0/16 pool on a host where the
 *    wizard was never run.
 *
 * This reconciles the one invariant instead: for every IPv4 pool in upf.yaml
 * that the live routing process does NOT advertise, the host forwards and NATs
 * it. A pool FRR advertises is left alone, so a routed deployment is never
 * NATed behind its back (the FRR page's UE-subnet toggle removes these rules
 * when it starts advertising a pool, and this does not fight it).
 *
 * Idempotent (every rule is -C checked before -A), never restarts an NF, and
 * runs at backend start and after IMS Configure adds its pool.
 */
import * as yaml from 'js-yaml';
import pino from 'pino';
import { IHostExecutor } from '../../domain/interfaces/host-executor';
import { planUeNatRules, ueNatRuleArgs, UeNatPool } from './host-tuning';

export const HOST_UPF_YAML_PATH = '/proc/1/root/etc/open5gs/upf.yaml';
/** The same file Auto-Config writes, with the same content, so they never disagree. */
export const UE_FORWARD_SYSCTL = '/etc/sysctl.d/99-open5gs-nat.conf';
export const UE_FORWARD_SYSCTL_CONTENT = [
  '# Open5GS UE data plane — written by NMS auto-config.',
  '# Required for ANY UE forwarding, with or without NAT.',
  'net.ipv4.ip_forward=1',
  'net.ipv6.conf.all.forwarding=1',
  'net.ipv6.conf.default.forwarding=1',
].join('\n') + '\n';

type SessionEntry = { subnet?: unknown; dev?: unknown };

/** The IPv4 pools upf.yaml serves, each with the tun device it lives on. */
export function upfIpv4Pools(upfYaml: string): UeNatPool[] {
  let doc: unknown;
  try { doc = yaml.load(upfYaml); } catch { return []; }
  const sessions = (doc as { upf?: { session?: unknown } } | null)?.upf?.session;
  if (!Array.isArray(sessions)) return [];
  const pools: UeNatPool[] = [];
  for (const s of sessions as SessionEntry[]) {
    const subnet = typeof s?.subnet === 'string' ? s.subnet.trim() : '';
    if (!subnet || subnet.includes(':')) continue;
    pools.push({ subnet, dev: typeof s?.dev === 'string' && s.dev ? s.dev : 'ogstun' });
  }
  return pools;
}

function ipv4ToInt(ip: string): number | null {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  // `>>> 0`: without it any first octet >= 128 goes negative (the ip-utils.ts bug class).
  return ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0;
}

function maskOf(bits: number): number {
  return bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
}

function parseCidr(cidr: string): { base: number; bits: number } | null {
  const [ip, bitsRaw] = cidr.split('/');
  const base = ipv4ToInt(ip);
  const bits = Number(bitsRaw ?? 32);
  if (base === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return null;
  return { base: (base & maskOf(bits)) >>> 0, bits };
}

/** True when `outer` contains all of `inner` (both IPv4 CIDRs). */
export function cidrContains(outer: string, inner: string): boolean {
  const o = parseCidr(outer);
  const i = parseCidr(inner);
  if (!o || !i || o.bits > i.bits) return false;
  return ((i.base & maskOf(o.bits)) >>> 0) === o.base;
}

/**
 * Prefixes the live FRR routing process advertises, from `show running-config`:
 * every `network` statement inside a `router ospf|eigrp|bgp` stanza (BGP's
 * address-family form nests them one level deeper, which a trimmed match covers).
 */
export function advertisedPrefixes(runningConfig: string): string[] {
  const out: string[] = [];
  let inRouter = false;
  for (const raw of (runningConfig ?? '').split('\n')) {
    const line = raw.trim();
    if (/^router\s+(ospf|eigrp|bgp)\b/.test(line)) { inRouter = true; continue; }
    if (!/^\s/.test(raw) && /^(exit|!|end)$/.test(line)) { inRouter = false; continue; }
    if (!inRouter) continue;
    const m = /^network\s+(\d+\.\d+\.\d+\.\d+\/\d+)/.exec(line);
    if (m) out.push(m[1]);
  }
  return out;
}

/** The pools with no routed return path, which must therefore be NATed here. */
export function poolsNeedingNat(pools: UeNatPool[], advertised: string[]): UeNatPool[] {
  return pools.filter(p => !advertised.some(a => cidrContains(a, p.subnet)));
}

export interface UeReturnPathResult {
  natted: string[];
  routed: string[];
  addedRules: string[];
  error?: string;
}

export async function ensureUePoolReturnPath(
  hostExecutor: IHostExecutor,
  logger: pino.Logger,
): Promise<UeReturnPathResult> {
  const result: UeReturnPathResult = { natted: [], routed: [], addedRules: [] };
  try {
    if (!(await hostExecutor.fileExists(HOST_UPF_YAML_PATH))) return result;
    const pools = upfIpv4Pools(await hostExecutor.readFile(HOST_UPF_YAML_PATH));
    if (pools.length === 0) return result;

    // No FRR, or FRR with no routing process, advertises nothing. A failed
    // vtysh (frr not installed) is the common fresh-host case, not an error.
    const frr = await hostExecutor.executeCommand('vtysh', ['-c', 'show running-config'], 10000, { expectedFailure: true })
      .catch(() => ({ stdout: '', stderr: '', exitCode: 1 }));
    const advertised = frr.exitCode === 0 ? advertisedPrefixes(frr.stdout) : [];
    const needNat = poolsNeedingNat(pools, advertised);
    result.routed = pools.filter(p => !needNat.includes(p)).map(p => p.subnet);
    result.natted = needNat.map(p => p.subnet);

    // Forwarding is needed by routed pools too.
    await hostExecutor.writeFile(`/proc/1/root${UE_FORWARD_SYSCTL}`, UE_FORWARD_SYSCTL_CONTENT);
    await hostExecutor.executeCommand('sysctl', ['-p', UE_FORWARD_SYSCTL]);

    const ensure = async (bin: string, check: string[], add: string[], label: string): Promise<void> => {
      const c = await hostExecutor.executeCommand(bin, check, 10000, { expectedFailure: true });
      if (c.exitCode === 0) return;
      const a = await hostExecutor.executeCommand(bin, add);
      if (a.exitCode !== 0) throw new Error(`${label}: ${a.stderr || `exit ${a.exitCode}`}`);
      result.addedRules.push(label);
    };
    for (const dev of [...new Set(pools.map(p => p.dev ?? 'ogstun'))]) {
      await ensure('iptables', ['-C', 'FORWARD', '-i', dev, '-j', 'ACCEPT'], ['-A', 'FORWARD', '-i', dev, '-j', 'ACCEPT'], `FORWARD accept in ${dev}`);
      await ensure('iptables', ['-C', 'FORWARD', '-o', dev, '-j', 'ACCEPT'], ['-A', 'FORWARD', '-o', dev, '-j', 'ACCEPT'], `FORWARD accept out ${dev}`);
    }
    for (const rule of planUeNatRules(needNat)) {
      await ensure(rule.bin, ueNatRuleArgs('-C', rule), ueNatRuleArgs('-A', rule), `NAT ${rule.subnet} ! -o ${rule.dev}`);
    }
    if (result.addedRules.length > 0) {
      // Persisted when iptables-persistent is present (a bootstrap
      // prerequisite); if absent, the next backend start re-asserts them.
      await hostExecutor.executeCommand('netfilter-persistent', ['save'], 30000, { expectedFailure: true }).catch(() => undefined);
      logger.info({ ...result }, 'UE pools: ensured a return path (host NAT for pools no routing process advertises)');
    }
  } catch (err) {
    result.error = String(err);
    logger.warn({ err: String(err) }, 'UE pools: could not ensure a return path');
  }
  return result;
}
