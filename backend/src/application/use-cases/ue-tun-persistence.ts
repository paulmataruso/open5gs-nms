/**
 * Every UPF session `dev:` needs an address and an UP link, or the UPF cannot
 * write a single decapsulated packet into it.
 *
 * Found end-to-end on a fresh EasyCore host, 2027-01-01: a 5G UE registered
 * and got 10.45.0.2, its uplink GTP-U reached the UPF, and upf.log filled
 * with `ogs_write() failed (5:Input/output error)` / `ogs_tun_write()
 * failed`. ogstun existed (upfd creates the device itself when it is absent)
 * but had no address and its link was DOWN. On Linux the UPF never assigns
 * the address; the stock `open5gs-upf` .deb ships
 * `/etc/systemd/network/99-open5gs.{netdev,network}` for that, and EasyCore
 * installs no .deb — `install-default-configs.sh` copies the NF yamls only.
 * So no fresh EasyCore host has ever carried UE data without a hand fix.
 *
 * The same gap hit IMS: Configure creates ogstun2 with a one-off
 * `ip tuntap add`, which a reboot forgets — upfd then recreates the device
 * bare and every IMS session is dead until someone re-runs Configure.
 *
 * This reconciles the invariant from upf.yaml itself rather than installing
 * a copy of the stock file, so a changed pool or a new DNN device is covered
 * too: for each `dev`, every session's gateway/prefix. Ownership rules:
 *  - a device that any networkd file already names (stock 99-open5gs.*, or an
 *    operator's own) is left entirely alone;
 *  - otherwise the NMS writes `10-nms-<dev>.{netdev,network}` — the pair the
 *    TUN Interfaces page already manages, so it lists them;
 *  - an NMS-owned .network whose addresses no longer match upf.yaml is
 *    rewritten, since nobody else owns it.
 * The live device is then given its addresses and brought up in place. It is
 * never deleted: upfd holds it open, and recreating it would cut every session.
 */
import * as yaml from 'js-yaml';
import pino from 'pino';
import { IHostExecutor } from '../../domain/interfaces/host-executor';

export const NETWORKD_DIR = '/etc/systemd/network';
const NMS_PREFIX = '10-nms-';
const NMS_HEADER = '# Managed by open5gs-nms — do not edit manually';
const DEV_RE = /^[A-Za-z0-9_.-]{1,15}$/;

/** dev -> the addresses (gateway/prefix) its sessions need, in upf.yaml order. */
export function upfTunAddresses(upfYaml: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let doc: unknown;
  try { doc = yaml.load(upfYaml); } catch { return out; }
  const sessions = (doc as { upf?: { session?: unknown } } | null)?.upf?.session;
  if (!Array.isArray(sessions)) return out;
  for (const s of sessions as Array<{ subnet?: unknown; gateway?: unknown; dev?: unknown }>) {
    const subnet = typeof s?.subnet === 'string' ? s.subnet.trim() : '';
    const dev = typeof s?.dev === 'string' && s.dev ? s.dev : 'ogstun';
    if (!subnet.includes('/') || !DEV_RE.test(dev)) continue;
    const prefix = subnet.split('/')[1];
    let gw = typeof s?.gateway === 'string' ? s.gateway.trim() : '';
    if (!gw && !subnet.includes(':')) {
      // Open5GS's own default: the first host of the subnet.
      const o = subnet.split('/')[0].split('.').map(Number);
      if (o.length === 4 && o.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) {
        const bits = Number(prefix);
        const base = ((((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0) & (bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0)) >>> 0;
        const h = (base + 1) >>> 0;
        gw = [h >>> 24, (h >>> 16) & 255, (h >>> 8) & 255, h & 255].join('.');
      }
    }
    if (!gw) continue;
    const list = out.get(dev) ?? [];
    const addr = `${gw}/${prefix}`;
    if (!list.includes(addr)) list.push(addr);
    out.set(dev, list);
  }
  return out;
}

export interface NetworkdFile { name: string; content: string }

/** Files whose [Match]/[NetDev] section names exactly this device. */
export function filesNaming(dev: string, files: NetworkdFile[]): NetworkdFile[] {
  const re = new RegExp(`^\\s*Name\\s*=\\s*(?:\\S+\\s+)*${dev.replace(/[.]/g, '\\.')}(?:\\s+\\S+)*\\s*$`, 'm');
  return files.filter(f => re.test(f.content));
}

export function tunNetdevContent(dev: string): string {
  return [NMS_HEADER, '[NetDev]', `Name=${dev}`, 'Kind=tun', ''].join('\n');
}

export function tunNetworkContent(dev: string, addresses: string[]): string {
  return [
    NMS_HEADER, '[Match]', `Name=${dev}`, '', '[Network]',
    ...addresses.map(a => `Address=${a}`),
    // A UE tun carries nothing until a UE attaches; it must never hold boot.
    '', '[Link]', 'RequiredForOnline=false', '',
  ].join('\n');
}

function addressesIn(content: string): string[] {
  return [...content.matchAll(/^\s*Address\s*=\s*(\S+)\s*$/gm)].map(m => m[1]).sort();
}

/** Addresses (with prefix) from `ip -o addr show` output. */
export function liveAddresses(ipOutput: string): string[] {
  return [...ipOutput.matchAll(/\binet6?\s+(\S+)/g)].map(m => m[1]);
}

export interface TunWrite { path: string; content: string }

/** Which NMS-owned files to (re)write so every device is persisted. */
export function planTunPersistence(wanted: Map<string, string[]>, files: NetworkdFile[]): TunWrite[] {
  const writes: TunWrite[] = [];
  for (const [dev, addrs] of wanted) {
    const naming = filesNaming(dev, files);
    const nmsNetwork = `${NMS_PREFIX}${dev}.network`;
    const foreign = naming.filter(f => !(f.name.startsWith(NMS_PREFIX) && f.content.includes(NMS_HEADER)));
    if (foreign.length > 0) continue;
    if (!naming.some(f => f.name === `${NMS_PREFIX}${dev}.netdev`)) {
      writes.push({ path: `${NETWORKD_DIR}/${NMS_PREFIX}${dev}.netdev`, content: tunNetdevContent(dev) });
    }
    const current = naming.find(f => f.name === nmsNetwork);
    if (!current || addressesIn(current.content).join(',') !== [...addrs].sort().join(',')) {
      writes.push({ path: `${NETWORKD_DIR}/${nmsNetwork}`, content: tunNetworkContent(dev, addrs) });
    }
  }
  return writes;
}

export interface TunPersistenceResult { written: string[]; fixedLive: string[]; error?: string }

export async function ensureUpfTunDevices(
  hostExecutor: IHostExecutor, logger: pino.Logger,
): Promise<TunPersistenceResult> {
  const result: TunPersistenceResult = { written: [], fixedLive: [] };
  try {
    const upf = await hostExecutor.executeCommand('cat', ['/etc/open5gs/upf.yaml'], 10000, { expectedFailure: true });
    if (upf.exitCode !== 0) return result;
    const wanted = upfTunAddresses(upf.stdout);
    if (wanted.size === 0) return result;

    const listing = await hostExecutor.executeCommand('bash', ['-c',
      `for f in ${NETWORKD_DIR}/*.netdev ${NETWORKD_DIR}/*.network /run/systemd/network/*.netdev /run/systemd/network/*.network /usr/lib/systemd/network/*.netdev /lib/systemd/network/*.netdev; do ` +
      `[ -f "$f" ] || continue; printf '\\x1e%s\\x1f' "$(basename "$f")"; cat "$f"; done`], 10000, { expectedFailure: true });
    const files: NetworkdFile[] = listing.stdout.split('\x1e').filter(Boolean).map(chunk => {
      const [name, content = ''] = chunk.split('\x1f');
      return { name, content };
    });

    for (const w of planTunPersistence(wanted, files)) {
      const b64 = Buffer.from(w.content).toString('base64');
      const r = await hostExecutor.executeCommand('bash', ['-c', `install -d -m 0755 ${NETWORKD_DIR} && echo '${b64}' | base64 -d > ${w.path}.nms-tmp && chmod 0644 ${w.path}.nms-tmp && mv ${w.path}.nms-tmp ${w.path}`]);
      if (r.exitCode !== 0) throw new Error(`writing ${w.path}: ${r.stderr.trim()}`);
      result.written.push(w.path);
    }
    if (result.written.length > 0) {
      await hostExecutor.executeCommand('networkctl', ['reload'], 15000, { expectedFailure: true }).catch(() => undefined);
    }

    // Live state: whoever owns the files, the device must carry its addresses
    // and be UP now, not only after the next boot.
    for (const [dev, addrs] of wanted) {
      const show = await hostExecutor.executeCommand('ip', ['-o', 'addr', 'show', 'dev', dev], 10000, { expectedFailure: true });
      if (show.exitCode !== 0) continue; // absent: upfd creates it, networkd configures it
      const link = await hostExecutor.executeCommand('ip', ['-o', 'link', 'show', 'dev', dev], 10000, { expectedFailure: true });
      const have = liveAddresses(show.stdout);
      const missing = addrs.filter(a => !have.includes(a));
      const down = !/[<,]UP[,>]/.test(link.stdout);
      if (missing.length === 0 && !down) continue;
      for (const a of missing) {
        await hostExecutor.executeCommand('ip', [a.includes(':') ? '-6' : '-4', 'addr', 'replace', a, 'dev', dev]);
      }
      if (down) await hostExecutor.executeCommand('ip', ['link', 'set', dev, 'up']);
      result.fixedLive.push(dev);
    }
    if (result.written.length || result.fixedLive.length) {
      logger.info(result, 'UE tun devices: persisted and brought up (see ue-tun-persistence.ts)');
    }
  } catch (err) {
    result.error = String(err);
    logger.warn({ err: result.error }, 'UE tun device reconcile failed');
  }
  return result;
}
