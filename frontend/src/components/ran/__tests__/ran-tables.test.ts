import { describe, it, expect } from 'vitest';
import { buildIPTable, buildConnectionPairs } from '../ran-tables';
import type { IPRow } from '../ran-tables';

// buildIPTable reads configs.<nf>.<nf> (the parsed YAML wrapped once under the
// file name, SEPP being configs.sepp1.sepp) plus optional configs._ims/_sms/...
// status blobs. Cast once here; the function itself types its input as any.
type Configs = Parameters<typeof buildIPTable>[0];
const cfg = (c: Record<string, unknown>): Configs => c as never;

const sbi = (address: string, nrfUri?: string) => ({
  sbi: { server: [{ address, port: 7777 }], client: nrfUri ? { nrf: [{ uri: nrfUri }] } : undefined },
});

// A 5G core: NRF + AMF + SMF + UPF, each on its own dedicated loopback.
const core5g = () => ({
  nrf: { nrf: { sbi: { server: [{ address: '127.0.0.10', port: 7777 }] } } },
  amf: {
    amf: {
      ...sbi('127.0.0.5', 'http://127.0.0.10:7777'),
      ngap: { server: [{ address: '10.0.2.5' }] },
      metrics: { server: [{ address: '127.0.0.5', port: 9090 }] },
    },
  },
  smf: {
    smf: {
      ...sbi('127.0.0.4', 'http://127.0.0.10:7777'),
      pfcp: { server: [{ address: '127.0.0.4' }], client: { upf: [{ address: '127.0.0.7', dnn: 'internet' }] } },
      gtpc: { server: [{ address: '127.0.0.4' }] },
      gtpu: { server: [{ address: '127.0.0.4' }] },
    },
  },
  upf: {
    upf: {
      pfcp: { server: [{ address: '127.0.0.7' }] },
      gtpu: { server: [{ address: '172.16.0.20' }] },
    },
  },
});

const find = (rows: IPRow[], service: string, iface: string) =>
  rows.find(r => r.service === service && r.interface === iface);

describe('buildIPTable: empty and partial input', () => {
  it('returns an empty table for {} without throwing', () => {
    expect(buildIPTable(cfg({}))).toEqual([]);
  });

  it('tolerates null/undefined configs (page renders before configs load)', () => {
    expect(buildIPTable(cfg(null as never))).toEqual([]);
    expect(buildIPTable(undefined)).toEqual([]);
  });

  it('skips an NF that is absent and still reports the others', () => {
    const c = core5g() as Record<string, unknown>;
    delete c.smf;
    const rows = buildIPTable(cfg(c));
    expect(rows.some(r => r.service.startsWith('SMF'))).toBe(false);
    expect(rows.some(r => r.service === 'AMF')).toBe(true);
  });

  it('ignores an NF wrapper whose inner key is missing', () => {
    // e.g. file parsed to {} for amf: must not fall over on amf.amf
    expect(buildIPTable(cfg({ amf: {}, upf: { upf: undefined } }))).toEqual([]);
  });
});

describe('buildIPTable: 5G rows', () => {
  const rows = buildIPTable(cfg(core5g()));

  it('emits the AMF NGAP server on the routable address, not loopback', () => {
    const r = find(rows, 'AMF', 'N2 NGAP')!;
    expect(r).toMatchObject({
      ip: '10.0.2.5', protocol: 'SCTP', port: '38412', direction: 'server',
      connects_to: 'gNodeB', group: '5G', loopback: false,
    });
  });

  it('emits AMF SBI server and NRF client rows, the client taking the URI hostname', () => {
    expect(find(rows, 'AMF', 'SBI server (N11/N8/N12/N15)')).toMatchObject({
      ip: '127.0.0.5', protocol: 'HTTP/2', port: '7777', direction: 'server', loopback: true, group: '5G',
    });
    expect(find(rows, 'AMF', 'SBI client → NRF')).toMatchObject({
      ip: '127.0.0.10', direction: 'client', connects_to: 'NRF', loopback: true,
    });
  });

  it('emits the Prometheus metrics row on 9090', () => {
    expect(find(rows, 'AMF', 'Metrics (Prometheus)')).toMatchObject({
      ip: '127.0.0.5', protocol: 'HTTP', port: '9090', direction: 'server', connects_to: 'Prometheus',
    });
  });

  it('classifies SMF as both a 5G service and a 4G PGW-C/PGW-U', () => {
    expect(find(rows, 'SMF', 'N4 PFCP server')).toMatchObject({ ip: '127.0.0.4', port: '8805', group: '5G' });
    expect(find(rows, 'SMF/PGW-C', 'S5/S8 GTPv2-C')).toMatchObject({ port: '2123', group: '4G', direction: 'server' });
    expect(find(rows, 'SMF/PGW-U', 'S5/S8 GTP-U')).toMatchObject({ port: '2152', group: '4G' });
  });

  it('labels an SMF PFCP client to a loopback UPF with its DNN', () => {
    expect(find(rows, 'SMF', 'N4 PFCP client')).toMatchObject({
      ip: '127.0.0.7', direction: 'client', connects_to: 'local UPF (DNN: internet)',
    });
  });

  it('labels a remote UPF (non-loopback) as remote and keeps the tac fallback', () => {
    const c = core5g();
    c.smf.smf.pfcp.client.upf = [{ address: '172.16.0.30', tac: [1, 2] } as never];
    const r = find(buildIPTable(cfg(c)), 'SMF', 'N4 PFCP client')!;
    expect(r.connects_to).toBe('remote UPF (TAC: 1,2)');
    expect(r.loopback).toBe(false);
  });

  it('puts the UPF GTP-U server in the Shared group, but UPF PFCP in 5G', () => {
    expect(find(rows, 'UPF', 'N3/N9/S5 GTP-U server')).toMatchObject({ ip: '172.16.0.20', port: '2152', group: 'Shared', loopback: false });
    expect(find(rows, 'UPF', 'N4 PFCP server')).toMatchObject({ group: '5G', loopback: true });
  });

  it('emits no UPF PFCP client row unless pfcp.client.smf is configured', () => {
    expect(find(rows, 'UPF', 'N4 PFCP client')).toBeUndefined();
  });

  it('skips a SMF PFCP server entry that has no address', () => {
    const c = core5g();
    c.smf.smf.pfcp.server = [{} as never];
    expect(find(buildIPTable(cfg(c)), 'SMF', 'N4 PFCP server')).toBeUndefined();
  });

  it('ignores an SBI client entry with a malformed URI rather than throwing', () => {
    const c = core5g();
    c.amf.amf.sbi.client = { nrf: [{ uri: 'not a url' }] } as never;
    expect(find(buildIPTable(cfg(c)), 'AMF', 'SBI client → NRF')).toBeUndefined();
  });

  it('falls back to address then drops entries with neither when uri is absent', () => {
    const c = core5g();
    c.amf.amf.sbi.client = { nrf: [{ address: '127.0.0.10' }, {}] } as never;
    const clients = buildIPTable(cfg(c)).filter(r => r.service === 'AMF' && r.interface === 'SBI client → NRF');
    expect(clients.map(r => r.ip)).toEqual(['127.0.0.10']);
  });
});

describe('buildIPTable: 4G rows', () => {
  const c4g = {
    mme: {
      mme: {
        s1ap: { server: [{ address: '10.0.2.10' }] },
        gtpc: { server: [{ address: '127.0.0.2' }] },
        s6a: { server: [{ address: '127.0.0.8' }] },
      },
    },
    hss: { hss: { freeDiameter: '/etc/freeDiameter/hss.conf' } },
    pcrf: { pcrf: { freeDiameter: '/etc/freeDiameter/pcrf.conf' } },
    sgwc: {
      sgwc: {
        gtpc: { server: [{ address: '127.0.0.3' }] },
        pfcp: { server: [{ address: '127.0.0.3' }], client: { sgwu: [{ address: '127.0.0.6' }, { address: '172.16.0.40', apn: 'ims' }] } },
      },
    },
    sgwu: {
      sgwu: {
        pfcp: { server: [{ address: '127.0.0.6' }] },
        gtpu: { server: [{ address: '10.0.2.6' }] },
      },
    },
  };
  const rows = buildIPTable(cfg(c4g));

  it('maps S1AP, S11 and S6a for the MME', () => {
    expect(find(rows, 'MME', 'S1-MME (S1AP)')).toMatchObject({ ip: '10.0.2.10', protocol: 'SCTP', port: '36412', group: '4G', loopback: false });
    expect(find(rows, 'MME', 'S11 GTPv2-C')).toMatchObject({ ip: '127.0.0.2', port: '2123', direction: 'server' });
    expect(find(rows, 'MME', 'S6a Diameter')).toMatchObject({ ip: '127.0.0.8', direction: 'client', connects_to: 'HSS' });
  });

  it('reports SGs-AP as "not configured" on a default loopback when mme.sgsap is absent', () => {
    expect(find(rows, 'MME', 'SGs-AP (not configured)')).toMatchObject({ ip: '127.0.0.2', port: '29118', loopback: true });
  });

  it('reports SGs-AP as configured when mme.sgsap.server is set', () => {
    const c = JSON.parse(JSON.stringify(c4g));
    c.mme.mme.sgsap = { server: [{ address: '10.0.2.11' }] };
    const r = find(buildIPTable(cfg(c)), 'MME', 'SGs-AP (SMS/CSFB)')!;
    expect(r).toMatchObject({ ip: '10.0.2.11', loopback: false });
  });

  it('pins HSS/PCRF to their fixed freeDiameter loopbacks', () => {
    expect(find(rows, 'HSS', 'S6a Diameter')).toMatchObject({ ip: '127.0.0.8', port: '3868', loopback: true });
    expect(find(rows, 'PCRF', 'Gx/Rx Diameter')).toMatchObject({ ip: '127.0.0.9', loopback: true });
  });

  it('tags SGW-U PFCP clients: local vs remote with APN', () => {
    const clients = rows.filter(r => r.interface === 'Gxc PFCP client' && r.service === 'SGW-C');
    expect(clients.map(r => r.connects_to)).toEqual(['local SGW-U', 'remote SGW-U (APN: ims)']);
  });

  it('describes a remote PFCP server as WAN-routable only when not loopback', () => {
    const c = JSON.parse(JSON.stringify(c4g));
    c.sgwc.sgwc.pfcp.server = [{ address: '10.0.2.3' }];
    const r = find(buildIPTable(cfg(c)), 'SGW-C', 'Gxc PFCP server')!;
    expect(r.description).toMatch(/routable/);
    expect(find(rows, 'SGW-C', 'Gxc PFCP server')!.description).toMatch(/Local SGW-U/);
  });

  it('emits the SGW-U S1-U GTP-U server as 4G', () => {
    expect(find(rows, 'SGW-U', 'S1-U GTP-U server')).toMatchObject({ ip: '10.0.2.6', port: '2152', group: '4G', loopback: false });
  });

  it('falls back to the MME s1ap dev name when no address is given', () => {
    const c = JSON.parse(JSON.stringify(c4g));
    c.mme.mme.s1ap = { server: [{ dev: 'ens20' }] };
    expect(find(buildIPTable(cfg(c)), 'MME', 'S1-MME (S1AP)')!.ip).toBe('ens20');
  });
});

describe('buildIPTable: group classification', () => {
  it('can produce 4G, 5G, Shared and IMS rows from one config', () => {
    const rows = buildIPTable(cfg({
      ...core5g(),
      mme: { mme: {} },
      _ims: { pcscfIp: '127.0.1.2', icscfIp: '127.0.1.3', scscfIp: '127.0.1.4' },
    }));
    expect(new Set(rows.map(r => r.group))).toEqual(new Set(['4G', '5G', 'Shared', 'IMS']));
  });

  it('flags 127.x and localhost as loopback but not 10.0.2.x / 172.16.x', () => {
    const rows = buildIPTable(cfg({
      nrf: { nrf: { sbi: { server: [{ address: '127.0.1.2' }, { address: 'localhost' }, { address: '10.0.2.9' }, { address: '172.16.5.9' }] } } },
    }));
    expect(rows.map(r => [r.ip, r.loopback])).toEqual([
      ['127.0.1.2', true], ['localhost', true], ['10.0.2.9', false], ['172.16.5.9', false],
    ]);
  });
});

describe('buildIPTable: optional module status blobs', () => {
  it('builds IMS rows from _ims, defaulting SIP ports to 5060', () => {
    const rows = buildIPTable(cfg({
      _ims: { pcscfIp: '127.0.1.2', icscfIp: '127.0.1.3', scscfIp: '127.0.1.4', scscfPort: 6060, rtpEngineIp: '127.0.1.9', dnsIp: '10.0.2.53' },
    }));
    expect(find(rows, 'P-CSCF', 'SIP (UE→P-CSCF)')).toMatchObject({ port: '5060', group: 'IMS', loopback: true });
    expect(find(rows, 'P-CSCF', 'Rx Diameter (→PCRF)')).toMatchObject({ port: '3871', direction: 'client' });
    expect(find(rows, 'S-CSCF', 'SIP server')!.port).toBe('6060');
    expect(find(rows, 'S-CSCF', 'Cx Diameter (→HSS)')!.port).toBe('3870');
    expect(find(rows, 'PyHSS', 'Cx Diameter server')).toMatchObject({ ip: '127.0.0.1', port: '3868' });
    expect(find(rows, 'RTPengine', 'NGCP (Kamailio→RTPengine)')).toMatchObject({ port: '2223' });
    expect(find(rows, 'BIND9 (IMS DNS)', 'DNS')).toMatchObject({ ip: '10.0.2.53', port: '53', loopback: false });
  });

  it('emits no IMS rows without pcscfIp', () => {
    expect(buildIPTable(cfg({ _ims: { icscfIp: '127.0.1.3' } }))).toEqual([]);
  });

  it('gates SMS, MMS, PSTN, 2G, 3G, VoWiFi, SecGW and OCS rows on installed/configured', () => {
    const off = buildIPTable(cfg({
      _sms: { installed: false, currentConfig: { hlrBindIp: '127.0.0.20' } },
      _mms: { installed: false, currentConfig: { mm1PublicIp: '10.0.2.60' } },
      _pstn: { installed: false, currentConfig: { asteriskIp: '127.0.1.5' } },
      _gsm: { installedOnDisk: true, configured: false, bscMgwBindIp: '127.0.0.21' },
      _hnbgw: { installedOnDisk: true, configured: false, iuhLocalIp: '10.0.2.70' },
      _vowifi: { installedOnDisk: false, configured: true, epdgIp: '10.0.2.80' },
      _secgw: { installedOnDisk: true, configured: false, gatewayIp: '10.0.2.90' },
      _ocs: { installed: false, currentConfig: { bindIp: '127.0.1.10' } },
    }));
    expect(off).toEqual([]);
  });

  it('builds SMS rows: HLR as Shared, MSC SGs-AP as 4G', () => {
    const rows = buildIPTable(cfg({ _sms: { installed: true, currentConfig: { hlrBindIp: '127.0.0.20', mscBindIp: '127.0.0.21' } } }));
    expect(find(rows, 'osmo-hlr', 'GSUP')).toMatchObject({ port: '4222', group: 'Shared' });
    expect(find(rows, 'osmo-msc', 'SGs-AP (via osmo-stp)')).toMatchObject({ port: '29118', group: '4G' });
  });

  it('builds the OCS Gy/Ro row and only adds the HTTP row when httpPort is set', () => {
    const base = { installed: true, currentConfig: { bindIp: '127.0.1.10', originHost: 'ocs.epc.mnc001.mcc001.3gppnetwork.org' } };
    const a = buildIPTable(cfg({ _ocs: base }));
    expect(a).toHaveLength(1);
    expect(a[0].description).toContain('Origin-Host ocs.epc.mnc001.mcc001.3gppnetwork.org');
    const b = buildIPTable(cfg({ _ocs: { ...base, currentConfig: { ...base.currentConfig, httpPort: 8093 } } }));
    expect(b.map(r => r.port)).toEqual(['3868', '8093']);
  });

  it('builds PSTN internal and external trunk rows, the external gated on enabled+bindIp', () => {
    const pstn = {
      installed: true,
      currentConfig: {
        asteriskIp: '127.0.1.5',
        externalTrunk: { enabled: true, bindIp: '10.0.2.55', providerHost: '172.16.9.9', providerPort: 5080 },
      },
    };
    const rows = buildIPTable(cfg({ _pstn: pstn }));
    expect(rows.map(r => r.interface)).toEqual(['SIP internal trunk', 'SIP external trunk (real DID)', 'SIP client → external trunk']);
    expect(rows[2]).toMatchObject({ ip: '172.16.9.9', port: '5080', direction: 'client' });
    pstn.currentConfig.externalTrunk.enabled = false;
    expect(buildIPTable(cfg({ _pstn: pstn }))).toHaveLength(1);
  });

  it('builds the SecGW row with a pluralised tunnel count in the description', () => {
    const mk = (n: number) => buildIPTable(cfg({ _secgw: { installedOnDisk: true, configured: true, gatewayIp: '10.0.2.90', activeTunnelCount: n } }))[0];
    expect(mk(1).description).toContain('(1 active tunnel)');
    expect(mk(3).description).toContain('(3 active tunnels)');
    expect(mk(0).description).toContain('(0 active tunnels)');
  });

  it('builds SEPP N32 rows, preferring the explicit port and parsing client URIs', () => {
    const rows = buildIPTable(cfg({
      sepp1: {
        sepp: {
          n32: {
            server: [{ address: '10.0.2.7', port: 7778, n32f: { address: '10.0.2.8' } }],
            client: { sepp: [{ uri: 'https://sepp.5gc.mnc002.mcc002.3gppnetwork.org:7777', receiver: 'peer-sepp' }, { uri: '' }] },
          },
        },
      },
    }));
    expect(find(rows, 'SEPP', 'N32-c handshake server')).toMatchObject({ ip: '10.0.2.7', port: '7778', protocol: 'HTTPS' });
    expect(find(rows, 'SEPP', 'N32-f message forwarding')).toMatchObject({ ip: '10.0.2.8', port: '7777' });
    expect(find(rows, 'SEPP', 'N32-c client')).toMatchObject({ ip: 'sepp.5gc.mnc002.mcc002.3gppnetwork.org', connects_to: 'peer-sepp', direction: 'client' });
  });
});

describe('buildIPTable: deduplication and ordering', () => {
  it('dedupes rows sharing ip+service+interface (two identical SBI servers)', () => {
    const rows = buildIPTable(cfg({
      nrf: { nrf: { sbi: { server: [{ address: '127.0.0.10' }, { address: '127.0.0.10' }] } } },
    }));
    expect(rows).toHaveLength(1);
  });

  it('keeps rows that differ only in IP', () => {
    const rows = buildIPTable(cfg({
      nrf: { nrf: { sbi: { server: [{ address: '127.0.0.10' }, { address: '10.0.2.10' }] } } },
    }));
    expect(rows).toHaveLength(2);
  });

  it('orders rows by NF block (MME..., AMF, SMF, UPF, NRF), then within-NF declaration order', () => {
    const rows = buildIPTable(cfg(core5g()));
    const order: string[] = [];
    for (const r of rows) if (order[order.length - 1] !== r.service) order.push(r.service);
    // SMF emits SMF rows, then SMF/PGW-C, SMF/PGW-U, then more SMF rows
    expect(order).toEqual(['AMF', 'SMF', 'SMF/PGW-C', 'SMF/PGW-U', 'SMF', 'UPF', 'NRF']);
  });
});

// ──────────────────────────────────────────────────────────────────────────────

const row = (o: Partial<IPRow> & Pick<IPRow, 'ip' | 'service' | 'interface' | 'direction'>): IPRow => ({
  protocol: 'UDP', port: '0', description: '', group: '5G', loopback: false, ...o,
});

describe('buildConnectionPairs', () => {
  it('with no rows still emits the three radio-side pairs, each with a "—" server', () => {
    // BEHAVIOUR PIN (arguably a bug): the radio client side is a literal
    // placeholder such as '(eNodeB IP)', never '—', so pair()'s "drop when
    // both ends are missing" guard cannot fire for S1-MME, S1-U or N2 NGAP.
    // An empty core therefore still renders three dead-end rows.
    const pairs = buildConnectionPairs([]);
    expect(pairs.map(p => [p.interface, p.clientIP, p.serverIP])).toEqual([
      ['S1-MME (S1AP)', '(eNodeB IP)', '—'],
      ['S1-U GTP-U', '(eNodeB IP)', '—'],
      ['N2 NGAP', '(gNodeB IP)', '—'],
    ]);
  });

  it('pairs the MME S6a client with the HSS S6a server', () => {
    const pairs = buildConnectionPairs([
      row({ ip: '127.0.0.2', service: 'MME', interface: 'S6a Diameter', direction: 'client', group: '4G' }),
      row({ ip: '127.0.0.8', service: 'HSS', interface: 'S6a Diameter', direction: 'server', group: '4G' }),
    ]);
    const s6a = pairs.filter(p => p.interface === 'S6a Diameter');
    expect(s6a).toHaveLength(1);
    expect(s6a[0]).toMatchObject({
      interface: 'S6a Diameter', protocol: 'SCTP', port: '3868', group: '4G',
      clientService: 'MME', clientIP: '127.0.0.2', serverService: 'HSS', serverIP: '127.0.0.8',
    });
  });

  it('keeps a pair with a "—" placeholder when only one side exists (does not drop it)', () => {
    const pairs = buildConnectionPairs([
      row({ ip: '127.0.0.8', service: 'HSS', interface: 'S6a Diameter', direction: 'server', group: '4G' }),
    ]);
    const s6a = pairs.filter(p => p.interface === 'S6a Diameter');
    expect(s6a).toHaveLength(1);
    expect(s6a[0]).toMatchObject({ clientIP: '—', serverIP: '127.0.0.8' });
  });

  it('drops a pair only when BOTH sides are missing', () => {
    // Only an unrelated service present: S6a has neither end, so no S6a pair.
    const pairs = buildConnectionPairs([row({ ip: '127.0.0.5', service: 'AMF', interface: 'N2 NGAP', direction: 'server' })]);
    expect(pairs.find(p => p.interface === 'S6a Diameter')).toBeUndefined();
  });

  it('does not pair a client row whose direction is wrong for the interface', () => {
    // The helper filters by direction: an MME S6a *server* row must not
    // satisfy the MME S6a client lookup.
    const pairs = buildConnectionPairs([
      row({ ip: '127.0.0.2', service: 'MME', interface: 'S6a Diameter', direction: 'server', group: '4G' }),
      row({ ip: '127.0.0.8', service: 'HSS', interface: 'S6a Diameter', direction: 'server', group: '4G' }),
    ]);
    expect(pairs.find(p => p.interface === 'S6a Diameter')!.clientIP).toBe('—');
  });

  it('does not pair across a different service even if the interface text matches', () => {
    const pairs = buildConnectionPairs([
      row({ ip: '127.0.0.2', service: 'SGW-C', interface: 'S6a Diameter', direction: 'client', group: '4G' }),
      row({ ip: '127.0.0.8', service: 'HSS', interface: 'S6a Diameter', direction: 'server', group: '4G' }),
    ]);
    expect(pairs.find(p => p.interface === 'S6a Diameter')).toMatchObject({ clientIP: '—', serverIP: '127.0.0.8' });
  });

  it('matches interface keywords case-insensitively', () => {
    const pairs = buildConnectionPairs([
      row({ ip: '10.0.2.10', service: 'MME', interface: 'S1-MME (S1AP)', direction: 'server', group: '4G' }),
    ]);
    const s1 = pairs.find(p => p.interface === 'S1-MME (S1AP)')!;
    expect(s1).toMatchObject({ clientService: 'eNodeB', clientIP: '(eNodeB IP)', serverIP: '10.0.2.10', port: '36412' });
  });

  it('emits one N4 pair per SMF PFCP client (two UPFs, one SMF server)', () => {
    const pairs = buildConnectionPairs([
      row({ ip: '127.0.0.4', service: 'SMF', interface: 'N4 PFCP server', direction: 'server' }),
      row({ ip: '127.0.0.7', service: 'SMF', interface: 'N4 PFCP client', direction: 'client', connects_to: 'local UPF (DNN: internet)' }),
      row({ ip: '172.16.0.30', service: 'SMF', interface: 'N4 PFCP client', direction: 'client', connects_to: 'remote UPF (DNN: ims)' }),
    ]);
    const n4 = pairs.filter(p => p.interface === 'N4 PFCP');
    expect(n4.map(p => [p.clientIP, p.serverService, p.serverIP])).toEqual([
      ['127.0.0.4', 'local UPF (DNN: internet)', '127.0.0.7'],
      ['127.0.0.4', 'remote UPF (DNN: ims)', '172.16.0.30'],
    ]);
  });

  it('emits one SGW-C to SGW-U PFCP pair per client and dedupes identical labels', () => {
    const pairs = buildConnectionPairs([
      row({ ip: '127.0.0.3', service: 'SGW-C', interface: 'Gxc PFCP server', direction: 'server', group: '4G' }),
      row({ ip: '127.0.0.6', service: 'SGW-C', interface: 'Gxc PFCP client', direction: 'client', connects_to: 'local SGW-U', group: '4G' }),
      row({ ip: '127.0.0.66', service: 'SGW-C', interface: 'Gxc PFCP client', direction: 'client', connects_to: 'local SGW-U', group: '4G' }),
    ]);
    // Same interface|client|server-label key: the second is a duplicate and is
    // collapsed even though its IP differs.
    const px = pairs.filter(p => p.interface === 'Gxc/Sxa PFCP');
    expect(px).toHaveLength(1);
    expect(px[0]).toMatchObject({ clientIP: '127.0.0.3', serverService: 'local SGW-U', serverIP: '127.0.0.6' });
  });

  it('pairs every SBI NF with the NRF and with the SCP, in list order', () => {
    const sbiRow = (service: string, ip: string) =>
      row({ ip, service, interface: 'SBI server', direction: 'server' });
    const rows = [
      sbiRow('NRF', '127.0.0.10'), sbiRow('SCP', '127.0.0.200'),
      row({ ip: '127.0.0.5', service: 'AMF', interface: 'SBI server (N11/N8/N12/N15)', direction: 'server' }),
      row({ ip: '127.0.0.4', service: 'SMF', interface: 'SBI server (N7/N10/N11)', direction: 'server' }),
    ];
    const pairs = buildConnectionPairs(rows);
    const nrf = pairs.filter(p => p.interface === 'NRF Registration (Nnrf)');
    // SCP is itself in the NRF-registration list, so it registers too.
    expect(nrf.map(p => p.clientService)).toEqual(['AMF', 'SMF', 'SCP']);
    expect(nrf.every(p => p.serverService === 'NRF' && p.serverIP === '127.0.0.10')).toBe(true);
    const scp = pairs.filter(p => p.interface === 'SCP (indirect SBI routing)');
    expect(scp.map(p => [p.clientService, p.serverIP])).toEqual([['AMF', '127.0.0.200'], ['SMF', '127.0.0.200']]);
  });

  it('emits no NRF registration pairs when the NRF has no SBI server row', () => {
    const pairs = buildConnectionPairs([
      row({ ip: '127.0.0.5', service: 'AMF', interface: 'SBI server (N11/N8/N12/N15)', direction: 'server' }),
    ]);
    expect(pairs.some(p => p.interface === 'NRF Registration (Nnrf)')).toBe(false);
  });

  it('adds a Prometheus scrape pair for each metrics SERVER row only', () => {
    const pairs = buildConnectionPairs([
      row({ ip: '127.0.0.5', service: 'AMF', interface: 'Metrics (Prometheus)', direction: 'server', group: '5G' }),
      row({ ip: '127.0.0.8', service: 'HSS', interface: 'Metrics (Prometheus)', direction: 'server', group: '4G' }),
      row({ ip: '127.0.0.9', service: 'PCRF', interface: 'Metrics (Prometheus)', direction: 'client', group: '4G' }),
    ]);
    const m = pairs.filter(p => p.interface === 'Prometheus Metrics scrape');
    expect(m.map(p => [p.serverService, p.group, p.clientIP])).toEqual([
      ['AMF', '5G', '(Prometheus IP)'], ['HSS', '4G', '(Prometheus IP)'],
    ]);
  });

  it('emits the SGs-AP pair only for a CONFIGURED MME SGs row', () => {
    const none = buildConnectionPairs([row({ ip: '10.0.2.10', service: 'MME', interface: 'S1-MME (S1AP)', direction: 'server', group: '4G' })]);
    expect(none.some(p => p.interface === 'SGs-AP')).toBe(false);
    // buildIPTable emits a PLACEHOLDER row labelled 'SGs-AP (not configured)'
    // carrying the default 127.0.0.2 whenever mme.sgsap.server is unset. A
    // keyword match on 'sgs' alone picked that up and advertised an SGs-AP
    // link that does not exist -- i.e. the page claimed 4G SMS/CSFB was wired
    // on a deployment where it is not.
    const placeholder = buildConnectionPairs([row({ ip: '127.0.0.2', service: 'MME', interface: 'SGs-AP (not configured)', direction: 'server', group: '4G' })]);
    expect(placeholder.some(p => p.interface === 'SGs-AP')).toBe(false);
    // A real, configured row still pairs.
    const real = buildConnectionPairs([row({ ip: '10.0.2.20', service: 'MME', interface: 'SGs-AP (SMS/CSFB)', direction: 'server', group: '4G' })]);
    expect(real.find(p => p.interface === 'SGs-AP')).toMatchObject({ serverIP: '10.0.2.20', clientIP: '(MSC IP)' });
  });

  it('only emits the Nnssf pair when an NSSF SBI server exists', () => {
    const amf = row({ ip: '127.0.0.5', service: 'AMF', interface: 'SBI server (N11/N8/N12/N15)', direction: 'server' });
    expect(buildConnectionPairs([amf]).some(p => p.interface.startsWith('Nnssf'))).toBe(false);
    const withNssf = buildConnectionPairs([amf, row({ ip: '127.0.0.13', service: 'NSSF', interface: 'SBI server (Nnssf)', direction: 'server' })]);
    expect(withNssf.find(p => p.interface.startsWith('Nnssf'))).toMatchObject({ clientIP: '127.0.0.5', serverIP: '127.0.0.13' });
  });

  it('builds the IMS chain only when P-CSCF SIP server exists, nesting I-CSCF then S-CSCF', () => {
    const pcscf = row({ ip: '127.0.1.2', service: 'P-CSCF', interface: 'SIP (UE→P-CSCF)', direction: 'server', group: 'IMS' });
    const icscf = row({ ip: '127.0.1.3', service: 'I-CSCF', interface: 'SIP server', direction: 'server', group: 'IMS' });
    const scscf = row({ ip: '127.0.1.4', service: 'S-CSCF', interface: 'SIP server', direction: 'server', group: 'IMS' });
    const ims = (rs: IPRow[]) => buildConnectionPairs(rs).filter(p => p.group === 'IMS').map(p => p.interface);

    expect(ims([icscf, scscf])).toEqual([]);
    expect(ims([pcscf])).toEqual(['SIP (UE→P-CSCF)', 'Rx Diameter (P-CSCF→PCRF)']);
    // S-CSCF hop is skipped without an I-CSCF even if the S-CSCF row exists.
    expect(ims([pcscf, scscf])).toEqual(['SIP (UE→P-CSCF)', 'Rx Diameter (P-CSCF→PCRF)']);
    // Cx pairs are dropped here: no PyHSS row and no Cx client rows, so both
    // ends are '—' and pair() discards them.
    expect(ims([pcscf, icscf, scscf])).toEqual([
      'SIP (UE→P-CSCF)', 'Rx Diameter (P-CSCF→PCRF)', 'SIP (P-CSCF→I-CSCF)', 'SIP (I-CSCF→S-CSCF)',
    ]);
    const cx = [
      row({ ip: '127.0.0.1', service: 'PyHSS', interface: 'Cx Diameter server', direction: 'server', group: 'IMS' }),
      row({ ip: '127.0.1.3', service: 'I-CSCF', interface: 'Cx Diameter (→HSS)', direction: 'client', group: 'IMS' }),
      row({ ip: '127.0.1.4', service: 'S-CSCF', interface: 'Cx Diameter (→HSS)', direction: 'client', group: 'IMS' }),
    ];
    expect(ims([pcscf, icscf, scscf, ...cx])).toEqual([
      'SIP (UE→P-CSCF)', 'Rx Diameter (P-CSCF→PCRF)', 'SIP (P-CSCF→I-CSCF)',
      'Cx Diameter (I-CSCF→HSS)', 'SIP (I-CSCF→S-CSCF)', 'Cx Diameter (S-CSCF→HSS)',
    ]);
  });

  it('falls back to the SGW-C S11 client address for the S5/S8 GTPv2-C client', () => {
    // One gtpc socket serves both S11 and S5/S8 in Open5GS, so when there is no
    // distinct S5 client row the S11 address IS the right answer. This fallback
    // was unreachable while ip() returned the truthy '—'.
    const pairs = buildConnectionPairs([
      row({ ip: '127.0.0.3', service: 'SGW-C', interface: 'S11 GTPv2-C', direction: 'client', group: '4G' }),
      row({ ip: '127.0.0.4', service: 'SMF/PGW-C', interface: 'S5/S8 GTPv2-C', direction: 'server', group: '4G' }),
    ]);
    expect(pairs.find(p => p.interface === 'S5/S8 GTPv2-C')).toMatchObject({ clientIP: '127.0.0.3', serverIP: '127.0.0.4' });
  });

  it('still shows a dash for the S5/S8 client when neither an S5 nor an S11 row exists', () => {
    const pairs = buildConnectionPairs([
      row({ ip: '127.0.0.4', service: 'SMF/PGW-C', interface: 'S5/S8 GTPv2-C', direction: 'server', group: '4G' }),
    ]);
    expect(pairs.find(p => p.interface === 'S5/S8 GTPv2-C')).toMatchObject({ clientIP: '—' });
  });

  it('falls back to the UPF GTP-U server for the S5-U server side', () => {
    // On a converged core the PGW-U IS the UPF, so the UPF's own GTP-U server
    // row is the correct S5/S8 endpoint when no separate SMF/PGW-U row exists.
    const pairs = buildConnectionPairs([
      row({ ip: '10.0.2.6', service: 'SGW-U', interface: 'S1-U GTP-U server', direction: 'server', group: '4G' }),
      row({ ip: '172.16.0.20', service: 'UPF', interface: 'N3/N9/S5 GTP-U server', direction: 'server', group: 'Shared' }),
    ]);
    expect(pairs.find(p => p.interface === 'S5/S8 GTP-U')).toMatchObject({ clientIP: '10.0.2.6', serverIP: '172.16.0.20' });
  });

  it('never lists the UPF as registering with the NRF', () => {
    // UPF speaks PFCP and GTP-U only -- upf.yaml has no `sbi` section at all --
    // so it cannot register with the NRF. A dead `|| pfcp server` fallback used
    // to exist specifically to give UPF a row here, so repairing that fallback
    // naively would have ADDED a link that does not exist on the wire.
    const pairs = buildConnectionPairs([
      row({ ip: '127.0.0.10', service: 'NRF', interface: 'SBI server', direction: 'server', group: '5G' }),
      row({ ip: '127.0.0.7',  service: 'UPF', interface: 'N4 PFCP server', direction: 'server', group: '5G' }),
      row({ ip: '127.0.0.4',  service: 'SMF', interface: 'SBI server', direction: 'server', group: '5G' }),
    ]);
    const nrfRegs = pairs.filter(p => p.interface === 'NRF Registration (Nnrf)');
    expect(nrfRegs.some(p => p.clientService === 'UPF')).toBe(false);
    expect(nrfRegs.some(p => p.clientService === 'SMF')).toBe(true);
  });

  it('emits N3 only when the UPF GTP-U server row exists', () => {
    expect(buildConnectionPairs([]).some(p => p.interface === 'N3 GTP-U')).toBe(false);
    const p = buildConnectionPairs([row({ ip: '172.16.0.20', service: 'UPF', interface: 'N3/N9/S5 GTP-U server', direction: 'server', group: 'Shared' })]);
    expect(p.find(x => x.interface === 'N3 GTP-U')).toMatchObject({ group: 'Shared', clientIP: '(gNodeB IP)', serverIP: '172.16.0.20', port: '2152' });
  });
});

describe('buildConnectionPairs: end-to-end from buildIPTable', () => {
  const rows = buildIPTable(cfg(core5g()));
  const pairs = buildConnectionPairs(rows);

  it('wires AMF N2 to the routable NGAP address', () => {
    expect(pairs.find(p => p.interface === 'N2 NGAP')).toMatchObject({
      clientService: 'gNodeB', serverService: 'AMF', serverIP: '10.0.2.5', port: '38412', group: '5G',
    });
  });

  it('wires N11 from the AMF SBI server to the SMF SBI server', () => {
    expect(pairs.find(p => p.interface === 'N11 SBI (AMF→SMF)')).toMatchObject({ clientIP: '127.0.0.5', serverIP: '127.0.0.4' });
  });

  it('wires SMF to the one configured UPF over N4', () => {
    expect(pairs.find(p => p.interface === 'N4 PFCP')).toMatchObject({
      clientIP: '127.0.0.4', serverService: 'local UPF (DNN: internet)', serverIP: '127.0.0.7',
    });
  });

  it('registers AMF and SMF with the NRF but not the UPF', () => {
    // UPF has no SBI server row, so ip(nf,'sbi server') yields '—' (truthy)
    // and the intended "|| pfcp server" fallback never fires; the '—' guard
    // below it then skips the UPF. Pinned as actual behaviour.
    const nrf = pairs.filter(p => p.interface === 'NRF Registration (Nnrf)').map(p => p.clientService);
    expect(nrf).toEqual(['AMF', 'SMF']);
  });

  it('yields a stable, deterministic order of interfaces', () => {
    // Includes pairs whose peer NF is absent from this config (UDM, AUSF, PCF
    // are not in the fixture): they survive with a '—' end because the other
    // end, AMF/SMF, exists.
    expect(pairs.map(p => p.interface)).toEqual([
      'S1-MME (S1AP)',
      'S5/S8 GTPv2-C',
      'S1-U GTP-U',
      'S5/S8 GTP-U',
      'N2 NGAP',
      'N11 SBI (AMF→SMF)',
      'N8 SBI (AMF→UDM)',
      'N12 SBI (AMF→AUSF)',
      'N15 SBI (AMF→PCF)',
      'N7 SBI (SMF→PCF)',
      'N10 SBI (SMF→UDM)',
      'NRF Registration (Nnrf)',
      'NRF Registration (Nnrf)',
      'N4 PFCP',
      'N3 GTP-U',
      'Prometheus Metrics scrape',
    ]);
    expect(pairs.find(p => p.interface === 'N8 SBI (AMF→UDM)')).toMatchObject({ clientIP: '127.0.0.5', serverIP: '—' });
  });
});
