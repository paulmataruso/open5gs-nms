import {
  desiredOspfFromPlan, parseLiveOspf, planIncrementalOspf, l3MigrationState, forbiddenL3ConfigLines,
  vtyshArgs, type DesiredOspf,
} from '../autoconfig-ospf';
import { buildFrrConfig, type MigrationState } from '../frr-config-generator';
import { planL3, readAutoconfigL3Env, type L3Plan } from '../../../../domain/services/autoconfig-l3';

function plan(over: Record<string, string> = {}, transitIface = 'ens19', transitAddr = '192.168.253.251'): L3Plan {
  const r = planL3(readAutoconfigL3Env({
    AUTOCONFIG_SERVICE_SUBNET: '10.0.71.0/24', AUTOCONFIG_TRANSIT_INTERFACE: transitIface, ...over,
  }), { interfaceName: transitIface, address: transitAddr, prefix: 24, bindAddress: false }, 'ens18');
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.plan;
}

const INIT: MigrationState = {
  phase: 'INIT', protocol: null, protocolConfig: null,
  mgmtInterface: null, transitInterface: null, transitCidr: null,
  servicePlaneInterface: null, serviceMappings: [], routeFilters: [],
  backupTimestamp: null, log: [], updatedAt: '2027-01-01T00:00:00.000Z',
};
const NOW = new Date('2027-01-01T00:00:00Z');
const FACTS = { version: '10.6.1-open5gsnms1', hostname: 'test-core' };
const UE_POOLS = ['10.45.0.1/16', '10.46.0.1/16'];
const EMPTY = parseLiveOspf('');

/** The reference host's running-config, verbatim except the prefix-lists/route-maps. */
const LIVE_REFERENCE = `Building configuration...

Current configuration:
!
frr version 10.6.1-open5gsnms1
frr defaults traditional
hostname open5gs-core
!
interface dummy-amf
 ip ospf passive
exit
!
interface dummy-dns
 ip ospf passive
exit
!
interface dummy-secgw
 ip ospf passive
exit
!
interface ens18
 ip ospf passive
exit
!
interface ens20
 ip ospf priority 0
exit
!
interface ogstun
 ip ospf passive
exit
!
router ospf
 ospf router-id 192.168.253.2
 network 10.0.1.155/32 area 0
 network 10.0.1.156/32 area 0
 network 10.0.1.195/32 area 0
 network 192.168.253.0/24 area 0
exit
!
ip protocol ospf route-map NMS_IN
!
end
`;

describe('parseLiveOspf', () => {
  const live = parseLiveOspf(LIVE_REFERENCE);
  it('reads the process, router-id, networks and per-interface settings', () => {
    expect(live.protocols).toEqual(['ospf']);
    expect(live.routerId).toBe('192.168.253.2');
    expect(live.networks).toContainEqual({ cidr: '192.168.253.0/24', area: '0' });
    expect(live.networks).toHaveLength(4);
    expect(live.interfaces.get('ens20')).toEqual({ passive: false, priority: 0 });
    expect(live.interfaces.get('dummy-amf')).toEqual({ passive: true, priority: null });
  });
  it('is empty for a router with nothing configured', () => {
    expect(EMPTY.ospf).toBe(false);
    expect(EMPTY.protocols).toEqual([]);
  });
});

describe('fresh path: the frr.conf rendered by the FRR page\'s own generator', () => {
  const desired = desiredOspfFromPlan(plan());
  const config = buildFrrConfig(l3MigrationState(INIT, desired, 'ens18', NOW), FACTS);
  const body = config.split('\n').map(l => l.trim());

  it('has the router-id, every service /32, the pool and the transit network', () => {
    expect(body).toContain('ospf router-id 192.168.253.251');
    for (let i = 1; i <= 10; i++) expect(body).toContain(`network 10.0.71.${i}/32 area 0`);
    expect(body).toContain('network 10.0.71.248/29 area 0');
    expect(body).toContain('network 192.168.253.0/24 area 0');
  });

  it('puts priority 0 on the transit interface', () => {
    const at = body.indexOf('interface ens19');
    expect(at).toBeGreaterThan(-1);
    expect(body[at + 1]).toBe('ip ospf priority 0');
  });

  it('has exactly these network statements — nothing else is advertised', () => {
    expect(body.filter(l => l.startsWith('network ')).sort()).toEqual([
      ...Array.from({ length: 10 }, (_, i) => `network 10.0.71.${i + 1}/32 area 0`),
      'network 10.0.71.248/29 area 0',
      'network 192.168.253.0/24 area 0',
    ].sort());
  });

  it('never contains a redistribute or default-information line', () => {
    expect(config).not.toMatch(/^\s*redistribute\b/m);
    expect(config).not.toMatch(/^\s*default-information\b/m);
    expect(forbiddenL3ConfigLines(config, UE_POOLS)).toEqual([]);
  });

  it('never advertises a UE pool — even when the stored FRR state asked for one and for redistribute', () => {
    // The worst stored state the FRR page can leave behind: routed UE pools
    // and the redistribute method. L3 mode must override both.
    const dirty: MigrationState = {
      ...INIT,
      protocol: 'ospf',
      protocolConfig: { protocol: 'ospf', area: '0', redistributeMethod: 'redistribute', passiveInterfaces: ['ens18'] },
      ueSubnets: [{ subnet: '10.45.0.0/16', dev: 'ogstun' }, { subnet: '10.46.0.0/16', dev: 'ogstun2' }],
    };
    const out = buildFrrConfig(l3MigrationState(dirty, desired, 'ens18', NOW), FACTS);
    expect(out).not.toMatch(/10\.4[56]\./);
    expect(out).not.toMatch(/redistribute/);
    expect(forbiddenL3ConfigLines(out, UE_POOLS)).toEqual([]);
  });

  it('keeps what the operator set on the FRR page (clone and mutate)', () => {
    const prev: MigrationState = {
      ...INIT, protocol: 'ospf',
      protocolConfig: { protocol: 'ospf', passiveInterfaces: ['apn-gprs'] },
      serviceMappings: [{ service: 'extra', ip: '10.9.9.9', dummyName: 'dummy-extra' }],
    };
    const s = l3MigrationState(prev, desired, 'ens18', NOW);
    expect(s.protocolConfig?.passiveInterfaces).toContain('apn-gprs');
    expect(s.serviceMappings.map(m => m.dummyName)).toContain('dummy-extra');
    expect(s.serviceMappings.find(m => m.dummyName === 'dummy-secgwpool')).toEqual(
      { service: 'secgwPool', ip: '10.0.71.248', dummyName: 'dummy-secgwpool', prefix: 29 });
  });
});

describe('forbiddenL3ConfigLines', () => {
  it('catches redistribute, default-information and a UE pool network', () => {
    expect(forbiddenL3ConfigLines(
      'router ospf\n redistribute connected\n default-information originate\n network 10.45.0.0/16 area 0\n network 10.0.71.1/32 area 0\n',
      UE_POOLS,
    )).toEqual(['redistribute connected', 'default-information originate', 'network 10.45.0.0/16 area 0']);
  });
});

describe('incremental path against a router that is already running OSPF', () => {
  // The reference host: router-id 192.168.253.2 on ens20 at priority 0.
  const desired = desiredOspfFromPlan(plan({}, 'ens20', '192.168.253.2'));
  const live = parseLiveOspf(LIVE_REFERENCE);
  const inc = planIncrementalOspf(desired, live, '192.168.253.2');

  it('only adds — never a `no`, never a router-id or priority change on a live adjacency', () => {
    expect(inc.refusals).toEqual([]);
    expect(inc.commands.filter(c => c.startsWith('no '))).toEqual([]);
    expect(inc.commands.some(c => c.startsWith('ospf router-id'))).toBe(false);
    expect(inc.commands.some(c => c.startsWith('ip ospf priority'))).toBe(false);
  });

  it('adds every missing service prefix and the pool, and not the transit it already has', () => {
    const nets = inc.commands.filter(c => c.startsWith('network '));
    expect(nets).toEqual([
      ...Array.from({ length: 10 }, (_, i) => `network 10.0.71.${i + 1}/32 area 0`),
      'network 10.0.71.248/29 area 0',
    ]);
  });

  it('marks only the dummies that are not already passive', () => {
    const passive = inc.commands.filter((c, i) => c.startsWith('interface ') && inc.commands[i + 1] === 'ip ospf passive');
    expect(passive).not.toContain('interface dummy-amf');
    expect(passive).toContain('interface dummy-secgwpool');
  });

  it('is wrapped for vtysh and ends the session', () => {
    expect(inc.commands[0]).toBe('configure terminal');
    expect(inc.commands[inc.commands.length - 1]).toBe('end');
    expect(vtyshArgs(['a', 'b'])).toEqual(['-c', 'a', '-c', 'b']);
  });

  it('is a no-op once everything is there (re-run idempotence)', () => {
    const applied = LIVE_REFERENCE.replace(' network 192.168.253.0/24 area 0',
      [...desired.advertised.map(p => ` network ${p} area 0`), ' network 192.168.253.0/24 area 0'].join('\n'))
      + desired.passive.map(n => `interface ${n}\n ip ospf passive\nexit\n`).join('');
    const again = planIncrementalOspf(desired, parseLiveOspf(applied), '192.168.253.2');
    expect(again).toEqual({ refusals: [], commands: [], changes: [] });
  });

  it('refuses a different live router-id rather than re-originating every LSA', () => {
    const d: DesiredOspf = { ...desired, routerId: '192.168.253.251' };
    const r = planIncrementalOspf(d, live, '192.168.253.2');
    expect(r.refusals[0]).toMatch(/router-id is 192\.168\.253\.2/);
    expect(r.commands).toEqual([]);
  });

  it('refuses to change the priority of a transit interface that is already in OSPF', () => {
    const r = planIncrementalOspf({ ...desired, priority: 1 }, live, '192.168.253.2');
    expect(r.refusals[0]).toMatch(/priority 0, not 1/);
    expect(r.commands).toEqual([]);
  });

  it('refuses a prefix already in a different area', () => {
    const d = { ...desired, area: '1' };
    expect(planIncrementalOspf(d, live, '192.168.253.2').refusals.join()).toMatch(/already in OSPF area 0, not 1/);
  });

  it('refuses a router that runs another protocol', () => {
    expect(planIncrementalOspf(desired, parseLiveOspf('router bgp 65001\nexit\n'), null).refusals[0]).toMatch(/running bgp/);
  });

  it('withdraws only what a previous run advertised and the router really has', () => {
    const withLegacy = LIVE_REFERENCE.replace(' network 10.0.1.155/32 area 0', ' network 10.0.1.155/32 area 0\n network 10.0.70.5/32 area 0');
    const r = planIncrementalOspf(desired, parseLiveOspf(withLegacy), '192.168.253.2', ['10.0.70.5/32', '10.0.99.1/32', '10.0.71.1/32']);
    expect(r.commands).toContain('no network 10.0.70.5/32 area 0');
    expect(r.commands.join()).not.toMatch(/no network 10\.0\.99\.1/);
    expect(r.commands.join()).not.toMatch(/no network 10\.0\.71\.1/);
  });
});

describe('incremental path on an ospfd with nothing configured yet', () => {
  const desired = desiredOspfFromPlan(plan());
  const live = parseLiveOspf('router ospf\nexit\n');
  const inc = planIncrementalOspf(desired, live, null);

  it('sets the router-id', () => {
    expect(inc.commands).toContain('ospf router-id 192.168.253.251');
  });

  it('sets passive and the transit priority BEFORE any network statement enables OSPF on them', () => {
    const firstNetwork = inc.commands.findIndex(c => c.startsWith('network '));
    const priority = inc.commands.indexOf('ip ospf priority 0');
    const lastPassive = inc.commands.lastIndexOf('ip ospf passive');
    expect(priority).toBeGreaterThan(-1);
    expect(priority).toBeLessThan(firstNetwork);
    expect(lastPassive).toBeLessThan(firstNetwork);
  });

  it('adds the transit network last, once everything it will advertise is in place', () => {
    const nets = inc.commands.filter(c => c.startsWith('network '));
    expect(nets[nets.length - 1]).toBe('network 192.168.253.0/24 area 0');
  });

  it('never emits redistribute, default-information or a UE pool', () => {
    const all = inc.commands.join('\n');
    expect(all).not.toMatch(/redistribute|default-information|10\.4[56]\./);
  });
});

describe('single-NIC mode: the management interface is the transit', () => {
  function singlePlan(): L3Plan {
    const r = planL3(readAutoconfigL3Env({
      AUTOCONFIG_SERVICE_SUBNET: '10.0.75.0/24', AUTOCONFIG_L3_SINGLE_NIC: 'true',
    }), { interfaceName: 'ens18', address: '172.16.0.50', prefix: 24, bindAddress: false }, 'ens18');
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    return r.plan;
  }
  const desired = desiredOspfFromPlan(singlePlan());

  it('renders OSPF on the management interface at priority 0, never passive — even when the stored state lists it passive', () => {
    const prev: MigrationState = {
      ...INIT, protocol: 'ospf',
      protocolConfig: { protocol: 'ospf', passiveInterfaces: ['ens18', 'apn-gprs'] },
    };
    const s = l3MigrationState(prev, desired, 'ens18', NOW);
    expect(s.protocolConfig?.passiveInterfaces).not.toContain('ens18');
    expect(s.protocolConfig?.passiveInterfaces).toContain('apn-gprs');
    const out = buildFrrConfig(s, FACTS);
    expect(out).toMatch(/interface ens18\n\s+ip ospf priority 0\n/);
    expect(out).not.toMatch(/interface ens18\n\s+ip ospf passive/);
    expect(out).toContain('network 172.16.0.0/24 area 0');
    expect(out).toContain('ospf router-id 172.16.0.50');
  });

  it('refuses, changing nothing, when the live router has the management interface passive', () => {
    const live = parseLiveOspf('interface ens18\n ip ospf passive\nexit\n!\nrouter ospf\n ospf router-id 172.16.0.50\nexit\n');
    const p = planIncrementalOspf(desired, live, '172.16.0.50');
    expect(p.commands).toEqual([]);
    expect(p.refusals.join()).toMatch(/ens18 is passive/);
  });
});
