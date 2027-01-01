import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import {
  orderSessionListDnnFirst, updateSmfImsSession, updateUpfImsSession, imsUeDnsIp,
} from '../../../interfaces/rest/ims-controller';

// Open5GS picks the FIRST session subnet whose dnn is empty OR equal to the
// requested one (ogs_pfcp_find_subnet_by_dnn, lib/pfcp/context.c, same in stock
// 2.8 and EasyCore). The stock configs list the dnn-less default pools first,
// and IMS Configure used to append its `dnn: ims` pool AFTER them, so the IMS
// APN was served from the internet pool: every IMS PDU/PDN session got a
// 10.45.x address instead of 10.46.x, on both stacks. Found end-to-end on a
// fresh PPA host, 2027-01-01. The first DNN-specific-vs-default match is what
// SMF does, so this helper models exactly that rule to check the outcome.

const STOCK_UPF = `logger:
  file:
    path: /var/log/open5gs/upf.log
#  level: info   # fatal|error|warn|info(default)|debug|trace

global:
  max:
    ue: 1024  # The number of UE can be increased depending on memory size.
#    peer: 64

upf:
  pfcp:
    server:
      - address: 127.0.0.7
    client:
#      smf:     #  UPF PFCP Client try to associate SMF PFCP Server
#        - address: 127.0.0.4
  gtpu:
    server:
      - address: 127.0.0.7
  session:
    - subnet: 10.45.0.0/16
      gateway: 10.45.0.1
    - subnet: 2001:db8:cafe::/48
      gateway: 2001:db8:cafe::1
  metrics:
    server:
      - address: 127.0.0.7
        port: 9090

################################################################################
# PFCP Server
################################################################################
# o Override PFCP address to be advertised to SMF in PFCP association
#  pfcp:
#    server:
#      - dev: eth0
#        advertise: open5gs-upf.svc.local
#
################################################################################
# GTP-U Server
################################################################################
#  o Override SGW-U GTP-U address to be advertised inside S1AP messages 
#  gtpu:
#    server:
#      - dev: ens3
#        advertise: upf1.5gc.mnc001.mcc001.3gppnetwork.org
#
#  o User Plane IP Resource information
#  gtpu:
#    server:
#      - address:
#        - 127.0.0.7
#        - ::1
#        teid_range_indication: 4
#        teid_range: 10
#        network_instance: internet
#        source_interface: 0
#      - address: 127.0.10.4
#        teid_range_indication: 4
#        teid_range: 5
#        network_instance: ims
#        source_interface: 1
#
################################################################################
# 3GPP Specification
################################################################################
#
#  o Specific DNN/APN(e.g 'ims') uses 10.46.0.1/16, 2001:db8:babe::1/48
#  $ sudo ip addr add 10.45.0.1/16 dev ogstun
#  $ sudo ip addr add 2001:db8:cafe::1/48 dev ogstun2
#  $ sudo ip addr add 10.46.0.1/16 dev ogstun3
#  $ sudo ip addr add 2001:db8:babe::1/48 dev ogstun3
#
#  session:
#    - subnet: 10.45.0.0/16
#      gateway: 10.45.0.1
#      dnn: internet
#    - subnet: 2001:db8:cafe::/48
#      dnn: internet
#      dev: ogstun2
#    - subnet: 10.46.0.0/16
#      gateway: 10.46.0.1
#      dnn: ims
#      dev: ogstun3
#    - subnet: 2001:db8:babe::/48
#      dnn: ims
#      dev: ogstun3
`;

const STOCK_SMF = `logger:
  file:
    path: /var/log/open5gs/smf.log
#  level: info   # fatal|error|warn|info(default)|debug|trace

global:
  max:
    ue: 1024  # The number of UE can be increased depending on memory size.
#    peer: 64

smf:
  sbi:
    server:
      - address: 127.0.0.4
        port: 7777
    client:
#      nrf:
#        - uri: http://127.0.0.10:7777
      scp:
        - uri: http://127.0.0.200:7777
  pfcp:
    server:
      - address: 127.0.0.4
    client:
      upf:
        - address: 127.0.0.7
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
    - subnet: 10.45.0.0/16
      gateway: 10.45.0.1
    - subnet: 2001:db8:cafe::/48
      gateway: 2001:db8:cafe::1
  dns:
    - 8.8.8.8
    - 8.8.4.4
    - 2001:4860:4860::8888
    - 2001:4860:4860::8844
  mtu: 1400
#  p-cscf:
#    - 127.0.0.1
#    - ::1
#  ctf:
#    enabled: auto   # auto(default)|yes|no
  freeDiameter: /etc/freeDiameter/smf.conf

################################################################################
# SMF Info
################################################################################
#  <SMF Selection - 5G Core only>
`;


type Sess = { subnet: string; gateway?: string; dnn?: string; dev?: string; dns?: string[] };

/** The pool Open5GS would pick for an IPv4 session on `dnn` (first match wins). */
function poolFor(sessions: Sess[] | undefined, dnn: string): string | undefined {
  return (sessions ?? []).find(s => !s.subnet.includes(':') && (!s.dnn || s.dnn === dnn))?.subnet;
}

describe('IMS session pool ordering (dnn-specific before default)', () => {
  it('SMF: the ims APN gets the ims pool after Configure on a stock smf.yaml', () => {
    const doc = yaml.load(updateSmfImsSession(STOCK_SMF, '192.0.2.10')) as { smf: { session: Sess[] } };
    expect(poolFor(doc.smf.session, 'ims')).toBe('10.46.0.0/24');
    expect(poolFor(doc.smf.session, 'internet')).toBe('10.45.0.0/16');
    expect(doc.smf.session).toHaveLength(3);
  });

  it('UPF: the ims pool is ahead of the default pool after Configure on a stock upf.yaml', () => {
    const doc = yaml.load(updateUpfImsSession(STOCK_UPF)) as { upf: { session: Sess[] } };
    expect(poolFor(doc.upf.session, 'ims')).toBe('10.46.0.0/24');
    expect(doc.upf.session[0]).toEqual({ subnet: '10.46.0.0/24', gateway: '10.46.0.1', dnn: 'ims', dev: 'ogstun2' });
  });

  it('corrects a host already configured the old way (ims appended last) on the next Configure', () => {
    const oldSmf = STOCK_SMF.replace(
      '    - subnet: 2001:db8:cafe::/48\n      gateway: 2001:db8:cafe::1\n',
      '    - subnet: 2001:db8:cafe::/48\n      gateway: 2001:db8:cafe::1\n' +
      '    - subnet: 10.46.0.0/24\n      gateway: 10.46.0.1\n      dnn: ims\n      dns:\n        - 192.0.2.10\n',
    );
    expect(poolFor((yaml.load(oldSmf) as { smf: { session: Sess[] } }).smf.session, 'ims')).toBe('10.45.0.0/16');
    const fixed = yaml.load(updateSmfImsSession(oldSmf, '192.0.2.10')) as { smf: { session: Sess[] } };
    expect(poolFor(fixed.smf.session, 'ims')).toBe('10.46.0.0/24');
    expect(fixed.smf.session.filter(s => s.dnn === 'ims')).toHaveLength(1);

    const oldUpf = STOCK_UPF.replace(
      '    - subnet: 2001:db8:cafe::/48\n      gateway: 2001:db8:cafe::1\n',
      '    - subnet: 2001:db8:cafe::/48\n      gateway: 2001:db8:cafe::1\n' +
      '    - subnet: 10.46.0.0/24\n      gateway: 10.46.0.1\n      dnn: ims\n      dev: ogstun2\n',
    );
    const fixedUpf = yaml.load(updateUpfImsSession(oldUpf)) as { upf: { session: Sess[] } };
    expect(poolFor(fixedUpf.upf.session, 'ims')).toBe('10.46.0.0/24');
    expect(fixedUpf.upf.session).toHaveLength(3);
  });

  it('is idempotent and leaves every comment line in place', () => {
    const once = updateUpfImsSession(STOCK_UPF);
    expect(updateUpfImsSession(once)).toBe(once);
    const comments = (t: string): string[] => t.split('\n').filter(l => l.trimStart().startsWith('#'));
    expect(comments(once)).toEqual(comments(STOCK_UPF));
    const smf = updateSmfImsSession(STOCK_SMF, '192.0.2.10');
    expect(updateSmfImsSession(smf, '192.0.2.10')).toBe(smf);
  });

  it('does not touch an already-ordered list (byte-identical)', () => {
    const lines = ['upf:', '  session:', '    - subnet: 10.46.0.0/24', '      dnn: ims', '    - subnet: 10.45.0.0/16', '  metrics: {}'];
    expect(orderSessionListDnnFirst(lines, { start: 2, end: 5, indent: 2 })).toBe(lines);
  });

  it('keeps items whole, including an inline `- dnn:` first key and comments inside an item', () => {
    const lines = [
      'smf:', '  session:', '    # default pool',
      '    - subnet: 10.45.0.0/16', '      # note', '      gateway: 10.45.0.1',
      '    - dnn: ims', '      subnet: 10.46.0.0/24',
      '', '  mtu: 1400',
    ];
    const out = orderSessionListDnnFirst(lines, { start: 2, end: 9, indent: 2 });
    expect(out).toEqual([
      'smf:', '  session:', '    # default pool',
      '    - dnn: ims', '      subnet: 10.46.0.0/24',
      '    - subnet: 10.45.0.0/16', '      # note', '      gateway: 10.45.0.1',
      '', '  mtu: 1400',
    ]);
  });
});

describe('DNS handed to UEs (imsUeDnsIp + withPrimaryDns)', () => {
  type Doc = { smf: { session: Array<{ dnn?: string; dns?: unknown }>; dns?: string[] } };
  const doc = (smf: string): Doc => yaml.load(smf) as Doc;
  it('puts the BIND address first in the GLOBAL smf.dns, keeping the first public server second', () => {
    const d = doc(updateSmfImsSession(STOCK_SMF, '192.0.2.10', '192.0.2.53'));
    expect(d.smf.dns?.[0]).toBe('192.0.2.53');
    expect(d.smf.dns?.filter(a => !a.includes(':'))).toEqual(['192.0.2.53', '8.8.8.8']);
    expect(d.smf.dns?.some(a => a.includes(':'))).toBe(true);
  });
  it('never writes a per-session dns: key, which Open5GS ignores ("unknown key `dns`")', () => {
    const d = doc(updateSmfImsSession(STOCK_SMF, '192.0.2.10', '192.0.2.53'));
    expect(d.smf.session.every(x => x.dns === undefined)).toBe(true);
    const legacy = STOCK_SMF.replace(/(\n(\s*)- subnet: 10\.45\.0\.0\/16)/, '\n$2- subnet: 10.46.0.0/24\n$2  gateway: 10.46.0.1\n$2  dnn: ims\n$2  dns:\n$2    - 192.0.2.10$1');
    expect(doc(legacy).smf.session.some(x => x.dns !== undefined)).toBe(true);
    expect(doc(updateSmfImsSession(legacy, '192.0.2.10', '192.0.2.53')).smf.session.every(x => x.dns === undefined)).toBe(true);
  });
  it('falls back to the P-CSCF address when BIND is loopback-only (the fresh host)', () => {
    expect(doc(updateSmfImsSession(STOCK_SMF, '192.0.2.10', '127.0.0.1')).smf.dns?.[0]).toBe('192.0.2.10');
    expect(imsUeDnsIp('192.0.2.10')).toBe('192.0.2.10');
  });
  it('is idempotent and re-points when the DNS address changes', () => {
    const once = updateSmfImsSession(STOCK_SMF, '192.0.2.10', '127.0.0.1');
    expect(updateSmfImsSession(once, '192.0.2.10', '127.0.0.1')).toBe(once);
    const moved = doc(updateSmfImsSession(once, '192.0.2.10', '192.0.2.53')).smf.dns!;
    expect(moved.filter(a => !a.includes(':'))).toEqual(['192.0.2.53', '192.0.2.10']);
  });
  it('configureIms makes BIND listen on whatever address it hands out', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../../../interfaces/rest/ims-controller.ts'), 'utf-8');
    expect(src).toContain('writeListenOn([...new Set([...readListenOn(), dnsIp, imsUeDnsIp(pcscfIp, dnsIp)])]);');
  });
});
