// ── Module service dummies into OSPF: the live half ─────────────────────────
//
// Gathers what `planServiceOspf()` needs from the host, sends its commands
// over vtysh, persists with `write memory`, then re-reads the running config
// to confirm the router really says what was sent. Never restarts FRR, never
// installs or enables it; see service-ospf.ts for the rules.
//
// Callers: every module that owns a service dummy, on configure (advertise),
// re-address (advertise the new prefix; the old one comes from the FRR state's
// mapping for that dummy, or `previous`) and uninstall (cidr: null).
// Best-effort by design: a module's own configure must never fail because
// the routing side declined, so the result is returned and logged, not thrown.

import * as fs from 'fs';
import * as yaml from 'js-yaml';
import pino from 'pino';
import { nsenter as hostNsenter } from '../../../infrastructure/network/dummy-interface';
import { mappingCidr, type MigrationState } from './frr-config-generator';
import { parseLiveOspf, vtyshArgs } from './ospf-live';
import { planServiceOspf, recordServiceMapping, parseIpBrAddr, type ServiceOspfPlan } from './service-ospf';

const logger = pino({ name: 'service-ospf' });

const HOST_STATE_FILE = '/proc/1/root/etc/open5gs-nms/frr-migration-state.json';
const HOST_SMF_YAML = '/proc/1/root/etc/open5gs/smf.yaml';

/** Everything this file does to the host. Replaceable for tests. */
export interface ServiceOspfHost {
  run(cmd: string, args: string[], timeoutMs?: number): Promise<{ stdout: string }>;
  readFile(path: string): string | null;
  writeFile(path: string, content: string): void;
}

const realHost: ServiceOspfHost = {
  run: (cmd, args, timeoutMs) => hostNsenter(cmd, args, timeoutMs),
  readFile: p => { try { return fs.existsSync(p) ? fs.readFileSync(p, 'utf-8') : null; } catch { return null; } },
  writeFile: (p, c) => fs.writeFileSync(p, c, 'utf-8'),
};

let injected: ServiceOspfHost | null = null;
/** Tests only. With none injected, a jest run never reaches the real host. */
export function setServiceOspfHost(h: ServiceOspfHost | null): void { injected = h; }
function host(): ServiceOspfHost | null {
  if (injected) return injected;
  // A module test that reaches a configure path must not run vtysh against
  // whatever router the test machine happens to be.
  if (process.env.NODE_ENV === 'test') return null;
  return realHost;
}
const nsenter = (cmd: string, args: string[] = [], timeoutMs?: number): Promise<{ stdout: string }> => {
  const h = host();
  return h ? h.run(cmd, args, timeoutMs) : Promise.reject(new Error('no host'));
};

export interface ServiceOspfResult extends Omit<ServiceOspfPlan, 'action'> {
  action: ServiceOspfPlan['action'] | 'failed';
}

function readState(): MigrationState | null {
  const raw = host()?.readFile(HOST_STATE_FILE) ?? null;
  if (!raw) return null;
  try { return JSON.parse(raw) as MigrationState; } catch { return null; }
}

function uePools(state: MigrationState | null): string[] {
  const pools = (state?.ueSubnets ?? []).map(u => u.subnet);
  try {
    const doc = yaml.load(host()?.readFile(HOST_SMF_YAML) ?? '') as { smf?: { session?: Array<{ subnet?: unknown }> } };
    for (const s of doc?.smf?.session ?? []) if (typeof s.subnet === 'string') pools.push(s.subnet);
  } catch { /* no smf.yaml: nothing more to exclude */ }
  return pools;
}

/** The dummy that carries `ip` with exactly `prefix`, or null (an L2 NIC, lo, absent). */
export async function dummyCarrying(ip: string, prefix = 32): Promise<string | null> {
  const { stdout } = await nsenter('ip', ['-br', 'addr']).catch(() => ({ stdout: '' }));
  for (const [name, addrs] of parseIpBrAddr(stdout)) {
    if (name.startsWith('dummy-') && addrs.includes(`${ip}/${prefix}`)) return name;
  }
  return null;
}

let chain: Promise<unknown> = Promise.resolve();

export function syncServiceOspf(opts: {
  service: string;
  dummyName: string;
  /** What the dummy carries now; null when the module is going away. */
  cidr: string | null;
  previous?: string[];
  write?: (s: string) => void;
}): Promise<ServiceOspfResult> {
  const run = chain.then((): Promise<ServiceOspfResult> => doSync(opts), (): Promise<ServiceOspfResult> => doSync(opts));
  chain = run.catch(() => undefined);
  return run;
}

async function doSync(opts: {
  service: string; dummyName: string; cidr: string | null; previous?: string[]; write?: (s: string) => void;
}): Promise<ServiceOspfResult> {
  const write = opts.write ?? ((): void => {});
  const skip = (reason: string): ServiceOspfResult => ({ action: 'skip', reason, commands: [], changes: [] });
  if (!host()) return skip('no host (test run)');
  try {
    const daemons = await nsenter('vtysh', ['-c', 'show daemons']).then(r => r.stdout).catch(() => null);
    if (daemons === null) return skip('FRR is not installed');
    const state = readState();
    const { stdout: running } = await nsenter('vtysh', ['-c', 'show running-config']).catch(() => ({ stdout: '' }));
    const { stdout: ipBr } = await nsenter('ip', ['-br', 'addr']).catch(() => ({ stdout: '' }));

    const fromState = (state?.serviceMappings ?? [])
      .filter(m => m.dummyName === opts.dummyName).map(mappingCidr)
      .filter(c => c !== opts.cidr);
    const plan = planServiceOspf({
      runningConfig: running,
      ospfdRunning: /\bospfd\b/.test(daemons),
      phase: state?.phase ?? null,
      ipBrAddr: ipBr,
      uePools: uePools(state),
      advertise: opts.cidr ? [{ dummyName: opts.dummyName, cidr: opts.cidr }] : [],
      withdraw: [...(opts.previous ?? []), ...fromState],
    });
    if (plan.action === 'skip') return plan;
    if (plan.action === 'refused') {
      logger.warn({ service: opts.service, reason: plan.reason }, 'left OSPF unchanged');
      write(`OSPF: left unchanged, ${plan.reason}\n`);
      return plan;
    }

    if (plan.action === 'apply') {
      await nsenter('vtysh', vtyshArgs(plan.commands), 60000);
      await nsenter('vtysh', ['-c', 'write memory'], 60000);
      const after = parseLiveOspf((await nsenter('vtysh', ['-c', 'show running-config'])).stdout);
      const nets = new Set(after.networks.map(n => n.cidr));
      const missing = plan.changes.filter(c => c.startsWith('+ ')).map(c => c.slice(2)).filter(c => !nets.has(c));
      const stuck = plan.changes.filter(c => c.startsWith('- ')).map(c => c.slice(2)).filter(c => nets.has(c));
      if (missing.length || stuck.length) {
        const reason = `router does not show the change (missing ${missing.join(', ') || 'none'}, still present ${stuck.join(', ') || 'none'})`;
        logger.error({ service: opts.service, reason }, 'OSPF change did not take');
        return { ...plan, action: 'failed', reason };
      }
      logger.info({ service: opts.service, changes: plan.changes }, 'OSPF updated incrementally (no restart)');
      write(`OSPF: ${plan.changes.join(', ')} (vtysh + write memory, no restart)\n`);
    }

    // Keep the FRR page's state in step, so a regeneration there keeps the
    // statement. Written only when it actually differs.
    if (state) {
      const next = recordServiceMapping(state, opts.service, opts.dummyName, opts.cidr);
      if (next) {
        next.updatedAt = new Date().toISOString();
        host()?.writeFile(HOST_STATE_FILE, JSON.stringify(next, null, 2));
      }
    }
    return plan;
  } catch (err) {
    logger.error({ service: opts.service, err: String(err) }, 'OSPF service sync failed');
    return { action: 'failed', reason: String(err), commands: [], changes: [] };
  }
}

/**
 * For a module that binds an address it did not create the interface for
 * (IMS P-CSCF, MMSC, BIND, core NFs): advertise it when, and only when, it
 * sits on a `dummy-*` interface. On an L2 host it is on the NIC and this
 * does nothing.
 */
export async function syncServiceAddressOspf(service: string, ip: string, write?: (s: string) => void): Promise<ServiceOspfResult | null> {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip) || ip.startsWith('127.')) return null;
  const dummy = await dummyCarrying(ip);
  if (!dummy) return null;
  return syncServiceOspf({ service, dummyName: dummy, cidr: `${ip}/32`, write });
}

/**
 * True only on a host the NMS already routes with OSPF — the same three
 * guards the planner applies. For a caller that would otherwise create an
 * interface purely so OSPF can advertise it (the SecGW pool): on any other
 * host that interface would be clutter.
 */
export async function nmsOspfActive(): Promise<boolean> {
  const daemons = await nsenter('vtysh', ['-c', 'show daemons']).then(r => r.stdout).catch(() => '');
  if (!/\bospfd\b/.test(daemons)) return false;
  if (readState()?.phase !== 'CUTOVER_COMPLETE') return false;
  const { stdout } = await nsenter('vtysh', ['-c', 'show running-config']).catch(() => ({ stdout: '' }));
  return parseLiveOspf(stdout).ospf;
}
