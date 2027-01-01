import * as fs from 'fs';
import * as path from 'path';
import {
  planServiceOspf, recordServiceMapping, secgwPoolDummyCidr, parseIpBrAddr, type ServiceOspfInput,
} from '../service-ospf';
import { syncServiceOspf, syncServiceAddressOspf, setServiceOspfHost, type ServiceOspfHost } from '../service-ospf-apply';
import { buildFrrConfig, mappingCidr, type MigrationState } from '../frr-config-generator';

// ── Fixtures: a verbatim, read-only copy of the live dev core (VM100) ───────
// `vtysh -c 'show running-config'`, `ip -br addr` and its frr-migration-state
// (log dropped), captured 2027-01-01. Every service dummy there is already
// advertised and passive by hand, so the one correct answer for every module
// is: send nothing, write nothing.
const FX = path.join(__dirname, '__fixtures__');
const LIVE_RC = fs.readFileSync(path.join(FX, 'live-dev-running-config.txt'), 'utf-8');
const LIVE_IP = fs.readFileSync(path.join(FX, 'live-dev-ip-br-addr.txt'), 'utf-8');
const LIVE_STATE = JSON.parse(fs.readFileSync(path.join(FX, 'live-dev-frr-state.json'), 'utf-8')) as MigrationState;
const LIVE_POOLS = ['10.45.0.0/24', '10.46.0.0/24'];

const liveInput = (over: Partial<ServiceOspfInput> = {}): ServiceOspfInput => ({
  runningConfig: LIVE_RC, ospfdRunning: true, phase: 'CUTOVER_COMPLETE', ipBrAddr: LIVE_IP,
  uePools: LIVE_POOLS, advertise: [], withdraw: [], ...over,
});

const liveDummies = [...parseIpBrAddr(LIVE_IP)].filter(([n, a]) => n.startsWith('dummy-') && a.length > 0);

describe('the live dev host sees zero changes', () => {
  test('the fixture really is the hand-built router (guards against an empty capture)', () => {
    expect(liveDummies.length).toBe(10);
    expect(LIVE_RC).toContain('network 10.0.1.190/32 area 0');
  });

  test.each(liveDummies)('%s: the planner sends no vtysh command', (name, addrs) => {
    const withdraw = LIVE_STATE.serviceMappings.filter(m => m.dummyName === name).map(mappingCidr).filter(c => c !== addrs[0]);
    const plan = planServiceOspf(liveInput({ advertise: [{ dummyName: name, cidr: addrs[0] }], withdraw }));
    expect(plan.action).toBe('unchanged');
    expect(plan.commands).toEqual([]);
  });

  test.each(liveDummies)('%s: the FRR state is not rewritten', (name, addrs) => {
    expect(recordServiceMapping(LIVE_STATE, 'x', name, addrs[0])).toBeNull();
  });

  test('regenerating frr.conf from the live state renders the same passive stanzas, no new one', () => {
    const out = buildFrrConfig(LIVE_STATE, { version: '10.6.1', hostname: 'open5gs-core' });
    const passive = [...out.matchAll(/^interface (\S+)\n\s+ip ospf passive$/gm)].map(m => m[1]);
    expect(passive).toEqual((LIVE_STATE.protocolConfig as { passiveInterfaces: string[] }).passiveInterfaces);
  });

  test('end to end through the apply path: only reads, no configure/write memory, no state write', async () => {
    const calls: string[][] = [];
    const writes: string[] = [];
    const fake: ServiceOspfHost = {
      run: (cmd, args) => {
        calls.push([cmd, ...args]);
        if (cmd === 'ip') return Promise.resolve({ stdout: LIVE_IP });
        if (args.includes('show daemons')) return Promise.resolve({ stdout: ' mgmtd zebra ospfd staticd watchfrr' });
        if (args.includes('show running-config')) return Promise.resolve({ stdout: LIVE_RC });
        return Promise.resolve({ stdout: '' });
      },
      readFile: p => (p.endsWith('frr-migration-state.json') ? JSON.stringify(LIVE_STATE) : null),
      writeFile: p => { writes.push(p); },
    };
    setServiceOspfHost(fake);
    try {
      for (const [name, addrs] of liveDummies) {
        expect((await syncServiceOspf({ service: name, dummyName: name, cidr: addrs[0] })).action).toBe('unchanged');
        const ip = addrs[0].split('/')[0];
        expect((await syncServiceAddressOspf(name, ip))?.action).toBe('unchanged');
      }
    } finally { setServiceOspfHost(null); }
    const mutating = calls.filter(c => c[0] === 'vtysh' && !c.every((a, i) => i === 0 || a === '-c' || a.startsWith('show ')));
    expect(mutating).toEqual([]);
    expect(writes).toEqual([]);
  });
});

// ── A fresh routed host like VM141 ─────────────────────────────────────────
const VM_RC = `frr version 10.6.1
!
router ospf
 ospf router-id 192.168.253.228
 network 10.0.71.2/32 area 0
 network 192.168.253.0/24 area 0
exit
!
interface dummy-amf
 ip ospf passive
exit
!
`;
const VM_IP = `lo               UNKNOWN        127.0.0.1/8 ::1/128
eth0             UP             172.16.0.4/24
eth1             UP             192.168.253.228/24
dummy-amf        UNKNOWN        10.0.71.2/32
dummy-epdg       UNKNOWN        10.0.71.20/32
ogstun           UNKNOWN        10.45.0.1/16
`;
const vm = (over: Partial<ServiceOspfInput> = {}): ServiceOspfInput => ({
  runningConfig: VM_RC, ospfdRunning: true, phase: 'CUTOVER_COMPLETE', ipBrAddr: VM_IP,
  uePools: ['10.45.0.0/16', '10.46.0.0/24'], advertise: [{ dummyName: 'dummy-epdg', cidr: '10.0.71.20/32' }],
  withdraw: [], ...over,
});

describe('advertising a module dummy', () => {
  test('passive first, then the network statement, in the live area, no restart anywhere', () => {
    const p = planServiceOspf(vm());
    expect(p.action).toBe('apply');
    expect(p.commands).toEqual([
      'configure terminal',
      'interface dummy-epdg', 'ip ospf passive', 'exit',
      'router ospf', 'network 10.0.71.20/32 area 0', 'exit',
      'end',
    ]);
  });

  test('re-address: the new /32 is added BEFORE the old one is withdrawn', () => {
    const ip = VM_IP.replace('10.0.71.20/32', '10.0.71.21/32');
    const rc = VM_RC.replace(' network 192.168', ' network 10.0.71.20/32 area 0\n network 192.168')
      + 'interface dummy-epdg\n ip ospf passive\nexit\n';
    const p = planServiceOspf(vm({
      runningConfig: rc, ipBrAddr: ip,
      advertise: [{ dummyName: 'dummy-epdg', cidr: '10.0.71.21/32' }], withdraw: ['10.0.71.20/32'],
    }));
    expect(p.commands).toEqual([
      'configure terminal', 'router ospf', 'network 10.0.71.21/32 area 0', 'no network 10.0.71.20/32 area 0', 'exit', 'end',
    ]);
  });

  test('uninstall withdraws only an address no interface carries any more', () => {
    const rc = VM_RC.replace(' network 192.168', ' network 10.0.71.20/32 area 0\n network 192.168');
    const gone = VM_IP.replace(/^dummy-epdg.*\n/m, '');
    expect(planServiceOspf(vm({ runningConfig: rc, ipBrAddr: gone, advertise: [], withdraw: ['10.0.71.20/32'] })).commands)
      .toEqual(['configure terminal', 'router ospf', 'no network 10.0.71.20/32 area 0', 'exit', 'end']);
    // Still carried (e.g. another module now holds it): left alone.
    expect(planServiceOspf(vm({ runningConfig: rc, advertise: [], withdraw: ['10.0.71.20/32'] })).action).toBe('unchanged');
  });

  test('never withdraws the transit or management network, even if asked', () => {
    const p = planServiceOspf(vm({ advertise: [], withdraw: ['192.168.253.0/24', '172.16.0.0/24'] }));
    expect(p.action).toBe('unchanged');
  });

  test('idempotent: a second run against the result sends nothing', () => {
    const rc = VM_RC.replace(' network 192.168', ' network 10.0.71.20/32 area 0\n network 192.168')
      + 'interface dummy-epdg\n ip ospf passive\nexit\n';
    expect(planServiceOspf(vm({ runningConfig: rc })).action).toBe('unchanged');
  });
});

describe('guards: skip', () => {
  test.each([
    ['ospfd not running', { ospfdRunning: false }],
    ['no router ospf (L2, or EIGRP)', { runningConfig: 'router eigrp 1\n network 192.168.253.0/30\nexit\n' }],
    ['migration not past cutover', { phase: 'NEIGHBOR_UP' }],
    ['no migration state at all', { phase: null }],
  ])('%s', (_l, over) => {
    const p = planServiceOspf(vm(over));
    expect(p.action).toBe('skip');
    expect(p.commands).toEqual([]);
  });
});

describe('guards: refuse, and send nothing', () => {
  test.each([
    ['two areas', { runningConfig: VM_RC.replace('network 10.0.71.2/32 area 0', 'network 10.0.71.2/32 area 1') }, /more than one area/],
    ['no area to read', { runningConfig: 'router ospf\nexit\n' }, /no network statement/],
    ['not a dummy', { advertise: [{ dummyName: 'eth0', cidr: '172.16.0.4/32' }] }, /not a service dummy/],
    ['not actually on the dummy', { advertise: [{ dummyName: 'dummy-epdg', cidr: '10.0.71.99/32' }] }, /not configured on/],
    ['overlaps a UE pool', {
      ipBrAddr: VM_IP + 'dummy-x          UNKNOWN        10.46.0.9/32\n',
      advertise: [{ dummyName: 'dummy-x', cidr: '10.46.0.9/32' }],
    }, /UE pool/],
    ['overlaps the management subnet', {
      ipBrAddr: VM_IP + 'dummy-x          UNKNOWN        172.16.0.9/32\n',
      advertise: [{ dummyName: 'dummy-x', cidr: '172.16.0.9/32' }],
    }, /on eth0/],
    ['already in another area', {
      runningConfig: VM_RC.replace(' network 192.168', ' network 10.0.71.20/32 area 0.0.0.1\n network 192.168'),
    }, /more than one area|already in area/],
  ])('%s', (_l, over, why) => {
    const p = planServiceOspf(vm(over));
    expect(p.action).toBe('refused');
    expect(p.reason).toMatch(why);
    expect(p.commands).toEqual([]);
  });
});

describe('SecGW pool dummy address', () => {
  test('the pool network address with the pool mask', () => {
    expect(secgwPoolDummyCidr('10.0.71.248/29')).toBe('10.0.71.248/29');
    expect(secgwPoolDummyCidr('10.0.50.203/29')).toBe('10.0.50.200/29');
    expect(secgwPoolDummyCidr('10.0.71.5/32')).toBeNull();
    expect(secgwPoolDummyCidr('nonsense')).toBeNull();
  });
});

describe('recordServiceMapping', () => {
  const base = (): MigrationState => JSON.parse(JSON.stringify({
    ...LIVE_STATE,
    serviceMappings: [{ service: 'amf', ip: '10.0.71.2', dummyName: 'dummy-amf' }],
    protocolConfig: { ...LIVE_STATE.protocolConfig, passiveInterfaces: ['dummy-amf'] },
    routeFilters: [{ id: 'o', name: 'o', direction: 'out', action: 'permit', seq: 10, prefixes: ['10.0.71.2/32'] }],
  })) as MigrationState;

  test('adds the mapping, the passive flag and the outbound prefix', () => {
    const n = recordServiceMapping(base(), 'epdg', 'dummy-epdg', '10.0.71.20/32')!;
    expect(n.serviceMappings).toContainEqual({ service: 'epdg', ip: '10.0.71.20', dummyName: 'dummy-epdg' });
    expect((n.protocolConfig as { passiveInterfaces: string[] }).passiveInterfaces).toContain('dummy-epdg');
    expect(n.routeFilters[0].prefixes).toEqual(['10.0.71.2/32', '10.0.71.20/32']);
  });

  test('re-addresses in place, records a pool prefix, and removes on null', () => {
    const a = recordServiceMapping(base(), 'amf', 'dummy-amf', '10.0.71.3/32')!;
    expect(a.serviceMappings).toEqual([{ service: 'amf', ip: '10.0.71.3', dummyName: 'dummy-amf' }]);
    const pool = recordServiceMapping(base(), 'secgw-pool', 'dummy-secgwpool', '10.0.71.248/29')!;
    expect(pool.serviceMappings.map(mappingCidr)).toContain('10.0.71.248/29');
    const gone = recordServiceMapping(base(), 'amf', 'dummy-amf', null)!;
    expect(gone.serviceMappings).toEqual([]);
    expect(recordServiceMapping(base(), 'x', 'dummy-none', null)).toBeNull();
  });
});

describe('apply path', () => {
  const vmHost = (after: string, calls: string[][], writes: Array<[string, string]>): ServiceOspfHost => ({
    run: (cmd: string, args: string[]): Promise<{ stdout: string }> => {
      calls.push([cmd, ...args]);
      if (cmd === 'ip') return Promise.resolve({ stdout: VM_IP });
      if (args.includes('show daemons')) return Promise.resolve({ stdout: 'zebra ospfd' });
      if (args.includes('show running-config')) {
        return Promise.resolve({ stdout: calls.some(c => c.includes('write memory')) ? after : VM_RC });
      }
      return Promise.resolve({ stdout: '' });
    },
    readFile: (p: string): string | null => (p.endsWith('frr-migration-state.json')
      ? JSON.stringify({ ...LIVE_STATE, serviceMappings: [], protocolConfig: { ...LIVE_STATE.protocolConfig, passiveInterfaces: [] }, routeFilters: [] })
      : null),
    writeFile: (p: string, c: string): void => { writes.push([p, c]); },
  });

  test('sends the plan, persists with write memory, verifies, records the mapping', async () => {
    const calls: string[][] = []; const writes: Array<[string, string]> = [];
    setServiceOspfHost(vmHost(VM_RC.replace(' network 192.168', ' network 10.0.71.20/32 area 0\n network 192.168'), calls, writes));
    try {
      const r = await syncServiceOspf({ service: 'epdg', dummyName: 'dummy-epdg', cidr: '10.0.71.20/32' });
      expect(r.action).toBe('apply');
    } finally { setServiceOspfHost(null); }
    const vt = calls.filter(c => c[0] === 'vtysh').map(c => c.filter((_, i) => i > 0 && c[i - 1] === '-c'));
    expect(vt).toContainEqual(['write memory']);
    expect(vt.flat()).not.toContain('clear ip ospf process');
    expect(calls.some(c => c.includes('systemctl'))).toBe(false);
    expect(writes).toHaveLength(1);
    expect((JSON.parse(writes[0][1]) as MigrationState).serviceMappings).toContainEqual({ service: 'epdg', ip: '10.0.71.20', dummyName: 'dummy-epdg' });
  });

  test('a router that does not show the change is a failure, and the state is not written', async () => {
    const calls: string[][] = []; const writes: Array<[string, string]> = [];
    setServiceOspfHost(vmHost(VM_RC, calls, writes));
    try {
      const r = await syncServiceOspf({ service: 'epdg', dummyName: 'dummy-epdg', cidr: '10.0.71.20/32' });
      expect(r.action).toBe('failed');
      expect(r.reason).toMatch(/missing 10\.0\.71\.20\/32/);
    } finally { setServiceOspfHost(null); }
    expect(writes).toEqual([]);
  });

  test('with no host injected (any jest run) it never reaches the real router', async () => {
    const r = await syncServiceOspf({ service: 'epdg', dummyName: 'dummy-epdg', cidr: '10.0.71.20/32' });
    expect(r.action).toBe('skip');
    expect(await syncServiceAddressOspf('epdg', '10.0.71.20')).toBeNull();
  });
});

describe('wiring: every module that owns a service address calls the one path', () => {
  const src = (f: string): string => fs.readFileSync(path.resolve(__dirname, '../../../../', f), 'utf-8');
  test.each([
    ['interfaces/rest/vowifi-controller.ts', ["syncServiceOspf({ service: 'epdg', dummyName: DUMMY_IF_NAME, cidr: `${epdgIp}/32` })", "cidr: null, write"]],
    ['interfaces/rest/pstn-controller.ts', ["syncServiceOspf({ service: 'pstn-ext', dummyName: DUMMY_IF_NAME_EXT, cidr: `${bindIp}/32`, previous })", "cidr: null, write"]],
    ['interfaces/rest/secgw-controller.ts', ["cidr: `${gatewayIp}/32`", "dummyName: SECGW_POOL_DUMMY, cidr: poolDummy", "dummyName: SECGW_POOL_DUMMY, cidr: null"]],
    ['interfaces/rest/ims-controller.ts', ["['pcscf', pcscfIp]", "syncServiceAddressOspf(service, ip)"]],
    ['interfaces/rest/mms-controller.ts', ["syncServiceAddressOspf('mmsc', mm1PublicIp)"]],
    ['application/use-cases/auto-config.ts', ["['amf-ngap', input.amfNgapIP]", "syncServiceAddressOspf(service, ip)"]],
  ])('%s', (f, needles) => {
    const s = src(f);
    for (const n of needles) expect(s).toContain(n);
    // No second OSPF writer: no module composes its own vtysh or restarts frr.
    expect(s).not.toMatch(/'vtysh'[^\n]*network/);
    expect(s).not.toMatch(/restart['", ]+frr/);
  });
});
