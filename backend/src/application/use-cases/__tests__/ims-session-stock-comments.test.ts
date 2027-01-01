import * as yaml from 'js-yaml';
import { updateSmfImsSession, updateUpfImsSession, removeUpfImsSession } from '../../../interfaces/rest/ims-controller';

// The stock Open5GS configs (the PPA packages ship these verbatim) carry `#`
// lines at column 0 INSIDE the smf:/upf: blocks. The session-list scanners
// read such a line as the end of the block, so on an untouched stock host IMS
// Configure skipped the SMF IMS pool and appended the UPF one again on every
// run: the second Configure left two identical 10.46.0.0/24 entries and the
// UPF refused to start ("Overlapping subnets in SMF configuration file").
// Found on a fresh PPA host, 2026-12-31.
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

type Doc = { upf?: { session?: Array<{ subnet: string; dnn?: string; dev?: string }> }; smf?: { session?: Array<{ subnet: string; dnn?: string }>; 'p-cscf'?: string[] } };

const imsEntries = (sessions: Array<{ dnn?: string }> | undefined): number =>
  (sessions ?? []).filter(s => s.dnn === 'ims').length;

describe('IMS session edits on the stock (commented) Open5GS configs', () => {
  it('adds the UPF ims session once, however many times Configure runs', () => {
    const once = updateUpfImsSession(STOCK_UPF);
    const twice = updateUpfImsSession(once);
    const thrice = updateUpfImsSession(twice);
    expect(twice).toBe(once);
    expect(thrice).toBe(once);
    const doc = yaml.load(thrice) as Doc;
    expect(imsEntries(doc.upf?.session)).toBe(1);
    expect(doc.upf?.session).toHaveLength(3);
    expect(doc.upf?.session?.find(s => s.dnn === 'ims')).toEqual({ subnet: '10.46.0.0/24', gateway: '10.46.0.1', dnn: 'ims', dev: 'ogstun2' });
    // Nothing else in the file is touched: every comment line survives.
    const comments = (t: string): string[] => t.split('\n').filter(l => l.trimStart().startsWith('#'));
    expect(comments(thrice)).toEqual(comments(STOCK_UPF));
  });

  it('removes the UPF ims session it added', () => {
    const back = removeUpfImsSession(updateUpfImsSession(STOCK_UPF));
    expect(imsEntries((yaml.load(back) as Doc).upf?.session)).toBe(0);
    expect(yaml.load(back)).toEqual(yaml.load(STOCK_UPF));
  });

  it('adds the SMF ims pool (once) on the stock smf.yaml', () => {
    const once = updateSmfImsSession(STOCK_SMF, '10.0.1.178');
    const twice = updateSmfImsSession(once, '10.0.1.178');
    const doc = yaml.load(twice) as Doc;
    expect(imsEntries(doc.smf?.session)).toBe(1);
    expect(doc.smf?.session).toHaveLength(3);
    expect(doc.smf?.['p-cscf']).toEqual(['10.0.1.178']);
    expect(twice).toBe(once);
  });

  it('leaves a upf.yaml with no upf.session list untouched instead of guessing', () => {
    const noSession = 'upf:\n  pfcp:\n    server:\n      - address: 127.0.0.7\nother:\n  session:\n    - subnet: 10.9.0.0/16\n';
    expect(updateUpfImsSession(noSession)).toBe(noSession);
  });
});
