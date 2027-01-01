import {
  readAutoconfigMode, readAutoconfigL3Env, resolveTransit, planL3, l3Conflicts, l3OspfStanza,
  effectiveTransitInterface, l3RequestOf,
  L3_DUMMY_NAMES, L3_SECGW_POOL_DUMMY, type L3Plan, type AutoconfigL3Env, type L3HostFacts, type TransitFacts,
} from '../autoconfig-l3';
import { AUTOCONFIG_SERVICES } from '../autoconfig-plan';
import { parseOspfRoutes, parseRoutes, parseAllAddresses } from '../../../infrastructure/network/l3-host-facts';

const TRANSIT: TransitFacts = { interfaceName: 'ens19', address: '192.168.253.251', prefix: 24, bindAddress: false };

function env(over: Record<string, string> = {}): AutoconfigL3Env {
  return readAutoconfigL3Env({
    AUTOCONFIG_MODE: 'l3',
    AUTOCONFIG_SERVICE_SUBNET: '10.0.71.0/24',
    AUTOCONFIG_TRANSIT_INTERFACE: 'ens19',
    ...over,
  });
}

function plan(over: Record<string, string> = {}, transit: TransitFacts = TRANSIT): L3Plan {
  const r = planL3(env(over), transit, 'ens18');
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.plan;
}

const NO_FACTS: L3HostFacts = { addresses: [], routes: [], ospfRoutes: [] };

describe('AUTOCONFIG_MODE', () => {
  it('defaults to l2, so every existing deployment keeps the flat design', () => {
    expect(readAutoconfigMode({})).toEqual({ mode: 'l2' });
    expect(readAutoconfigMode({ AUTOCONFIG_MODE: '' })).toEqual({ mode: 'l2' });
  });

  it('accepts l3 in any case', () => {
    expect(readAutoconfigMode({ AUTOCONFIG_MODE: 'L3' }).mode).toBe('l3');
  });

  it('reports a typo instead of silently falling back to the flat design', () => {
    const r = readAutoconfigMode({ AUTOCONFIG_MODE: 'layer3' });
    expect(r.error).toMatch(/must be "l2" or "l3"/);
  });

  it('defaults OSPF priority to 0 and area to 0', () => {
    const e = readAutoconfigL3Env({});
    expect(e.ospfPriority).toBe('0');
    expect(e.ospfArea).toBe('0');
    expect(e.ospfRouterId).toBeNull();
  });
});

describe('planL3 — deterministic allocation', () => {
  it('puts service N on network + N, in the frozen service order, each on its named dummy', () => {
    const p = plan();
    expect(p.services.map(s => [s.key, s.ip])).toEqual(
      AUTOCONFIG_SERVICES.map((s, i) => [s.key, `10.0.71.${i + 1}`]));
    const byKey = new Map(p.l3.interfaces.map(i => [i.key, i]));
    expect(byKey.get('amfNgap')).toEqual({ key: 'amfNgap', name: 'dummy-amf', ip: '10.0.71.1', prefix: 32 });
    expect(byKey.get('pstnTrunk')).toEqual({ key: 'pstnTrunk', name: 'dummy-pstn-ext', ip: '10.0.71.10', prefix: 32 });
  });

  it('uses the reference host\'s interface names', () => {
    expect(Object.values(L3_DUMMY_NAMES).sort()).toEqual([
      'dummy-amf', 'dummy-dns', 'dummy-epdg', 'dummy-ims', 'dummy-mmsc',
      'dummy-pstn-ext', 'dummy-s1mme', 'dummy-s1u', 'dummy-secgw', 'dummy-upf',
    ]);
    for (const n of [...Object.values(L3_DUMMY_NAMES), L3_SECGW_POOL_DUMMY]) expect(n.length).toBeLessThanOrEqual(15);
  });

  it('gives every service a dummy name (a service appended without one fails loudly)', () => {
    for (const s of AUTOCONFIG_SERVICES) expect(L3_DUMMY_NAMES[s.key]).toBeTruthy();
  });

  it('is the same plan every time', () => {
    expect(plan()).toEqual(plan());
  });

  it('defaults the router-id to the transit address and the priority to 0', () => {
    expect(plan().l3.ospf).toEqual({ routerId: '192.168.253.251', area: '0', priority: 0 });
  });

  it('takes an explicit router-id, area and priority', () => {
    const p = plan({ AUTOCONFIG_OSPF_ROUTER_ID: '10.255.0.7', AUTOCONFIG_OSPF_AREA: '0.0.0.5', AUTOCONFIG_OSPF_PRIORITY: '3' });
    expect(p.l3.ospf).toEqual({ routerId: '10.255.0.7', area: '0.0.0.5', priority: 3 });
  });

  it('records the transit network, not the host address', () => {
    expect(plan().l3.transit.network).toBe('192.168.253.0/24');
  });

  it('advertises every service /32 and the pool, and never the transit', () => {
    const p = plan();
    expect(p.l3.advertised).toEqual([...p.services.map(s => `${s.ip}/32`), '10.0.71.248/29']);
    expect(p.l3.advertised).not.toContain('192.168.253.0/24');
  });
});

describe('planL3 — the SecGW pool', () => {
  it('takes the LAST aligned block, so an appended service can never land in it', () => {
    const p = plan();
    expect(p.secgwPoolCidr).toBe('10.0.71.248/29');
    expect(p.secgwPool[0]).toBe('10.0.71.248');
    expect(p.secgwPool[p.secgwPool.length - 1]).toBe('10.0.71.255');
  });

  it('carries the pool on its own dummy at the pool\'s network address, which no radio is ever given', () => {
    const pool = plan().l3.interfaces.find(i => i.name === L3_SECGW_POOL_DUMMY);
    expect(pool).toEqual({ key: 'secgwPool', name: 'dummy-secgwpool', ip: '10.0.71.248', prefix: 29 });
  });

  it.each([
    ['8', '10.0.71.248/29'],
    ['16', '10.0.71.240/28'],
    ['5', '10.0.71.248/29'],   // rounded up to the aligned block
    ['2', '10.0.71.252/30'],   // never smaller than a /30 (network + broadcast + 2)
    ['64', '10.0.71.192/26'],
  ])('pool of %s -> %s, aligned on its own size', (size, cidr) => {
    const p = plan({ AUTOCONFIG_SECGW_POOL_SIZE: size });
    expect(p.secgwPoolCidr).toBe(cidr);
    const [ip, pfx] = cidr.split('/');
    const last = Number(ip.split('.')[3]);
    expect(last % 2 ** (32 - Number(pfx))).toBe(0);
    for (const s of p.services) expect(p.secgwPool).not.toContain(s.ip);
  });

  it('refuses when services and the pool do not fit', () => {
    const r = planL3(env({ AUTOCONFIG_SERVICE_SUBNET: '10.0.71.0/27', AUTOCONFIG_SECGW_POOL_SIZE: '32' }), TRANSIT, 'ens18');
    expect(r.ok).toBe(false);
  });

  it('fits in a /27 with the default pool', () => {
    const r = planL3(env({ AUTOCONFIG_SERVICE_SUBNET: '10.0.71.32/27' }), TRANSIT, 'ens18');
    expect(r.ok && r.plan.secgwPoolCidr).toBe('10.0.71.56/29');
  });
});

describe('planL3 — refusals', () => {
  const bad = (over: Record<string, string>, transit = TRANSIT, mgmt = 'ens18'): string[] => {
    const r = planL3(env(over), transit, mgmt);
    return r.ok ? [] : r.errors.map(e => e.field);
  };
  it('a host address instead of a network', () => expect(bad({ AUTOCONFIG_SERVICE_SUBNET: '10.0.71.5/24' })).toContain('AUTOCONFIG_SERVICE_SUBNET'));
  it('a malformed subnet', () => expect(bad({ AUTOCONFIG_SERVICE_SUBNET: '10.0.71.0' })).toContain('AUTOCONFIG_SERVICE_SUBNET'));
  it('a subnet overlapping the transit', () => expect(bad({ AUTOCONFIG_SERVICE_SUBNET: '192.168.253.0/24' })).toContain('AUTOCONFIG_SERVICE_SUBNET'));
  it('a bad area', () => expect(bad({ AUTOCONFIG_OSPF_AREA: 'backbone' })).toContain('AUTOCONFIG_OSPF_AREA'));
  it('a bad priority', () => expect(bad({ AUTOCONFIG_OSPF_PRIORITY: '256' })).toContain('AUTOCONFIG_OSPF_PRIORITY'));
  it('a router-id inside the service subnet', () => expect(bad({ AUTOCONFIG_OSPF_ROUTER_ID: '10.0.71.200' })).toContain('AUTOCONFIG_OSPF_ROUTER_ID'));
  it('the management NIC as the transit', () => expect(bad({ AUTOCONFIG_TRANSIT_INTERFACE: 'ens18' })).toContain('AUTOCONFIG_TRANSIT_INTERFACE'));
});

describe('resolveTransit', () => {
  const e = (addr?: string): AutoconfigL3Env => env(addr ? { AUTOCONFIG_TRANSIT_ADDRESS: addr } : {});
  it('uses the one address an interface already has', () => {
    const r = resolveTransit(e(), [{ ip: '192.168.253.2', prefix: 24 }]);
    expect(r.ok && r.transit).toEqual({ interfaceName: 'ens19', address: '192.168.253.2', prefix: 24, bindAddress: false });
  });
  it('binds the configured address only on an interface with none', () => {
    const r = resolveTransit(e('192.168.253.251/24'), []);
    expect(r.ok && r.transit.bindAddress).toBe(true);
  });
  it('refuses to re-address a transit link that already has a different address', () => {
    expect(resolveTransit(e('192.168.253.251/24'), [{ ip: '192.168.253.2', prefix: 24 }]).ok).toBe(false);
  });
  it('refuses a mask mismatch, which OSPF would refuse as an adjacency', () => {
    expect(resolveTransit(e('192.168.253.2/30'), [{ ip: '192.168.253.2', prefix: 24 }]).ok).toBe(false);
  });
  it('accepts the setting when it names an address already there', () => {
    const r = resolveTransit(e('192.168.253.2/24'), [{ ip: '192.168.253.2', prefix: 24 }]);
    expect(r.ok && r.transit.bindAddress).toBe(false);
  });
  it('refuses an address-less interface with nothing to bind', () => {
    expect(resolveTransit(e(), []).ok).toBe(false);
  });
  it('refuses an ambiguous interface', () => {
    expect(resolveTransit(e(), [{ ip: '192.168.253.2', prefix: 24 }, { ip: '192.168.254.2', prefix: 24 }]).ok).toBe(false);
  });
});

describe('l3Conflicts — the /24 must be entirely unused', () => {
  const p = plan();
  const none = new Set<string>();

  it('clean host: no conflicts', () => {
    expect(l3Conflicts(p, NO_FACTS, none)).toEqual([]);
  });

  it('refuses an address in the subnet on any other interface', () => {
    const c = l3Conflicts(p, { ...NO_FACTS, addresses: [{ iface: 'ens18', ip: '10.0.71.77', prefix: 32 }] }, none);
    expect(c).toHaveLength(1);
    expect(c[0]).toMatch(/10\.0\.71\.77.*ens18/);
  });

  it('refuses an interface whose connected network covers the subnet', () => {
    expect(l3Conflicts(p, { ...NO_FACTS, addresses: [{ iface: 'ens18', ip: '10.0.5.1', prefix: 16 }] }, none)).toHaveLength(1);
  });

  it('refuses a hand-built dummy of OUR name carrying an address no manifest records', () => {
    // The reference host's own shape: re-addressing it would move a live service.
    const c = l3Conflicts(p, { ...NO_FACTS, addresses: [{ iface: 'dummy-amf', ip: '10.0.71.155', prefix: 32 }] }, none);
    expect(c).toHaveLength(1);
  });

  it('accepts an interface already carrying exactly its planned address (an interrupted run)', () => {
    expect(l3Conflicts(p, { ...NO_FACTS, addresses: [{ iface: 'dummy-amf', ip: '10.0.71.1', prefix: 32 }] }, none)).toEqual([]);
  });

  it('accepts one of our dummies carrying an address the manifest recorded', () => {
    const facts = { ...NO_FACTS, addresses: [{ iface: 'dummy-secgwpool', ip: '10.0.71.240', prefix: 28 }] };
    expect(l3Conflicts(p, facts, new Set(['10.0.71.240']))).toEqual([]);
    expect(l3Conflicts(p, facts, none)).toHaveLength(1);
  });

  it('refuses a kernel route inside the subnet', () => {
    const c = l3Conflicts(p, { ...NO_FACTS, routes: [{ dst: '10.0.71.128/25', gateway: '192.168.253.1', dev: 'ens19', protocol: 'ospf' }] }, none);
    expect(c[0]).toMatch(/kernel already routes 10\.0\.71\.128\/25 via 192\.168\.253\.1/);
  });

  it('refuses a /32 kernel route, which ip -j writes without a prefix', () => {
    expect(l3Conflicts(p, { ...NO_FACTS, routes: [{ dst: '10.0.71.9', dev: 'ens19' }] }, none)).toHaveLength(1);
  });

  it('refuses a covering summary route', () => {
    expect(l3Conflicts(p, { ...NO_FACTS, routes: [{ dst: '10.0.0.0/8', gateway: '192.168.253.1' }] }, none)).toHaveLength(1);
  });

  it('ignores the default route, which covers everything and says nothing', () => {
    expect(l3Conflicts(p, { ...NO_FACTS, routes: [{ dst: 'default', gateway: '172.16.0.1' }, { dst: '0.0.0.0/0' }] }, none)).toEqual([]);
  });

  it('ignores a route on one of our own dummies (the SecGW pool route)', () => {
    expect(l3Conflicts(p, { ...NO_FACTS, routes: [{ dst: '10.0.71.248/29', dev: 'dummy-secgw' }] }, none)).toEqual([]);
  });

  it('refuses a prefix OSPF carries from another router, even when no route reached the kernel', () => {
    const c = l3Conflicts(p, { ...NO_FACTS, ospfRoutes: [{ prefix: '10.0.71.5/32', directlyAttachedTo: [], advertisedBy: ['172.16.1.1'] }] }, none);
    expect(c[0]).toMatch(/advertised by 172\.16\.1\.1/);
  });

  it('ignores our own stubs and our own router-id in the OSPF table', () => {
    expect(l3Conflicts(p, {
      ...NO_FACTS,
      ospfRoutes: [
        { prefix: '10.0.71.1/32', directlyAttachedTo: ['dummy-amf'], advertisedBy: [] },
        { prefix: '10.0.71.2/32', directlyAttachedTo: [], advertisedBy: ['192.168.253.251'] },
      ],
    }, none)).toEqual([]);
  });

  it('treats an unreadable LSDB as no LSDB, leaving the other two checks', () => {
    expect(l3Conflicts(p, { ...NO_FACTS, ospfRoutes: null }, none)).toEqual([]);
  });
});

describe('l3Conflicts against the reference host\'s real state', () => {
  // Captured read-only from the live core 2027-01-01 (`ip -j` output is
  // reconstructed from `ip -br addr` / `ip route`; the OSPF JSON is verbatim
  // for the entries kept).
  const addrs = JSON.stringify([
    { ifname: 'ens18', addr_info: [{ family: 'inet', local: '172.16.0.168', prefixlen: 24 }] },
    { ifname: 'ens20', addr_info: [{ family: 'inet', local: '192.168.253.2', prefixlen: 24 }] },
    { ifname: 'dummy-amf', addr_info: [{ family: 'inet', local: '10.0.1.155', prefixlen: 32 }] },
    { ifname: 'dummy-upf', addr_info: [{ family: 'inet', local: '10.0.1.156', prefixlen: 32 }] },
    { ifname: 'ogstun', addr_info: [{ family: 'inet', local: '10.45.0.1', prefixlen: 24 }] },
  ]);
  const routes = JSON.stringify([
    { dst: 'default', gateway: '172.16.0.1', dev: 'ens18', protocol: 'static' },
    { dst: '10.0.2.0/24', gateway: '192.168.253.1', dev: 'ens20', protocol: 'ospf' },
    { dst: '10.45.0.0/24', dev: 'ogstun', protocol: 'kernel' },
    { dst: '172.16.0.0/24', dev: 'ens18', protocol: 'kernel' },
    { dst: '192.168.253.0/24', dev: 'ens20', protocol: 'kernel' },
  ]);
  const ospf = '{"10.0.1.155/32":{"routeType":"N","transit":false,"cost":10,"area":"0.0.0.0","nexthops":[{"ip":" ","directlyAttachedTo":"dummy-amf"}]},' +
    '"10.0.2.0/24":{"routeType":"N","transit":false,"cost":50,"area":"0.0.0.0","nexthops":[{"ip":"192.168.253.1","via":"ens20","advertisedRouter":"172.16.1.1"}]},' +
    '"10.0.70.10/32":{"routeType":"N","transit":false,"cost":20,"area":"0.0.0.0","nexthops":[{"ip":"192.168.253.250","via":"ens20","advertisedRouter":"192.168.253.250"}]},' +
    '"172.16.1.1":{"routeType":"R ","cost":10,"area":"0.0.0.0","routerType":"asbr","nexthops":[{"ip":"192.168.253.1","via":"ens20"}]},' +
    '"172.16.1.0/24":{"routeType":"N E2","cost":10,"type2cost":20,"tag":0,"nexthops":[{"ip":"192.168.253.1","via":"ens20","advertisedRouter":"172.16.1.1"}]}}';
  const facts: L3HostFacts = {
    addresses: parseAllAddresses(addrs), routes: parseRoutes(routes), ospfRoutes: parseOspfRoutes(ospf),
  };
  const mk = (subnet: string): L3Plan => {
    const r = planL3(env({ AUTOCONFIG_SERVICE_SUBNET: subnet }), { ...TRANSIT, interfaceName: 'ens20', address: '192.168.253.2' }, 'ens18');
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    return r.plan;
  };

  it('parses the router routes out (keys without a prefix)', () => {
    expect(facts.ospfRoutes?.map(r => r.prefix)).toEqual(['10.0.1.155/32', '10.0.2.0/24', '10.0.70.10/32', '172.16.1.0/24']);
  });

  it('refuses this host\'s own hand-built service block, which no manifest records', () => {
    expect(l3Conflicts(mk('10.0.1.0/24'), facts, new Set()).length).toBeGreaterThan(0);
  });

  it('refuses the RAN block, learned from the DR', () => {
    expect(l3Conflicts(mk('10.0.2.0/24'), facts, new Set()).join('\n')).toMatch(/10\.0\.2\.0\/24/);
  });

  it('refuses a block another test host advertises', () => {
    expect(l3Conflicts(mk('10.0.70.0/24'), facts, new Set()).join('\n')).toMatch(/advertised by 192\.168\.253\.250/);
  });

  it('refuses the UE pool', () => {
    expect(l3Conflicts(mk('10.45.0.0/24'), facts, new Set()).length).toBeGreaterThan(0);
  });

  it('accepts a genuinely unused block', () => {
    expect(l3Conflicts(mk('10.0.71.0/24'), facts, new Set())).toEqual([]);
  });
});

describe('l3OspfStanza — exactly the routed statements, and nothing that advertises a UE pool', () => {
  const lines = l3OspfStanza(plan());

  it('is exactly this', () => {
    expect(lines).toEqual([
      ...['dummy-amf', 'dummy-upf', 'dummy-s1mme', 'dummy-s1u', 'dummy-ims', 'dummy-mmsc', 'dummy-dns',
        'dummy-epdg', 'dummy-secgw', 'dummy-pstn-ext', 'dummy-secgwpool']
        .flatMap(n => [`interface ${n}`, ' ip ospf passive', 'exit']),
      'interface ens19', ' ip ospf priority 0', 'exit',
      'router ospf',
      ' ospf router-id 192.168.253.251',
      ...Array.from({ length: 10 }, (_, i) => ` network 10.0.71.${i + 1}/32 area 0`),
      ' network 10.0.71.248/29 area 0',
      ' network 192.168.253.0/24 area 0',
      'exit',
    ]);
  });

  it('never redistributes or originates a default', () => {
    expect(lines.join('\n')).not.toMatch(/redistribute|default-information/);
  });

  it('never names a UE pool', () => {
    expect(lines.join('\n')).not.toMatch(/10\.4[56]\./);
  });
});

describe('single-NIC mode (AUTOCONFIG_L3_SINGLE_NIC=true)', () => {
  const MGMT: TransitFacts = { interfaceName: 'ens18', address: '172.16.0.50', prefix: 24, bindAddress: false };
  const single = (over: Record<string, string> = {}): AutoconfigL3Env =>
    env({ AUTOCONFIG_TRANSIT_INTERFACE: '', AUTOCONFIG_L3_SINGLE_NIC: 'true', ...over });

  it('is off unless asked for, so the management NIC as transit is still refused by default', () => {
    expect(readAutoconfigL3Env({}).singleNic).toBe(false);
    const r = planL3(env({ AUTOCONFIG_TRANSIT_INTERFACE: 'ens18' }), MGMT, 'ens18');
    expect(r.ok).toBe(false);
  });

  it('treats an empty transit interface as the management interface', () => {
    expect(effectiveTransitInterface(single(), 'ens18')).toBe('ens18');
    expect(effectiveTransitInterface(env({ AUTOCONFIG_TRANSIT_INTERFACE: '' }), 'ens18')).toBeNull();
  });

  it('plans OSPF on the management interface, with the router-id defaulting to its address', () => {
    const r = planL3(single(), MGMT, 'ens18');
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    expect(r.plan.l3.singleNic).toBe(true);
    expect(r.plan.l3.transit).toMatchObject({ interfaceName: 'ens18', address: '172.16.0.50', network: '172.16.0.0/24', bindAddress: false });
    expect(r.plan.l3.ospf).toEqual({ routerId: '172.16.0.50', area: '0', priority: 0 });
    expect(l3RequestOf(r.plan).singleNic).toBe(true);
  });

  it('puts every service address on a dummy and adds nothing to the management NIC', () => {
    const r = planL3(single(), MGMT, 'ens18');
    if (!r.ok) throw new Error('plan failed');
    expect(r.plan.l3.interfaces.every(i => i.name.startsWith('dummy-'))).toBe(true);
    expect(r.plan.l3.interfaces.some(i => i.name === 'ens18')).toBe(false);
    expect(r.plan.allAddresses).not.toContain('172.16.0.50');
    const stanza = l3OspfStanza(r.plan);
    expect(stanza).toContain('interface ens18');
    expect(stanza).toContain(' ip ospf priority 0');
    expect(stanza).toContain(' network 172.16.0.0/24 area 0');
  });

  it('refuses a transit interface other than the management one', () => {
    const r = planL3(single({ AUTOCONFIG_TRANSIT_INTERFACE: 'ens19' }), { ...MGMT, interfaceName: 'ens19' }, 'ens18');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.map(e => e.field)).toContain('AUTOCONFIG_TRANSIT_INTERFACE');
  });

  it('refuses a plan that would bind an address on the management NIC', () => {
    const r = planL3(single(), { ...MGMT, bindAddress: true }, 'ens18');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.map(e => e.field)).toContain('AUTOCONFIG_TRANSIT_ADDRESS');
  });

  it('refuses a service subnet overlapping the management LAN', () => {
    expect(planL3(single({ AUTOCONFIG_SERVICE_SUBNET: '172.16.0.0/24' }), MGMT, 'ens18').ok).toBe(false);
  });

  describe('resolveTransit', () => {
    const e = (addr = ''): AutoconfigL3Env => ({ ...single({ AUTOCONFIG_TRANSIT_ADDRESS: addr }), transitInterface: 'ens18' });
    it('peers from the management address as it is, never binding', () => {
      const r = resolveTransit(e(), [{ ip: '172.16.0.50', prefix: 24 }]);
      expect(r).toEqual({ ok: true, transit: { interfaceName: 'ens18', address: '172.16.0.50', prefix: 24, bindAddress: false } });
    });
    it('never binds even when an address is given for an address-less interface', () => {
      expect(resolveTransit(e('172.16.0.50/24'), []).ok).toBe(false);
    });
    it('refuses an address the management NIC does not have', () => {
      expect(resolveTransit(e('172.16.0.99/24'), [{ ip: '172.16.0.50', prefix: 24 }]).ok).toBe(false);
    });
    it('takes the named one when the management NIC has several', () => {
      const r = resolveTransit(e('172.16.0.51/24'), [{ ip: '172.16.0.50', prefix: 24 }, { ip: '172.16.0.51', prefix: 24 }]);
      expect(r.ok && r.transit).toMatchObject({ address: '172.16.0.51', bindAddress: false });
    });
    it('refuses to guess between several', () => {
      expect(resolveTransit(e(), [{ ip: '172.16.0.50', prefix: 24 }, { ip: '172.16.0.51', prefix: 24 }]).ok).toBe(false);
    });
  });

  it('leaves two-NIC requests without a singleNic key, so existing manifests still compare equal', () => {
    expect('singleNic' in l3RequestOf(plan())).toBe(false);
    expect(plan().l3.singleNic).toBeUndefined();
  });
});
