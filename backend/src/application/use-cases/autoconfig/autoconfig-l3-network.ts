/**
 * Auto-Configuration, L3 mode: the network half — transit, allocation, the
 * dummy interfaces and OSPF. Everything after that (core addresses, module
 * install/configure, DNS, FQDN migration) is the orchestrator's shared tail,
 * identical for both modes.
 *
 * The host is reached only through the two ports below. The preview takes
 * the READ port alone, so it cannot change anything by construction rather
 * than by care — the same property the dry-run endpoint promises.
 */

import {
  readAutoconfigL3Env, resolveTransit, effectiveTransitInterface, parseCidr, planL3, l3Conflicts, l3RequestOf, describeL3Plan,
  l3OspfStanza, isL3Plan, type L3Plan, type L3HostFacts, type HostAddressFact, type AutoconfigL3Env,
} from '../../../domain/services/autoconfig-l3';
import type { AutoconfigManifest } from '../../../domain/services/autoconfig-apply';
import { planFromManifest, canReuseManifest } from '../../../domain/services/autoconfig-apply';
import type { PlanError } from '../../../domain/services/autoconfig-plan';
import { desiredOspfFromPlan, type DesiredOspf } from '../frr/autoconfig-ospf';

export interface OspfDecisionLike {
  method: string;
  refusals: string[];
  commands: string[];
  changes: string[];
  config?: string;
}

/** Everything the preview may ask the host. Nothing here writes. */
export interface L3ReadPort {
  /** The interface owning the default route (the management NIC), or null. */
  managementInterface(): Promise<string | null>;
  interfaceExists(iface: string): Promise<boolean>;
  facts(): Promise<L3HostFacts>;
  manifest(): AutoconfigManifest | null;
  /** The FRR decision for this plan — read-only (`vtysh show` only). */
  planOspf(desired: DesiredOspf, mgmt: string | null, withdraw: string[]): Promise<OspfDecisionLike>;
}

/** The writes a real run makes, on top of the reads. */
export interface L3WritePort extends L3ReadPort {
  /** true when the address is confirmed free; a reason string when not. */
  probeTransit(iface: string, ip: string): Promise<true | string>;
  bindTransit(iface: string, ip: string, prefix: number): Promise<void>;
  persistTransit(iface: string, ip: string, prefix: number): Promise<string | undefined>;
  /** Creates (or re-IPs) a persisted dummy. */
  createDummy(name: string, ip: string, prefix: number): Promise<void>;
  deleteDummy(name: string): Promise<void>;
  dummyPersisted(name: string): boolean;
  /** Releases an earlier L2 allocation: its secondary addresses and its netplan drop-in. */
  releaseL2(manifest: AutoconfigManifest): Promise<number>;
  applyOspf(desired: DesiredOspf, mgmt: string | null, withdraw: string[]): Promise<{ ok: boolean; detail: string }>;
  writeManifest(m: AutoconfigManifest): void;
}

export interface L3PhaseResult { name: string; ok: boolean; detail?: string; skipped?: boolean }

export interface L3Resolved {
  env: AutoconfigL3Env;
  mgmt: string;
  plan: L3Plan;
  /** Whether the transit address still has to be bound by this run. */
  transitNeedsBind: boolean;
  previous: AutoconfigManifest | null;
  reused: boolean;
  conflicts: string[];
  /** Prefixes a previous L3 run advertised that this plan no longer does. */
  withdraw: string[];
  facts: L3HostFacts;
}

function errText(errors: PlanError[]): string {
  return errors.map(e => `${e.field}: ${e.message}`).join('; ');
}

/**
 * Transit + allocation + the safety check, reading only. Shared by the
 * preview and the run so the two cannot disagree about what would happen.
 */
export async function resolveL3(
  envRaw: Record<string, string | undefined>,
  port: L3ReadPort,
): Promise<{ ok: true; r: L3Resolved } | { ok: false; phase: string; errors: string[] }> {
  const env0 = readAutoconfigL3Env(envRaw);
  const mgmt = envRaw.AUTOCONFIG_INTERFACE?.trim() || await port.managementInterface();
  if (!mgmt) {
    return { ok: false, phase: 'detect-interface', errors: ['No interface owns the default IPv4 route, and AUTOCONFIG_INTERFACE was not set'] };
  }
  // Single-NIC mode: an empty transit interface means the management one.
  const env: AutoconfigL3Env = { ...env0, transitInterface: effectiveTransitInterface(env0, mgmt) };
  if (!env.serviceSubnet) return { ok: false, phase: 'allocate', errors: ['AUTOCONFIG_SERVICE_SUBNET: required when AUTOCONFIG_MODE=l3'] };
  if (!env.transitInterface) return { ok: false, phase: 'transit', errors: ['AUTOCONFIG_TRANSIT_INTERFACE: required when AUTOCONFIG_MODE=l3'] };
  if (!await port.interfaceExists(env.transitInterface)) {
    return { ok: false, phase: 'transit', errors: [`AUTOCONFIG_TRANSIT_INTERFACE: ${env.transitInterface} does not exist on this host`] };
  }

  const facts = await port.facts();
  const previous = port.manifest();
  // In single-NIC mode the management interface may still carry an earlier
  // flat-mode run's secondary addresses. Those are ours (the manifest says so)
  // and are released below, so they are never candidates to peer from.
  const ownedL2 = new Set<string>(env.singleNic && (previous?.mode ?? 'l2') === 'l2' && previous?.interfaceName === env.transitInterface
    ? previous.allAddresses : []);
  // An address the operator named explicitly is always a candidate.
  const named = env.transitAddress ? parseCidr(env.transitAddress)?.ip : undefined;
  if (named) ownedL2.delete(named);
  const onTransit = facts.addresses
    .filter((a: HostAddressFact) => a.iface === env.transitInterface && !ownedL2.has(a.ip))
    .map(a => ({ ip: a.ip, prefix: a.prefix }));
  const tr = resolveTransit(env, onTransit);
  if (!tr.ok) return { ok: false, phase: 'transit', errors: [errText(tr.errors)] };

  const planned = planL3(env, tr.transit, mgmt);
  if (!planned.ok) return { ok: false, phase: 'allocate', errors: [errText(planned.errors)] };
  let plan = planned.plan;

  const request = l3Request(env, plan);
  let reused = false;
  if (previous && canReuseManifest(previous, request, mgmt).reuse) {
    const pinned = planFromManifest(previous);
    if (isL3Plan(pinned)) {
      // Pinned, as in L2 mode. The allocation is deterministic so this
      // normally changes nothing — it is what keeps a future change to the
      // allocation order from re-addressing a deployment on an upgrade.
      plan = pinned;
      reused = true;
    }
  }

  // Keep the record that this feature configured the transit address, so a
  // re-plan (a changed subnet, say) still keeps its netplan drop-in current.
  const prevTransit = previous?.l3?.transit;
  if (!env.singleNic && !plan.l3.transit.bindAddress && prevTransit?.bindAddress &&
      prevTransit.address === plan.l3.transit.address && prevTransit.interfaceName === plan.l3.transit.interfaceName) {
    plan = { ...plan, l3: { ...plan.l3, transit: { ...plan.l3.transit, bindAddress: true } } };
  }

  const owned = new Set<string>(previous?.mode === 'l3' ? previous.allAddresses : []);
  const conflicts = l3Conflicts(plan, facts, owned);

  const withdraw = previous?.mode === 'l3' && previous.l3 && !reused
    ? previous.l3.advertised.filter(p => !plan.l3.advertised.includes(p))
    : [];

  return {
    ok: true,
    r: { env, mgmt, plan, transitNeedsBind: tr.transit.bindAddress, previous, reused, conflicts, withdraw, facts },
  };
}

export function l3Request(env: AutoconfigL3Env, plan: L3Plan): AutoconfigManifest['request'] {
  return { startIp: '', gateway: '', prefix: 32, secgwPoolSize: env.secgwPoolSize, mode: 'l3', l3: l3RequestOf(plan) };
}

export interface L3Preview {
  ok: boolean;
  mode: 'l3';
  phase?: string;
  errors: string[];
  plan?: L3Plan;
  conflicts?: string[];
  reused?: boolean;
  transitWillBeConfigured?: boolean;
  ospf?: { stanza: string[]; decision: OspfDecisionLike; withdraw: string[] };
  report?: string;
  dryRun: true;
}

/** The dry run. Takes only the read port. */
export async function previewL3(envRaw: Record<string, string | undefined>, port: L3ReadPort): Promise<L3Preview> {
  const res = await resolveL3(envRaw, port);
  if (!res.ok) return { ok: false, mode: 'l3', phase: res.phase, errors: res.errors, dryRun: true };
  const { r } = res;
  const decision = await port.planOspf(desiredOspfFromPlan(r.plan), r.mgmt, r.withdraw);
  return {
    ok: r.conflicts.length === 0 && decision.refusals.length === 0,
    mode: 'l3',
    errors: [...r.conflicts, ...decision.refusals],
    plan: r.plan,
    conflicts: r.conflicts,
    reused: r.reused,
    transitWillBeConfigured: r.transitNeedsBind,
    ospf: { stanza: l3OspfStanza(r.plan), decision, withdraw: r.withdraw },
    report: describeL3Plan(r.plan),
    dryRun: true,
  };
}

/**
 * The run: transit, allocate, bind-addresses, ospf. Returns the phases and —
 * when the network is in place — the plan for the shared tail.
 *
 * Only an unusable network stops the run (no transit, a refused subnet, a
 * failed bind). A refused OSPF change is recorded as a failed phase and the
 * run carries on: the services still work locally, and the failure names
 * exactly what the operator has to reconcile.
 */
export async function prepareL3Network(
  envRaw: Record<string, string | undefined>,
  port: L3WritePort,
  buildManifestFor: (plan: L3Plan, request: AutoconfigManifest['request']) => AutoconfigManifest,
): Promise<{ phases: L3PhaseResult[]; plan: L3Plan | null; request: AutoconfigManifest['request'] | null; report?: string }> {
  const phases: L3PhaseResult[] = [];
  const res = await resolveL3(envRaw, port);
  if (!res.ok) {
    phases.push({ name: res.phase, ok: false, detail: res.errors.join('; ') });
    return { phases, plan: null, request: null };
  }
  const { r } = res;
  const { plan } = r;
  const l3 = plan.l3;
  phases.push({ name: 'detect-interface', ok: true, detail: `Management interface ${r.mgmt} (left as it is)` });

  // The management interface is the operator's way in. Whatever the plan
  // says, this run never binds, persists or releases an address on it in L3
  // mode — single-NIC mode peers from its address exactly as it is.
  const transitIsMgmt = l3.transit.interfaceName === r.mgmt;
  if (transitIsMgmt && (r.transitNeedsBind || l3.transit.bindAddress)) {
    phases.push({ name: 'transit', ok: false, detail: `refusing to configure an address on the management interface ${r.mgmt}` });
    return { phases, plan: null, request: null };
  }

  // ── transit ──
  if (r.transitNeedsBind) {
    if (!r.env.skipIpCheck) {
      const probe = await port.probeTransit(l3.transit.interfaceName, l3.transit.address);
      if (probe !== true) {
        phases.push({ name: 'transit', ok: false, detail: probe });
        return { phases, plan: null, request: null };
      }
    }
    try {
      await port.bindTransit(l3.transit.interfaceName, l3.transit.address, l3.transit.prefix);
    } catch (err) {
      phases.push({ name: 'transit', ok: false, detail: `could not configure ${l3.transit.address}/${l3.transit.prefix}: ${String(err)}` });
      return { phases, plan: null, request: null };
    }
  }
  let transitNote = '';
  if (r.transitNeedsBind || l3.transit.bindAddress) {
    const warning = await port.persistTransit(l3.transit.interfaceName, l3.transit.address, l3.transit.prefix);
    transitNote = warning ? ` — ${warning}` : ', persisted to netplan';
  }
  phases.push({
    name: 'transit', ok: true,
    detail: transitIsMgmt
      ? `single NIC: OSPF peers from the management interface's own ${l3.transit.address}/${l3.transit.prefix} on ${l3.transit.interfaceName} (left as it is)`
      : `${l3.transit.interfaceName} ${l3.transit.address}/${l3.transit.prefix}` +
        `${r.transitNeedsBind ? ' configured by this run' : ' (already configured)'}${transitNote}`,
  });

  // ── allocate ──
  if (r.conflicts.length > 0) {
    phases.push({
      name: 'allocate', ok: false,
      detail: `refusing ${l3.serviceSubnet}: part of it is already in use — ${r.conflicts.join('; ')}. ` +
        'In L3 mode the whole service subnet must be unused; pick a different one.',
    });
    return { phases, plan: null, request: null };
  }
  phases.push({
    name: 'allocate', ok: true,
    detail: `${r.reused ? 'Reused the recorded allocation' : 'Allocated'}: ${plan.services.length} service /32s + ` +
      `SecGW pool ${plan.secgwPoolCidr} from ${l3.serviceSubnet}; nothing else routes any part of it`,
  });

  // ── bind-addresses ──
  // Release an earlier allocation this one replaces. Only what a manifest
  // recorded is touched.
  const prev = r.previous;
  let released = 0;
  if (prev && (prev.mode ?? 'l2') === 'l2' && prev.allAddresses.length > 0) {
    // Never the address OSPF peers from: on a single NIC that is the
    // management address, which no manifest should list — but if one ever
    // did, releasing it would cut the operator off.
    const keepIp = l3.transit.address;
    released = await port.releaseL2({ ...prev, allAddresses: prev.allAddresses.filter(ip => ip !== keepIp) });
  } else if (prev?.mode === 'l3' && prev.l3 && !r.reused) {
    const keep = new Set(l3.interfaces.map(i => i.name));
    for (const i of prev.l3.interfaces) {
      if (keep.has(i.name)) continue;
      await port.deleteDummy(i.name).catch(() => {});
      released++;
    }
  }

  const present = new Map<string, HostAddressFact[]>();
  for (const a of r.facts.addresses) present.set(a.iface, [...(present.get(a.iface) ?? []), a]);
  const created: string[] = [];
  let unchanged = 0;
  try {
    for (const i of l3.interfaces) {
      const have = present.get(i.name) ?? [];
      // Already exactly right and persisted: leave it alone. Re-creating it
      // flushes the address, which withdraws a live /32 from OSPF for a moment.
      if (have.length === 1 && have[0].ip === i.ip && have[0].prefix === i.prefix && port.dummyPersisted(i.name)) {
        unchanged++;
        continue;
      }
      await port.createDummy(i.name, i.ip, i.prefix);
      if (have.length === 0) created.push(i.name);
    }
  } catch (err) {
    let rolledBack = 0;
    for (const name of created) {
      try { await port.deleteDummy(name); rolledBack++; } catch { /* best effort */ }
    }
    phases.push({
      name: 'bind-addresses', ok: false,
      detail: `${String(err)}${created.length > 0 ? ` — rolled back ${rolledBack} of ${created.length} interface(s) created by this attempt` : ''}`,
    });
    return { phases, plan: null, request: null };
  }
  const request = l3Request(r.env, plan);
  phases.push({
    name: 'bind-addresses', ok: true,
    detail: `${l3.interfaces.length} dummy interfaces (${l3.interfaces.length - unchanged} created or re-addressed, ` +
      `${unchanged} already correct), persisted via systemd-networkd` +
      (released > 0 ? `; released ${released} from the previous allocation` : ''),
  });
  // Claim the addresses now, not at the end — same reason as L2 mode: an
  // interrupted run must not leave interfaces nothing records as ours.
  port.writeManifest(buildManifestFor(plan, request));

  // ── ospf ──
  try {
    const out = await port.applyOspf(desiredOspfFromPlan(plan), r.mgmt, r.withdraw);
    phases.push({ name: 'ospf', ok: out.ok, detail: out.detail });
  } catch (err) {
    phases.push({ name: 'ospf', ok: false, detail: String(err) });
  }

  return { phases, plan, request, report: describeL3Plan(plan) };
}
