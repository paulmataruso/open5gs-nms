import pino from 'pino';
import {
  upfIpv4Pools, advertisedPrefixes, poolsNeedingNat, cidrContains, ensureUePoolReturnPath,
  HOST_UPF_YAML_PATH, UE_FORWARD_SYSCTL,
} from '../ue-return-path';
import { IHostExecutor } from '../../../domain/interfaces/host-executor';

const log = pino({ level: 'silent' });

const STOCK_UPF = `
upf:
  pfcp:
    server:
      - address: 127.0.0.7
  gtpu:
    server:
      - address: 127.0.0.7
  session:
    - subnet: 10.45.0.0/16
      gateway: 10.45.0.1
    - subnet: 2001:db8:cafe::/48
      gateway: 2001:db8:cafe::1
    - subnet: 10.46.0.0/24
      gateway: 10.46.0.1
      dnn: ims
      dev: ogstun2
`;

const OSPF_RUNNING = `
frr version 10.1
!
router ospf
 ospf router-id 192.0.2.2
 network 192.0.2.0/24 area 0
 network 10.45.0.0/16 area 0
exit
!
`;

describe('upfIpv4Pools', () => {
  it('returns the v4 pools with their device, defaulting to ogstun', () => {
    expect(upfIpv4Pools(STOCK_UPF)).toEqual([
      { subnet: '10.45.0.0/16', dev: 'ogstun' },
      { subnet: '10.46.0.0/24', dev: 'ogstun2' },
    ]);
  });
  it('is empty for unparseable or session-less files', () => {
    expect(upfIpv4Pools(': : :')).toEqual([]);
    expect(upfIpv4Pools('upf: {}')).toEqual([]);
  });
});

describe('advertisedPrefixes / poolsNeedingNat', () => {
  it('reads network statements only inside a routing process', () => {
    expect(advertisedPrefixes(OSPF_RUNNING)).toEqual(['192.0.2.0/24', '10.45.0.0/16']);
    expect(advertisedPrefixes('ip route 10.45.0.0/16 Null0\n')).toEqual([]);
  });
  it('NATs only the pools no routing process advertises', () => {
    const pools = upfIpv4Pools(STOCK_UPF);
    expect(poolsNeedingNat(pools, advertisedPrefixes(OSPF_RUNNING)).map(p => p.subnet)).toEqual(['10.46.0.0/24']);
    expect(poolsNeedingNat(pools, []).map(p => p.subnet)).toEqual(['10.45.0.0/16', '10.46.0.0/24']);
  });
  it('treats a covering supernet as advertising the pool, and handles first octets >= 128', () => {
    expect(cidrContains('10.0.0.0/8', '10.46.0.0/24')).toBe(true);
    expect(cidrContains('10.46.0.0/24', '10.0.0.0/8')).toBe(false);
    expect(cidrContains('192.168.0.0/16', '192.168.7.0/24')).toBe(true);
    expect(cidrContains('192.168.0.0/16', '192.169.7.0/24')).toBe(false);
  });
});

/** A host where nothing exists yet: every -C fails until the matching -A ran. */
function fakeHost(opts: { upf?: string; frr?: string | null }): { exec: IHostExecutor; rules: Set<string>; calls: string[][]; files: Record<string, string> } {
  const rules = new Set<string>();
  const calls: string[][] = [];
  const files: Record<string, string> = {};
  const exec = {
    fileExists: (p: string) => Promise.resolve(p === HOST_UPF_YAML_PATH && opts.upf !== undefined),
    readFile: () => Promise.resolve(opts.upf ?? ''),
    writeFile: (p: string, c: string) => { files[p] = c; return Promise.resolve(); },
    executeCommand: (cmd: string, args: string[]) => Promise.resolve(run(cmd, args)),
  } as unknown as IHostExecutor;
  function run(cmd: string, args: string[]): { stdout: string; stderr: string; exitCode: number } {
      calls.push([cmd, ...args]);
      if (cmd === 'vtysh') return opts.frr == null ? { stdout: '', stderr: 'not found', exitCode: 127 } : { stdout: opts.frr, stderr: '', exitCode: 0 };
      if (cmd === 'iptables') {
        const i = args.findIndex(a => a === '-C' || a === '-A');
        const key = [...args.slice(0, i), ...args.slice(i + 1)].join(' ');
        if (args[i] === '-C') return { stdout: '', stderr: '', exitCode: rules.has(key) ? 0 : 1 };
        rules.add(key);
      }
      return { stdout: '', stderr: '', exitCode: 0 };
  }
  return { exec, rules, calls, files };
}

describe('ensureUePoolReturnPath', () => {
  it('on a fresh host (no FRR) forwards and NATs every pool, with ip_forward on', async () => {
    const h = fakeHost({ upf: STOCK_UPF, frr: null });
    const r = await ensureUePoolReturnPath(h.exec, log);
    expect(r.error).toBeUndefined();
    expect(r.natted).toEqual(['10.45.0.0/16', '10.46.0.0/24']);
    expect(h.rules).toEqual(new Set([
      'FORWARD -i ogstun -j ACCEPT', 'FORWARD -o ogstun -j ACCEPT',
      'FORWARD -i ogstun2 -j ACCEPT', 'FORWARD -o ogstun2 -j ACCEPT',
      '-t nat POSTROUTING -s 10.45.0.0/16 ! -o ogstun -j MASQUERADE',
      '-t nat POSTROUTING -s 10.46.0.0/24 ! -o ogstun2 -j MASQUERADE',
    ]));
    expect(h.files[`/proc/1/root${UE_FORWARD_SYSCTL}`]).toContain('net.ipv4.ip_forward=1');
    expect(h.calls).toContainEqual(['netfilter-persistent', 'save']);
  });

  it('is idempotent: a second run adds nothing and does not re-save', async () => {
    const h = fakeHost({ upf: STOCK_UPF, frr: null });
    await ensureUePoolReturnPath(h.exec, log);
    h.calls.length = 0;
    const r = await ensureUePoolReturnPath(h.exec, log);
    expect(r.addedRules).toEqual([]);
    expect(h.calls.some(c => c.includes('-A'))).toBe(false);
    expect(h.calls).not.toContainEqual(['netfilter-persistent', 'save']);
  });

  it('never NATs a pool FRR advertises (a routed deployment)', async () => {
    const h = fakeHost({ upf: STOCK_UPF, frr: OSPF_RUNNING });
    const r = await ensureUePoolReturnPath(h.exec, log);
    expect(r.routed).toEqual(['10.45.0.0/16']);
    expect([...h.rules].some(k => k.includes('10.45.0.0/16'))).toBe(false);
    expect(h.rules.has('-t nat POSTROUTING -s 10.46.0.0/24 ! -o ogstun2 -j MASQUERADE')).toBe(true);
  });

  it('does nothing without a upf.yaml', async () => {
    const h = fakeHost({ frr: null });
    const r = await ensureUePoolReturnPath(h.exec, log);
    expect(r).toEqual({ natted: [], routed: [], addedRules: [] });
    expect(h.calls).toEqual([]);
  });
});
