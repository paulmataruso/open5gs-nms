// ── Module service dummies into OSPF, pure ───────────────────────────────────
//
// A module that puts its service address on its own dummy interface (ePDG,
// PSTN external trunk, SecGW and its radio pool, and any IMS/MMSC/DNS/core
// address that sits on a dummy) advertises that address into the host's
// existing OSPF process by itself, and withdraws it again when the address
// moves or the module goes away.
//
// This file decides WHAT to send; `service-ospf-apply.ts` gathers the live
// facts and sends it. Keeping the decision pure is what lets a test run it
// against a verbatim copy of a real router's running-config and prove it sends
// nothing there.
//
// The rules, all load-bearing:
//
//  * Only on a host that is already routing OSPF through the NMS: ospfd
//    running, a `router ospf` stanza present, and the FRR migration at
//    CUTOVER_COMPLETE. Anything else (a flat L2 host, no FRR, a migration in
//    progress, an EIGRP/BGP deployment) is a silent skip. FRR is never
//    installed, enabled or started from here.
//  * Incremental only, over vtysh, then `write memory`: the method pattern #7
//    proved never disturbs an established adjacency. No restart, ever.
//  * Passive first, then `network`: a `network` statement is what enables OSPF
//    on an interface, so setting passive first means a dummy never sends one
//    hello. Adds before withdrawals, so a re-addressed service is never
//    momentarily unreachable.
//  * The area is read off the live process. More than one area, or none, is a
//    refusal with a reason, never a guess.
//  * Only what the module owns: the prefix must be exactly what is configured
//    on a `dummy-*` interface, and must not overlap a UE pool, the management
//    or transit subnet, or any other interface's address. Any violation
//    refuses the whole change.

import { ipv4CidrOverlaps, cidrNetworkRange, numToIp } from '../../../domain/services/ip-utils';
import { parseLiveOspf } from './ospf-live';
import { mappingCidr, type MigrationState, type ServiceMapping } from './frr-config-generator';

export interface OwnedPrefix {
  /** The dummy interface carrying the prefix, e.g. `dummy-epdg`. */
  dummyName: string;
  /** `10.0.71.20/32`, or a SecGW pool such as `10.0.71.248/29`. */
  cidr: string;
}

export interface ServiceOspfInput {
  /** `vtysh -c 'show running-config'`. */
  runningConfig: string;
  /** `vtysh -c 'show daemons'` lists ospfd. */
  ospfdRunning: boolean;
  /** `frr-migration-state.json`'s phase, or null when there is none. */
  phase: string | null;
  /** `ip -br addr`. */
  ipBrAddr: string;
  /** Every UE pool (smf.yaml sessions, the FRR state's ueSubnets). */
  uePools: string[];
  /** What the module owns right now. */
  advertise: OwnedPrefix[];
  /** Prefixes the module owned before and no longer does. */
  withdraw: string[];
}

export interface ServiceOspfPlan {
  /** skip: not an NMS OSPF host. refused: would be unsafe, nothing sent. */
  action: 'skip' | 'refused' | 'unchanged' | 'apply';
  reason: string;
  /** `vtysh -c` commands, in order; [] unless action is apply. */
  commands: string[];
  changes: string[];
  area?: string;
}

/** Interface name -> its IPv4 `addr/prefix` entries, from `ip -br addr`. */
export function parseIpBrAddr(out: string): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const raw of (out ?? '').split('\n')) {
    const parts = raw.trim().split(/\s+/);
    if (parts.length < 2 || !parts[0]) continue;
    const name = parts[0].split('@')[0];
    m.set(name, parts.slice(2).filter(a => /^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(a)));
  }
  return m;
}

const CIDR_RE = /^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/;

export function planServiceOspf(input: ServiceOspfInput): ServiceOspfPlan {
  const skip = (reason: string): ServiceOspfPlan => ({ action: 'skip', reason, commands: [], changes: [] });
  const refuse = (reasons: string[]): ServiceOspfPlan =>
    ({ action: 'refused', reason: reasons.join('; '), commands: [], changes: [] });

  if (!input.ospfdRunning) return skip('ospfd is not running');
  const live = parseLiveOspf(input.runningConfig);
  if (!live.ospf) return skip('FRR has no router ospf');
  if (input.phase !== 'CUTOVER_COMPLETE') {
    return skip(`the FRR migration is at ${input.phase ?? 'no state'}, not CUTOVER_COMPLETE`);
  }

  const areas = [...new Set(live.networks.map(n => n.area))];
  if (areas.length !== 1) {
    return refuse([areas.length === 0
      ? 'router ospf has no network statement to take the area from'
      : `router ospf uses more than one area (${areas.join(', ')}); which one a service belongs in is the operator's call`]);
  }
  const area = areas[0];

  const ifaces = parseIpBrAddr(input.ipBrAddr);
  const refusals: string[] = [];
  for (const p of input.advertise) {
    if (!/^dummy-[A-Za-z0-9_-]{1,9}$/.test(p.dummyName)) {
      refusals.push(`${p.dummyName} is not a service dummy`);
      continue;
    }
    if (!CIDR_RE.test(p.cidr)) { refusals.push(`${p.cidr} is not an IPv4 prefix`); continue; }
    if (!(ifaces.get(p.dummyName) ?? []).includes(p.cidr)) {
      refusals.push(`${p.cidr} is not configured on ${p.dummyName}`);
      continue;
    }
    for (const pool of input.uePools) {
      if (CIDR_RE.test(pool) && ipv4CidrOverlaps(p.cidr, pool)) refusals.push(`${p.cidr} overlaps UE pool ${pool}`);
    }
    for (const [name, addrs] of ifaces) {
      if (name === p.dummyName || name === 'lo') continue;
      for (const a of addrs) {
        if (ipv4CidrOverlaps(p.cidr, a)) refusals.push(`${p.cidr} overlaps ${a} on ${name}`);
      }
    }
    const liveArea = live.networks.find(n => n.cidr === p.cidr)?.area;
    if (liveArea !== undefined && liveArea !== area) refusals.push(`${p.cidr} is already in area ${liveArea}`);
  }
  if (refusals.length > 0) return { ...refuse(refusals), area };

  const cmds: string[] = [];
  const changes: string[] = [];
  for (const name of [...new Set(input.advertise.map(p => p.dummyName))]) {
    if (live.interfaces.get(name)?.passive) continue;
    cmds.push(`interface ${name}`, 'ip ospf passive', 'exit');
    changes.push(`passive ${name}`);
  }

  const liveNet = new Set(live.networks.map(n => n.cidr));
  const routerCmds: string[] = [];
  for (const p of input.advertise) {
    if (liveNet.has(p.cidr)) continue;
    routerCmds.push(`network ${p.cidr} area ${area}`);
    changes.push(`+ ${p.cidr}`);
  }
  // Withdraw only an exact statement the module used to own, that no
  // interface carries any more. The second test is what keeps a re-used
  // address (now another module's) and the transit/management networks safe.
  const keep = new Set(input.advertise.map(p => p.cidr));
  const allAddrs = [...ifaces.entries()].filter(([n]) => n !== 'lo').flatMap(([, a]) => a);
  for (const w of [...new Set(input.withdraw)]) {
    if (!CIDR_RE.test(w) || keep.has(w)) continue;
    const wArea = live.networks.find(n => n.cidr === w)?.area;
    if (wArea === undefined) continue;
    if (allAddrs.some(a => ipv4CidrOverlaps(w, a))) continue;
    routerCmds.push(`no network ${w} area ${wArea}`);
    changes.push(`- ${w}`);
  }
  if (routerCmds.length > 0) cmds.push('router ospf', ...routerCmds, 'exit');

  if (cmds.length === 0) return { action: 'unchanged', reason: 'OSPF already matches', commands: [], changes: [], area };
  return { action: 'apply', reason: changes.join(', '), commands: ['configure terminal', ...cmds, 'end'], changes, area };
}

/**
 * Records a module's dummy in the FRR page's own state, so a later frr.conf
 * regeneration from that page keeps the statement instead of dropping it
 * (the state's serviceMappings are what the generator renders `network`
 * lines from). Clone-and-mutate; returns null when nothing would change, so a
 * host whose state already says this writes nothing at all.
 */
export function recordServiceMapping(
  state: MigrationState,
  service: string,
  dummyName: string,
  cidr: string | null,
): MigrationState | null {
  const next = JSON.parse(JSON.stringify(state)) as MigrationState;
  next.serviceMappings = next.serviceMappings ?? [];
  const idx = next.serviceMappings.findIndex(m => m.dummyName === dummyName);
  let changed = false;
  if (cidr === null) {
    if (idx !== -1) { next.serviceMappings.splice(idx, 1); changed = true; }
  } else {
    const [ip, p] = cidr.split('/');
    const prefix = Number(p);
    const entry: ServiceMapping = { service, ip, dummyName, ...(prefix !== 32 ? { prefix } : {}) };
    if (idx === -1) {
      next.serviceMappings.push(entry);
      changed = true;
    } else if (mappingCidr(next.serviceMappings[idx]) !== cidr) {
      next.serviceMappings[idx] = { ...next.serviceMappings[idx], ip, ...(prefix !== 32 ? { prefix } : {}) };
      if (prefix === 32) delete next.serviceMappings[idx].prefix;
      changed = true;
    }
    const pc = next.protocolConfig as { passiveInterfaces?: string[] } | null;
    if (pc) {
      const list = Array.isArray(pc.passiveInterfaces) ? pc.passiveInterfaces : [];
      if (!list.includes(dummyName)) { pc.passiveInterfaces = [...list, dummyName]; changed = true; }
    }
  }
  if (!changed) return null;
  const out = next.routeFilters?.find(f => f.direction === 'out' && f.action === 'permit');
  if (out) out.prefixes = next.serviceMappings.map(mappingCidr);
  return next;
}

/**
 * The address the SecGW pool's own dummy carries: the pool's NETWORK address
 * with the pool's mask, which `allocatePoolAddress()` never hands to a radio.
 * Null for a pool too narrow to have a spare network address (/31, /32).
 * Same convention as Auto-Configuration's L3 mode (`dummy-secgwpool`).
 */
export function secgwPoolDummyCidr(poolCidr: string): string | null {
  const m = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec((poolCidr ?? '').trim());
  if (!m) return null;
  const prefix = Number(m[2]);
  if (prefix < 8 || prefix > 30) return null;
  const { first } = cidrNetworkRange(poolCidr.trim());
  return `${numToIp(first)}/${prefix}`;
}

export const SECGW_POOL_DUMMY = 'dummy-secgwpool';
