import {
  previewL3, prepareL3Network, resolveL3, type L3ReadPort, type L3WritePort, type OspfDecisionLike,
} from '../autoconfig-l3-network';
import { buildManifest, canReuseManifest, canSkipBootRun, type AutoconfigManifest } from '../../../../domain/services/autoconfig-apply';
import type { L3HostFacts, L3Plan } from '../../../../domain/services/autoconfig-l3';
import { l3RequestFromEnv } from '../autoconfig-orchestrator';

// The orchestrator module pulls in every module controller; only its pure
// l3RequestFromEnv is under test here, so stub the heavy imports.
jest.mock('../../../../interfaces/rest/frr-controller', () => ({}));
jest.mock('../module-initial-config', () => ({}));
jest.mock('../../../../interfaces/rest/bind-controller', () => ({}));

const ENV = {
  AUTOCONFIG_ENABLED: 'true',
  AUTOCONFIG_MODE: 'l3',
  AUTOCONFIG_SERVICE_SUBNET: '10.0.71.0/24',
  AUTOCONFIG_TRANSIT_INTERFACE: 'ens19',
  AUTOCONFIG_TRANSIT_ADDRESS: '192.168.253.251/24',
};

const FRESH_FACTS: L3HostFacts = {
  addresses: [{ iface: 'ens18', ip: '172.16.0.50', prefix: 24 }],
  routes: [{ dst: 'default', gateway: '172.16.0.1', dev: 'ens18' }, { dst: '172.16.0.0/24', dev: 'ens18' }],
  ospfRoutes: null,
};

const READ_METHODS = ['managementInterface', 'interfaceExists', 'facts', 'manifest', 'planOspf'] as const;

const OSPF_OK: OspfDecisionLike = { method: 'fresh', refusals: [], commands: [], changes: ['+ x'] };

/**
 * A read port that records every call and throws on anything that is not one
 * of its five read methods — so the preview is proven read-only by what it
 * is ABLE to call, not by what it happens to call today.
 */
function readPort(
  facts: L3HostFacts, manifest: AutoconfigManifest | null = null, decision = OSPF_OK,
): { port: L3ReadPort; calls: string[] } {
  const calls: string[] = [];
  const impl: L3ReadPort = {
    managementInterface: () => Promise.resolve('ens18'),
    interfaceExists: () => Promise.resolve(true),
    facts: () => Promise.resolve(facts),
    manifest: () => manifest,
    planOspf: () => Promise.resolve(decision),
  };
  const port = new Proxy(impl, {
    get(target, prop: string): unknown {
      if (!(READ_METHODS as readonly string[]).includes(prop)) throw new Error(`preview touched ${prop}`);
      calls.push(prop);
      return Reflect.get(target, prop) as unknown;
    },
  });
  return { port, calls };
}

interface Recorded { calls: Array<[string, ...unknown[]]>; manifests: AutoconfigManifest[] }

function writePort(
  facts: L3HostFacts,
  manifest: AutoconfigManifest | null = null,
  opts: { probe?: true | string; persisted?: boolean; ospfOk?: boolean; failCreate?: string } = {},
): { port: L3WritePort; rec: Recorded } {
  const rec: Recorded = { calls: [], manifests: [] };
  const log = (name: string, ...args: unknown[]): void => { rec.calls.push([name, ...args]); };
  const port: L3WritePort = {
    managementInterface: () => Promise.resolve('ens18'),
    interfaceExists: () => Promise.resolve(true),
    facts: () => Promise.resolve(facts),
    manifest: () => manifest,
    planOspf: () => Promise.resolve(OSPF_OK),
    probeTransit: (i, ip) => { log('probeTransit', i, ip); return Promise.resolve(opts.probe ?? true); },
    bindTransit: (i, ip, p) => { log('bindTransit', i, ip, p); return Promise.resolve(); },
    persistTransit: (i, ip, p) => { log('persistTransit', i, ip, p); return Promise.resolve(undefined); },
    createDummy: (n, ip, p) => {
      log('createDummy', n, ip, p);
      return opts.failCreate === n ? Promise.reject(new Error(`cannot create ${n}`)) : Promise.resolve();
    },
    deleteDummy: n => { log('deleteDummy', n); return Promise.resolve(); },
    dummyPersisted: () => opts.persisted ?? false,
    releaseL2: m => { log('releaseL2', m.allAddresses.length); return Promise.resolve(m.allAddresses.length); },
    applyOspf: (d) => { log('applyOspf', d.advertised.length); return Promise.resolve({ ok: opts.ospfOk ?? true, detail: 'ok' }); },
    writeManifest: m => { log('writeManifest'); rec.manifests.push(m); },
  };
  return { port, rec };
}

const mk = (plan: L3Plan, request: AutoconfigManifest['request']): AutoconfigManifest =>
  buildManifest(plan, request, [{ name: 'in-progress', ok: false }], new Date('2027-01-01T00:00:00Z'));

const names = (rec: Recorded, call: string): Recorded['calls'] => rec.calls.filter(c => c[0] === call);

describe('GET /plan in L3 mode — a preview with no side effects', () => {
  it('previews interfaces, /32s and OSPF statements from the read port alone', async () => {
    const { port, calls } = readPort(FRESH_FACTS);
    const p = await previewL3(ENV, port);
    expect(p.ok).toBe(true);
    expect(p.dryRun).toBe(true);
    expect(p.transitWillBeConfigured).toBe(true);
    expect(p.plan?.l3.interfaces).toHaveLength(11);
    expect(p.ospf?.stanza).toContain(' network 10.0.71.1/32 area 0');
    expect(p.ospf?.stanza).toContain(' ip ospf priority 0');
    expect(new Set(calls)).toEqual(new Set(READ_METHODS));
  });

  it('reports the conflict and still changes nothing when the subnet is in use', async () => {
    const { port } = readPort({ ...FRESH_FACTS, routes: [...FRESH_FACTS.routes, { dst: '10.0.71.0/25', gateway: '192.168.253.1' }] });
    const p = await previewL3(ENV, port);
    expect(p.ok).toBe(false);
    expect(p.conflicts?.[0]).toMatch(/kernel already routes 10\.0\.71\.0\/25/);
  });

  it('surfaces an FRR refusal in the preview exactly as the run would hit it', async () => {
    const { port } = readPort(FRESH_FACTS, null, { method: 'refused', refusals: ['router-id differs'], commands: [], changes: [] });
    const p = await previewL3(ENV, port);
    expect(p.ok).toBe(false);
    expect(p.errors).toContain('router-id differs');
  });
});

describe('prepareL3Network — a first run on a fresh host', () => {
  it('probes then binds the transit, creates every dummy, claims them in the manifest, THEN applies OSPF', async () => {
    const { port, rec } = writePort(FRESH_FACTS);
    const out = await prepareL3Network(ENV, port, mk);
    expect(out.phases.every(p => p.ok)).toBe(true);
    expect(out.phases.map(p => p.name)).toEqual(['detect-interface', 'transit', 'allocate', 'bind-addresses', 'ospf']);
    const order = rec.calls.map(c => c[0]);
    expect(order.indexOf('probeTransit')).toBeLessThan(order.indexOf('bindTransit'));
    expect(order.indexOf('writeManifest')).toBeLessThan(order.indexOf('applyOspf'));
    expect(names(rec, 'createDummy')).toHaveLength(11);
    expect(names(rec, 'createDummy')).toContainEqual(['createDummy', 'dummy-amf', '10.0.71.1', 32]);
    expect(names(rec, 'createDummy')).toContainEqual(['createDummy', 'dummy-secgwpool', '10.0.71.248', 29]);
    expect(rec.manifests[0].mode).toBe('l3');
    expect(rec.manifests[0].request.mode).toBe('l3');
  });

  it('refuses the whole subnet, and touches nothing, when any part of it is in use', async () => {
    const facts = { ...FRESH_FACTS, addresses: [...FRESH_FACTS.addresses, { iface: 'ens18', ip: '10.0.71.200', prefix: 32 }] };
    const { port, rec } = writePort(facts);
    const out = await prepareL3Network(ENV, port, mk);
    expect(out.plan).toBeNull();
    expect(out.phases.find(p => p.name === 'allocate')?.ok).toBe(false);
    expect(names(rec, 'createDummy')).toEqual([]);
    expect(names(rec, 'applyOspf')).toEqual([]);
    expect(rec.manifests).toEqual([]);
  });

  it('does not bind a transit address the probe found in use', async () => {
    const { port, rec } = writePort(FRESH_FACTS, null, { probe: 'in use' });
    const out = await prepareL3Network(ENV, port, mk);
    expect(out.plan).toBeNull();
    expect(names(rec, 'bindTransit')).toEqual([]);
    expect(names(rec, 'createDummy')).toEqual([]);
  });

  it('does not bind a transit address when the interface already has one', async () => {
    const facts = { ...FRESH_FACTS, addresses: [...FRESH_FACTS.addresses, { iface: 'ens19', ip: '192.168.253.251', prefix: 24 }] };
    const { port, rec } = writePort(facts);
    await prepareL3Network(ENV, port, mk);
    expect(names(rec, 'probeTransit')).toEqual([]);
    expect(names(rec, 'bindTransit')).toEqual([]);
  });

  it('rolls back the interfaces it created when one fails', async () => {
    const { port, rec } = writePort(FRESH_FACTS, null, { failCreate: 'dummy-dns' });
    const out = await prepareL3Network(ENV, port, mk);
    expect(out.plan).toBeNull();
    expect(names(rec, 'deleteDummy').map(c => c[1])).toEqual(
      ['dummy-amf', 'dummy-upf', 'dummy-s1mme', 'dummy-s1u', 'dummy-ims', 'dummy-mmsc']);
    expect(names(rec, 'applyOspf')).toEqual([]);
  });

  it('records a refused OSPF change as a failed phase and carries on with the plan', async () => {
    const { port } = writePort(FRESH_FACTS, null, { ospfOk: false });
    const out = await prepareL3Network(ENV, port, mk);
    expect(out.plan).not.toBeNull();
    expect(out.phases.find(p => p.name === 'ospf')?.ok).toBe(false);
  });
});

describe('manifest pinning and re-run idempotence', () => {
  async function firstRun(): Promise<{ m: AutoconfigManifest; after: L3HostFacts; plan: L3Plan }> {
    const { port, rec } = writePort(FRESH_FACTS);
    const out = await prepareL3Network(ENV, port, mk);
    const m = rec.manifests[0];
    // What the host looks like afterwards: transit bound, every dummy up.
    const after: L3HostFacts = {
      ...FRESH_FACTS,
      addresses: [
        ...FRESH_FACTS.addresses,
        { iface: 'ens19', ip: '192.168.253.251', prefix: 24 },
        ...(out.plan?.l3.interfaces ?? []).map(i => ({ iface: i.name, ip: i.ip, prefix: i.prefix })),
      ],
      routes: [...FRESH_FACTS.routes, { dst: '10.0.71.248/29', dev: 'dummy-secgwpool' }],
      ospfRoutes: (out.plan?.l3.advertised ?? []).map(p => ({ prefix: p, directlyAttachedTo: ['dummy-amf'], advertisedBy: [] })),
    };
    return { m, after, plan: out.plan as L3Plan };
  }

  it('a second run reuses the pinned allocation and recreates nothing', async () => {
    const { m, after, plan } = await firstRun();
    const { port, rec } = writePort(after, { ...m, phases: [{ name: 'manifest', ok: true }] }, { persisted: true });
    const out = await prepareL3Network(ENV, port, mk);
    expect(out.phases.every(p => p.ok)).toBe(true);
    expect(out.phases.find(p => p.name === 'allocate')?.detail).toMatch(/Reused/);
    expect(out.plan?.l3).toEqual(plan.l3);
    expect(names(rec, 'createDummy')).toEqual([]);
    expect(names(rec, 'bindTransit')).toEqual([]);
    expect(names(rec, 'releaseL2')).toEqual([]);
  });

  it('our own interfaces never read as a conflict on the re-run', async () => {
    const { m, after } = await firstRun();
    const r = await resolveL3(ENV, readPort(after, m).port);
    expect(r.ok && r.r.conflicts).toEqual([]);
  });

  it('a changed subnet re-plans and withdraws what the old plan advertised', async () => {
    const { m, after } = await firstRun();
    const env2 = { ...ENV, AUTOCONFIG_SERVICE_SUBNET: '10.0.72.0/24' };
    const r = await resolveL3(env2, readPort(after, m).port);
    if (!r.ok) throw new Error(r.errors.join());
    expect(r.r.reused).toBe(false);
    expect(r.r.withdraw).toEqual(m.l3?.advertised);
    expect(canReuseManifest(m, { ...m.request, l3: { ...m.request.l3!, serviceSubnet: '10.0.72.0/24' } }, 'ens18').reuse).toBe(false);
  });

  it('an L2 manifest is never reused for an L3 request, and its addresses are released', async () => {
    const l2: AutoconfigManifest = {
      rev: 1, appliedAt: 'x', interfaceName: 'ens18', prefix: 24, gateway: '172.16.0.1',
      request: { startIp: '172.16.0.100', gateway: '172.16.0.1', prefix: 24, secgwPoolSize: 8 },
      services: [{ key: 'amfNgap', label: 'AMF', fqdnLabel: 'amf', ip: '172.16.0.101' }],
      secgwPool: [], secgwPoolCidr: '', allAddresses: ['172.16.0.101', '172.16.0.102'], skipped: [],
      phases: [{ name: 'manifest', ok: true }],
    };
    const { port, rec } = writePort(FRESH_FACTS, l2);
    await prepareL3Network(ENV, port, mk);
    expect(names(rec, 'releaseL2')).toEqual([['releaseL2', 2]]);
    expect(canReuseManifest(l2, { ...l2.request, mode: 'l3' }, 'ens18')).toEqual(
      { reuse: false, reason: 'AUTOCONFIG_MODE changed: l2 -> l3' });
  });

  it('an old L2 manifest (written before modes existed) is still reused by an L2 request', () => {
    const l2: AutoconfigManifest = {
      rev: 1, appliedAt: 'x', interfaceName: 'ens18', prefix: 24, gateway: '172.16.0.1',
      request: { startIp: '172.16.0.100', gateway: '172.16.0.1', prefix: 24, secgwPoolSize: 8 },
      services: [{ key: 'amfNgap', label: 'AMF', fqdnLabel: 'amf', ip: '172.16.0.101' }],
      secgwPool: [], secgwPoolCidr: '', allAddresses: [], skipped: [], phases: [],
    };
    expect(canReuseManifest(l2, { startIp: '172.16.0.100', gateway: '172.16.0.1', prefix: 24, secgwPoolSize: 8 }, 'ens18').reuse).toBe(true);
  });

  it('the boot run is skipped for an unchanged, fully-successful L3 deployment — and not after any setting changes', async () => {
    const { m } = await firstRun();
    const done = { ...m, phases: [{ name: 'manifest', ok: true }] };
    expect(canSkipBootRun(done, l3RequestFromEnv(ENV, done), 'ens18').skip).toBe(true);
    for (const [k, v] of [
      ['AUTOCONFIG_SERVICE_SUBNET', '10.0.72.0/24'], ['AUTOCONFIG_OSPF_AREA', '1'],
      ['AUTOCONFIG_OSPF_PRIORITY', '1'], ['AUTOCONFIG_TRANSIT_INTERFACE', 'ens21'],
      ['AUTOCONFIG_OSPF_ROUTER_ID', '10.255.0.1'], ['AUTOCONFIG_SECGW_POOL_SIZE', '16'],
    ]) {
      expect(canSkipBootRun(done, l3RequestFromEnv({ ...ENV, [k]: v }, done), 'ens18').skip).toBe(false);
    }
    // And an in-progress manifest never skips.
    expect(canSkipBootRun(m, l3RequestFromEnv(ENV, m), 'ens18').skip).toBe(false);
  });
});
