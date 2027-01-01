import * as yaml from 'js-yaml';
import { updateSmfImsSession, removeSmfImsSession } from '../../../interfaces/rest/ims-controller';

// Reproduces a user-reported smf.yaml corruption (2026-10-11). Their config
// routes a DNN to a specific UPF — a normal Open5GS feature — which puts a
// `dnn: ims` line inside pfcp.client.upf[] as well as inside smf.session[].
// updateSmfImsSession() searched for the FIRST /^\s+dnn:\s*ims\s*$/ anywhere in
// the file, matched the UPF one, and from there walked out to the whole
// document and filtered it down to just subnet/gateway/dnn lines — destroying
// everything else, including the entire sbi block. The GUI then reported
// "SMF has no NRF or SCP client configured under sbi.client", which is a
// symptom, not the cause.
const USER_CONFIG = `logger:
  file:
    path: /var/log/open5gs/smf.log
  level: info
global:
  max:
    ue: 1024
parameter:
  no_ipv4v6_local_addr_in_packet_filter: true
smf:
  sbi:
    server:
      - address: 127.0.0.4
        port: 7777
        advertise: smf.5gc.mnc001.mcc001.3gppnetwork.org:7777
    client:
      scp:
        - uri: http://scp.5gc.mnc001.mcc001.3gppnetwork.org:7777
  pfcp:
    server:
      - address: 10.233.188.3
      - address: 127.0.0.4
    client:
      upf:
        - address: 10.233.188.4
          dnn: ims
          tac: 1
        - address: 10.233.187.1
          tac: 2
  gtpc:
    server:
      - address: 127.0.0.4
  gtpu:
    server:
      - address: 127.0.0.4
  metrics:
    server:
      - address: 127.0.0.4
        port: 9090
  session:
    - subnet: 10.46.0.0/16
      gateway: 10.46.0.1
      dnn: ims
      dns:
        - 10.46.0.1
    - subnet: 10.45.0.0/16
      gateway: 10.45.0.1
      dnn: internet
  dns:
    - 10.45.0.1
    - 2001:4860:4860::8888
    - 2001:4860:4860::8844
  p-cscf:
    - 10.46.0.1
  mtu: 1360
  freeDiameter: /etc/freeDiameter/smf.conf
`;

describe('updateSmfImsSession with a per-UPF dnn route', () => {
  const out = (): string => updateSmfImsSession(USER_CONFIG, '10.46.0.1');

  it('produces valid YAML', () => {
    expect(() => yaml.load(out())).not.toThrow();
  });

  it('keeps the sbi block, which is what the GUI complained about losing', () => {
    const d = yaml.load(out()) as any;
    expect(d.smf.sbi?.client?.scp?.[0]?.uri)
      .toBe('http://scp.5gc.mnc001.mcc001.3gppnetwork.org:7777');
    expect(d.smf.sbi?.server?.[0]?.advertise)
      .toBe('smf.5gc.mnc001.mcc001.3gppnetwork.org:7777');
  });

  it('keeps the per-UPF dnn route it must not have touched', () => {
    const d = yaml.load(out()) as any;
    const upf = d.smf.pfcp?.client?.upf;
    expect(upf).toHaveLength(2);
    expect(upf[0]).toMatchObject({ address: '10.233.188.4', dnn: 'ims', tac: 1 });
    expect(upf[1]).toMatchObject({ address: '10.233.187.1', tac: 2 });
  });

  it('keeps every other top-level and smf-level key', () => {
    const d = yaml.load(out()) as any;
    expect(d.logger?.level).toBe('info');
    expect(d.global?.max?.ue).toBe(1024);
    expect(d.parameter?.no_ipv4v6_local_addr_in_packet_filter).toBe(true);
    expect(d.smf.pfcp?.server).toHaveLength(2);
    expect(d.smf.gtpc?.server?.[0]?.address).toBe('127.0.0.4');
    expect(d.smf.gtpu?.server?.[0]?.address).toBe('127.0.0.4');
    expect(d.smf.metrics?.server?.[0]?.port).toBe(9090);
    expect(d.smf.mtu).toBe(1360);
    expect(d.smf.freeDiameter).toBe('/etc/freeDiameter/smf.conf');
    // The P-CSCF address goes first (BIND is loopback-only here), the operator's own server second.
    expect((d as { smf: { dns: unknown } }).smf.dns).toEqual(['10.46.0.1', '10.45.0.1', '2001:4860:4860::8888', '2001:4860:4860::8844']);
  });

  it('still does its actual job: UEs get a DNS that answers, and p-cscf is set', () => {
    const d = yaml.load(out()) as any;
    const ims = d.smf.session.find((s: any) => s.dnn === 'ims');
    expect(ims).toBeDefined();
    expect(ims.subnet).toBe('10.46.0.0/16');   // the operator's own value, preserved
    expect(ims.gateway).toBe('10.46.0.1');
    expect((ims as Record<string, unknown>).dns).toBeUndefined();   // ignored by Open5GS; smf.dns is asserted above
    expect(d.smf['p-cscf']).toEqual(['10.46.0.1']);
  });

  it('leaves the non-ims session entry alone', () => {
    const d = yaml.load(out()) as any;
    const inet = d.smf.session.find((s: any) => s.dnn === 'internet');
    expect(inet).toMatchObject({ subnet: '10.45.0.0/16', gateway: '10.45.0.1' });
  });

  it('is idempotent — a second Configure changes nothing', () => {
    const once = out();
    expect(updateSmfImsSession(once, '10.46.0.1')).toBe(once);
  });
  // removeSmfImsSession() carried the identical wrong-match, and ends in a bare
  // splice-delete rather than a replace — so the same cascade deleted almost the
  // whole file. IMS Remove would have emptied smf.yaml on this config.
  describe('removeSmfImsSession on the same config', () => {
    const out = (): string => removeSmfImsSession(USER_CONFIG);

    it('produces valid YAML', () => {
      expect(() => yaml.load(out())).not.toThrow();
    });

    it('does not empty the file — sbi, pfcp and the rest survive', () => {
      const d = yaml.load(out()) as any;
      expect(d.smf.sbi?.client?.scp?.[0]?.uri).toContain('scp.5gc');
      expect(d.smf.pfcp?.client?.upf).toHaveLength(2);
      expect(d.smf.gtpu?.server?.[0]?.address).toBe('127.0.0.4');
      expect(d.smf.mtu).toBe(1360);
      expect(d.logger?.level).toBe('info');
    });

    it('removes only the ims session, keeping internet and the per-UPF route', () => {
      const d = yaml.load(out()) as any;
      expect(d.smf.session.map((x: any) => x.dnn)).toEqual(['internet']);
      // The per-UPF dnn: ims is a routing rule, not a session — it must stay.
      expect(d.smf.pfcp.client.upf[0].dnn).toBe('ims');
    });
  });

  // The scoping fix stops NEW corruption but does not repair a file already
  // broken by the old code — both transforms operated on unparseable YAML and
  // wrote it straight back, so a deployment bitten once stayed broken forever
  // and looked like a fresh failure on every IMS stop/start. These pin the
  // guard that makes that state obvious and recoverable instead.
  describe('a file that is already corrupt', () => {
    // Exactly what the old code produced, reconstructed.
    const CORRUPT = `          dnn: ims
    - subnet: 10.46.0.0/16
      gateway: 10.46.0.1
      dnn: ims
    - subnet: 10.45.0.0/16
      gateway: 10.45.0.1
      dnn: internet

      dns:
  p-cscf:
    - 10.46.0.1
        - 10.46.0.1
parameter:
  no_ipv4v6_local_addr_in_packet_filter: true
`;

    it('is genuinely unparseable, i.e. the premise holds', () => {
      expect(() => yaml.load(CORRUPT)).toThrow();
    });

    it('neither transform can repair it on its own — hence the guard', () => {
      // Documents the real limitation rather than implying it self-heals.
      expect(() => yaml.load(updateSmfImsSession(CORRUPT, '10.46.0.1'))).toThrow();
      expect(() => yaml.load(removeSmfImsSession(CORRUPT))).toThrow();
    });
  });
});

describe('the INSERT path is scoped to smf.session[] too', () => {
  // The replace path was hardened after a document-wide `dnn: ims` search
  // destroyed a real smf.yaml (2026-10-11). The insert path kept a
  // document-wide `^\s*session:` search, which is the same bug class:
  // `session:` is an ordinary key under other NFs, so on a combined or
  // unusually-ordered file the ims entry could land in somebody else's block.
  it('inserts under smf:, not under an earlier NF that also has session:', () => {
    const raw = [
      'upf:',
      '  session:',
      '    - subnet: 10.44.0.0/16',
      '      gateway: 10.44.0.1',
      'smf:',
      '  session:',
      '    - subnet: 10.45.0.0/16',
      '      gateway: 10.45.0.1',
      '  mtu: 1400',
      '',
    ].join('\n');
    const out = updateSmfImsSession(raw, '10.0.0.5');
    const lines = out.split('\n');
    const imsLine = lines.findIndex(l => /dnn:\s*ims/.test(l));
    const smfLine = lines.findIndex(l => /^smf:\s*$/.test(l));
    const upfLine = lines.findIndex(l => /^upf:\s*$/.test(l));

    expect(imsLine).toBeGreaterThan(-1);
    // The ims entry must be after `smf:`...
    expect(imsLine).toBeGreaterThan(smfLine);
    // ...and the upf block must be untouched.
    expect(upfLine).toBeGreaterThan(-1);
    expect(out).toContain('    - subnet: 10.44.0.0/16');
    const upfBlock = out.slice(out.indexOf('upf:'), out.indexOf('smf:'));
    expect(upfBlock).not.toMatch(/dnn:\s*ims/);
  });

  it('still inserts correctly on an ordinary single-NF file', () => {
    const raw = 'smf:\n  session:\n    - subnet: 10.45.0.0/16\n      gateway: 10.45.0.1\n  mtu: 1400\n';
    const out = updateSmfImsSession(raw, '10.0.0.5');
    expect(out).toMatch(/dnn:\s*ims/);
    expect(out).toContain('10.46.0.0/24');
    expect((out.match(/dnn:\s*ims/g) ?? []).length).toBe(1);
  });

  it('leaves a file with no smf session block alone rather than guessing', () => {
    const raw = 'upf:\n  session:\n    - subnet: 10.44.0.0/16\n';
    const out = updateSmfImsSession(raw, '10.0.0.5');
    expect(out).not.toMatch(/dnn:\s*ims/);
  });
});
