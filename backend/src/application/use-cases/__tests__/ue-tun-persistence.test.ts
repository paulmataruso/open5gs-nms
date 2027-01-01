import pino from 'pino';
import {
  upfTunAddresses, filesNaming, planTunPersistence, liveAddresses, ensureUpfTunDevices,
  tunNetdevContent, tunNetworkContent,
} from '../ue-tun-persistence';
import { IHostExecutor } from '../../../domain/interfaces/host-executor';

const UPF = `upf:
  session:
    - subnet: 10.46.0.0/24
      gateway: 10.46.0.1
      dnn: ims
      dev: ogstun2
    - subnet: 10.45.0.0/16
      gateway: 10.45.0.1
    - subnet: 2001:db8:cafe::/48
      gateway: 2001:db8:cafe::1
`;

describe('upfTunAddresses', () => {
  it('groups every session gateway/prefix by device, defaulting dev to ogstun', () => {
    expect([...upfTunAddresses(UPF)]).toEqual([
      ['ogstun2', ['10.46.0.1/24']],
      ['ogstun', ['10.45.0.1/16', '2001:db8:cafe::1/48']],
    ]);
  });
  it('derives Open5GS\'s own default (first host) for an IPv4 pool with no gateway', () => {
    expect(upfTunAddresses('upf:\n  session:\n    - subnet: 192.168.100.0/24\n').get('ogstun')).toEqual(['192.168.100.1/24']);
  });
  it('tolerates a broken or empty upf.yaml', () => {
    expect(upfTunAddresses(': : :').size).toBe(0);
    expect(upfTunAddresses('upf: {}').size).toBe(0);
  });
});

describe('planTunPersistence', () => {
  const wanted = upfTunAddresses(UPF);
  it('writes the NMS pair for a device no networkd file names (the fresh EasyCore host)', () => {
    const w = planTunPersistence(wanted, []);
    expect(w.map(x => x.path)).toEqual([
      '/etc/systemd/network/10-nms-ogstun2.netdev', '/etc/systemd/network/10-nms-ogstun2.network',
      '/etc/systemd/network/10-nms-ogstun.netdev', '/etc/systemd/network/10-nms-ogstun.network',
    ]);
    expect(w[3].content).toContain('Address=10.45.0.1/16\nAddress=2001:db8:cafe::1/48');
    expect(w[3].content).toContain('RequiredForOnline=false');
  });
  it('leaves a device alone when stock or an operator file already names it', () => {
    const stock = [{ name: '99-open5gs.netdev', content: '[NetDev]\nName=ogstun\nKind=tun\n' },
      { name: '99-open5gs.network', content: '[Match]\nName=ogstun\n[Network]\nAddress=10.45.0.1/16\n' }];
    expect(planTunPersistence(wanted, stock).map(x => x.path)).toEqual([
      '/etc/systemd/network/10-nms-ogstun2.netdev', '/etc/systemd/network/10-nms-ogstun2.network']);
    // ogstun2 must not be matched by a file naming ogstun
    expect(filesNaming('ogstun2', stock)).toEqual([]);
  });
  it('rewrites only an NMS-owned .network whose addresses drifted from upf.yaml', () => {
    const mine = [
      { name: '10-nms-ogstun.netdev', content: tunNetdevContent('ogstun') },
      { name: '10-nms-ogstun.network', content: tunNetworkContent('ogstun', ['10.45.0.1/16', '2001:db8:cafe::1/48']) },
      { name: '10-nms-ogstun2.netdev', content: tunNetdevContent('ogstun2') },
      { name: '10-nms-ogstun2.network', content: tunNetworkContent('ogstun2', ['10.99.0.1/24']) },
    ];
    expect(planTunPersistence(wanted, mine).map(x => x.path)).toEqual(['/etc/systemd/network/10-nms-ogstun2.network']);
  });
});

describe('ensureUpfTunDevices', () => {
  function host(addr: string, link: string): { exec: IHostExecutor; calls: string[] } {
    const calls: string[] = [];
    const exec = {
      executeCommand: jest.fn((cmd: string, args: string[]) => Promise.resolve((() => {
        calls.push([cmd, ...args].join(' '));
        if (cmd === 'cat') return { stdout: 'upf:\n  session:\n    - subnet: 10.45.0.0/16\n      gateway: 10.45.0.1\n', stderr: '', exitCode: 0 };
        if (cmd === 'ip' && args[1] === 'addr' && args[2] === 'show') return { stdout: addr, stderr: '', exitCode: 0 };
        if (cmd === 'ip' && args[1] === 'link') return { stdout: link, stderr: '', exitCode: 0 };
        return { stdout: '', stderr: '', exitCode: 0 };
      })())),
    } as unknown as IHostExecutor;
    return { exec, calls };
  }
  it('persists, reloads networkd, and addresses + raises the bare device upfd made', async () => {
    const { exec, calls } = host('', '60: ogstun: <POINTOPOINT,MULTICAST,NOARP> mtu 1500 state DOWN');
    const r = await ensureUpfTunDevices(exec, pino({ level: 'silent' }));
    expect(r.error).toBeUndefined();
    expect(r.written).toHaveLength(2);
    expect(calls).toContain('networkctl reload');
    expect(calls).toContain('ip -4 addr replace 10.45.0.1/16 dev ogstun');
    expect(calls).toContain('ip link set ogstun up');
    expect(calls.some(c => c.includes('link delete'))).toBe(false);
  });
  it('touches nothing live on a device that is already right', async () => {
    const { exec, calls } = host('60: ogstun    inet 10.45.0.1/16 scope global ogstun', '60: ogstun: <POINTOPOINT,MULTICAST,NOARP,UP,LOWER_UP> mtu 1400');
    const r = await ensureUpfTunDevices(exec, pino({ level: 'silent' }));
    expect(r.fixedLive).toEqual([]);
    expect(calls.some(c => c.startsWith('ip -4 addr replace') || c.startsWith('ip link set'))).toBe(false);
  });
  it('parses live addresses with their prefixes', () => {
    expect(liveAddresses('1: a inet 10.45.0.1/16 x\n1: a inet6 2001:db8:cafe::1/48 y')).toEqual(['10.45.0.1/16', '2001:db8:cafe::1/48']);
  });
});
