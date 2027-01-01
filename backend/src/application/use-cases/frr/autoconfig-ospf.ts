// ── Auto-Configuration L3 mode: the OSPF half, pure ─────────────────────────
//
// Two ways to get the routed plan into FRR, and which one is used is decided
// by what FRR is ALREADY doing, never by a flag:
//
//   fresh        nothing is routing yet (no `router ...` stanza at all). The
//                config is rendered by the FRR page's own generator
//                (buildFrrConfig) and written through the FRR controller's
//                one guarded write path, and ospfd is started for the first
//                time. There is no adjacency for a restart to disturb.
//
//   incremental  ospfd is already running. Only the statements that are
//                missing are added, over vtysh against the live process,
//                then `write memory` — the method pattern #7 proved safe on
//                this deployment: it never tears down or resyncs an existing
//                adjacency. No restart, ever, on this path.
//
// The incremental planner is deliberately conservative about anything that
// already carries routing. It ADDS statements; it never changes one. A live
// router-id, a transit interface already in OSPF at a different priority, or
// a prefix already in a different area are all refusals with a reason, not
// silent rewrites — each of those would re-elect or re-originate on a router
// somebody is using.

import type { L3Plan } from '../../../domain/services/autoconfig-l3';
import { ipv4CidrOverlaps } from '../../../domain/services/ip-utils';
import type { MigrationState, ServiceMapping } from './frr-config-generator';
import { mergeProtocolConfig } from './frr-config-generator';

export interface DesiredOspf {
  routerId: string;
  area: string;
  priority: number;
  transitInterface: string;
  /** `192.168.253.0/24` — what the `network` statement names. */
  transitNetwork: string;
  /** `192.168.253.251/24` — what the FRR state records, as the FRR page does. */
  transitCidr: string;
  /** Every service /32 and the SecGW pool prefix. */
  advertised: string[];
  /** Our dummies; each gets `ip ospf passive`. */
  passive: string[];
  mappings: ServiceMapping[];
}

export function desiredOspfFromPlan(plan: L3Plan): DesiredOspf {
  const { l3 } = plan;
  return {
    routerId: l3.ospf.routerId,
    area: l3.ospf.area,
    priority: l3.ospf.priority,
    transitInterface: l3.transit.interfaceName,
    transitNetwork: l3.transit.network,
    transitCidr: `${l3.transit.address}/${l3.transit.prefix}`,
    advertised: [...l3.advertised],
    passive: l3.interfaces.map(i => i.name),
    mappings: l3.interfaces.map(i => ({
      service: i.key,
      ip: i.ip,
      dummyName: i.name,
      ...(i.prefix !== 32 ? { prefix: i.prefix } : {}),
    })),
  };
}

export interface LiveOspf {
  /** Every `router <proto>` stanza present, in order. */
  protocols: string[];
  ospf: boolean;
  /** Explicit `ospf router-id`, if configured. */
  routerId: string | null;
  networks: Array<{ cidr: string; area: string }>;
  /** Per-interface OSPF settings that running-config renders. */
  interfaces: Map<string, { passive: boolean; priority: number | null }>;
}

/**
 * Reads what the incremental planner needs out of `show running-config`.
 * Indentation-insensitive: vtysh renders one space, frr.conf often has two.
 */
export function parseLiveOspf(runningConfig: string): LiveOspf {
  const out: LiveOspf = { protocols: [], ospf: false, routerId: null, networks: [], interfaces: new Map() };
  let section: 'none' | 'ospf' | 'iface' | 'other' = 'none';
  let iface = '';
  for (const raw of (runningConfig ?? '').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('!')) continue;
    const router = /^router\s+(\S+)/.exec(line);
    if (router && !raw.startsWith(' ')) {
      out.protocols.push(router[1]);
      section = router[1] === 'ospf' ? 'ospf' : 'other';
      if (router[1] === 'ospf') out.ospf = true;
      continue;
    }
    const ifm = /^interface\s+(\S+)/.exec(line);
    if (ifm && !raw.startsWith(' ')) {
      section = 'iface';
      iface = ifm[1];
      continue;
    }
    if (line === 'exit' || line === 'end') { section = 'none'; continue; }
    if (section === 'ospf') {
      const rid = /^ospf\s+router-id\s+(\S+)$/.exec(line);
      if (rid) out.routerId = rid[1];
      const net = /^network\s+(\S+)\s+area\s+(\S+)$/.exec(line);
      if (net) out.networks.push({ cidr: net[1], area: net[2] });
    } else if (section === 'iface') {
      const cur = out.interfaces.get(iface) ?? { passive: false, priority: null };
      if (line === 'ip ospf passive') cur.passive = true;
      const pr = /^ip\s+ospf\s+priority\s+(\d+)$/.exec(line);
      if (pr) cur.priority = Number(pr[1]);
      out.interfaces.set(iface, cur);
    }
  }
  return out;
}

/** FRR's default interface priority; running-config never renders it. */
const FRR_DEFAULT_PRIORITY = 1;

export interface IncrementalPlan {
  /** Non-empty means: change nothing, report these. */
  refusals: string[];
  /** `vtysh -c` arguments, or [] when FRR already matches. */
  commands: string[];
  /** Human-readable list of what the commands add or withdraw. */
  changes: string[];
}

/**
 * The vtysh commands that bring a RUNNING ospfd to the plan, adding only.
 *
 * Ordering is deliberate. Passive flags and the transit priority go in BEFORE
 * any `network` statement: a `network` statement is what enables OSPF on an
 * interface, so setting them first means a dummy never sends a single hello
 * and the transit interface never takes part in a DR election at FRR's
 * default priority of 1, even for the instant between two commands.
 *
 * `withdraw` is what a PREVIOUS Auto-Configuration run advertised and this one
 * no longer does (a changed subnet or pool size). Only those are ever removed,
 * and only when the live config really has them.
 */
export function planIncrementalOspf(
  desired: DesiredOspf,
  live: LiveOspf,
  effectiveRouterId: string | null,
  withdraw: string[] = [],
): IncrementalPlan {
  const refusals: string[] = [];
  const other = live.protocols.filter(p => p !== 'ospf');
  if (other.length > 0) {
    refusals.push(`FRR is running ${other.join(', ')}; Auto-Configuration L3 mode only adds OSPF to a router that runs nothing else`);
  }

  const liveRid = live.routerId ?? effectiveRouterId;
  if (live.ospf && liveRid && liveRid !== desired.routerId) {
    refusals.push(
      `the running OSPF router-id is ${liveRid}, not ${desired.routerId}. Changing a live router-id ` +
      're-originates every LSA from this router; set AUTOCONFIG_OSPF_ROUTER_ID to the live value instead.');
  }

  const liveNet = new Map(live.networks.map(n => [n.cidr, n.area]));
  for (const p of [...desired.advertised, desired.transitNetwork]) {
    const area = liveNet.get(p);
    if (area !== undefined && area !== desired.area) {
      refusals.push(`${p} is already in OSPF area ${area}, not ${desired.area}`);
    }
  }

  // Is the transit interface already running OSPF? Any network statement
  // covering its address enables it, not only the exact one we would write.
  const transitAddr = desired.transitCidr.split('/')[0];
  const transitLive = live.networks.some(n => ipv4CidrOverlaps(n.cidr, `${transitAddr}/32`));
  const liveIf = live.interfaces.get(desired.transitInterface);
  const livePriority = liveIf?.priority ?? FRR_DEFAULT_PRIORITY;
  if (transitLive && livePriority !== desired.priority) {
    refusals.push(
      `${desired.transitInterface} already runs OSPF at priority ${livePriority}, not ${desired.priority}. ` +
      'Changing it forces a DR/BDR re-election on a live segment; set AUTOCONFIG_OSPF_PRIORITY to the live value.');
  }

  if (refusals.length > 0) return { refusals, commands: [], changes: [] };

  const cmds: string[] = [];
  const changes: string[] = [];
  for (const name of desired.passive) {
    if (live.interfaces.get(name)?.passive) continue;
    cmds.push(`interface ${name}`, 'ip ospf passive', 'exit');
    changes.push(`passive ${name}`);
  }
  if (!transitLive && (liveIf?.priority ?? null) !== desired.priority) {
    // Emitted even when the value is FRR's default of 1: harmless live (vtysh
    // accepts it and running-config simply omits it), and it keeps the
    // command list an exact statement of the plan.
    cmds.push(`interface ${desired.transitInterface}`, `ip ospf priority ${desired.priority}`, 'exit');
    changes.push(`priority ${desired.priority} on ${desired.transitInterface}`);
  }

  const routerCmds: string[] = [];
  if (!liveRid) {
    routerCmds.push(`ospf router-id ${desired.routerId}`);
    changes.push(`router-id ${desired.routerId}`);
  }
  for (const p of desired.advertised) {
    if (liveNet.has(p)) continue;
    routerCmds.push(`network ${p} area ${desired.area}`);
    changes.push(`+ ${p}`);
  }
  const keep = new Set([...desired.advertised, desired.transitNetwork]);
  for (const p of withdraw) {
    if (keep.has(p)) continue;
    const area = liveNet.get(p);
    if (area === undefined) continue;
    routerCmds.push(`no network ${p} area ${area}`);
    changes.push(`- ${p}`);
  }
  // The transit network last: everything this host will advertise is in
  // place by the time the first hello goes out.
  if (!liveNet.has(desired.transitNetwork)) {
    routerCmds.push(`network ${desired.transitNetwork} area ${desired.area}`);
    changes.push(`+ ${desired.transitNetwork} (transit)`);
  }
  if (routerCmds.length > 0) cmds.push('router ospf', ...routerCmds, 'exit');

  if (cmds.length === 0) return { refusals: [], commands: [], changes: [] };
  return { refusals: [], commands: ['configure terminal', ...cmds, 'end'], changes };
}

/** Flattens commands into `vtysh -c a -c b ...` arguments. */
export function vtyshArgs(commands: string[]): string[] {
  return commands.flatMap(c => ['-c', c]);
}

/**
 * The FRR page's migration state, updated for the plan — clone and mutate,
 * never rebuild, so whatever the operator set on the FRR page survives.
 *
 * Two things are forced regardless of what was stored, because they are what
 * make this mode's guarantee true: `redistributeMethod: 'network'` (the
 * generator's only other method emits a `redistribute` line), and NO UE
 * subnets — a UE pool in `ueSubnets` is rendered as a `network` statement,
 * and UE pools on this project are host-NATed, never advertised.
 */
export function l3MigrationState(
  prev: MigrationState,
  desired: DesiredOspf,
  mgmtInterface: string | null,
  now: Date,
): MigrationState {
  const state = JSON.parse(JSON.stringify(prev)) as MigrationState;
  state.phase = 'CUTOVER_COMPLETE';
  state.protocol = 'ospf';
  state.protocolConfig = mergeProtocolConfig(state.protocolConfig, {
    protocol: 'ospf',
    routerId: desired.routerId,
    area: desired.area,
    networkType: 'broadcast',
    redistributeMethod: 'network',
    passiveInterfaces: desired.passive,
    priority: desired.priority,
  });
  state.transitInterface = desired.transitInterface;
  state.transitCidr = desired.transitCidr;
  if (!state.mgmtInterface) state.mgmtInterface = mgmtInterface;
  const byName = new Map((state.serviceMappings ?? []).map(m => [m.dummyName, m]));
  for (const m of desired.mappings) byName.set(m.dummyName, { ...m });
  state.serviceMappings = [...byName.values()];
  state.ueSubnets = [];
  state.routeFilters = state.routeFilters ?? [];
  state.log = [...(state.log ?? []), {
    ts: now.toISOString(), phase: 'CUTOVER_COMPLETE' as const,
    msg: `Auto-Configuration (L3): OSPF area ${desired.area}, ${desired.advertised.length} service prefixes over ${desired.transitInterface}`,
    ok: true,
  }].slice(-200);
  state.updatedAt = now.toISOString();
  return state;
}

/**
 * Lines a rendered frr.conf must never contain in L3 mode. Checked before the
 * fresh path writes anything: belt and braces over the state above, since the
 * generator is shared with the FRR page and could grow a new emitter.
 */
export function forbiddenL3ConfigLines(config: string, uePools: string[]): string[] {
  const bad: string[] = [];
  for (const raw of config.split('\n')) {
    const line = raw.trim();
    if (/^redistribute\b/.test(line) || /^default-information\b/.test(line)) bad.push(line);
    const net = /^network\s+(\S+)/.exec(line);
    if (net && uePools.some(p => { try { return ipv4CidrOverlaps(p, net[1]); } catch { return false; } })) bad.push(line);
  }
  return bad;
}
