import * as fs from 'fs';
import * as path from 'path';
import {
  mgmtIpsInRoutes, missingServiceAddresses, ospfSelfOriginatedPrefixes, protocolConfigError, normaliseProtocolConfig,
} from '../frr-controller';

// `vtysh -c "show ip route"` on a DHCP-addressed host after the OSPF neighbour
// step (FRR 8.4.4, captured on a test VM). The kernel default route names the
// management address as its source.
const SHOW_IP_ROUTE = `Codes: K - kernel route, C - connected, S - static, R - RIP,
       O - OSPF, I - IS-IS, B - BGP, E - EIGRP, N - NHRP,

K>* 0.0.0.0/0 [0/100] via 172.16.0.1, eth0, src 172.16.0.254, 00:00:15
O   10.0.70.10/32 [110/10] is directly connected, dummy-amf, weight 1, 00:01:02
C>* 10.0.70.10/32 is directly connected, dummy-amf, 00:01:03
O>* 10.0.56.30/32 [110/20] via 192.168.253.228, ens19, weight 1, 00:01:00
C>* 172.16.0.0/24 is directly connected, eth0, 00:20:00
L>* 172.16.0.254/32 is directly connected, eth0, 00:20:00
O   192.168.253.0/24 [110/1] is directly connected, ens19, weight 1, 00:01:10`;

const LSDB_CLEAN = `
    Link connected to: a Transit Network
     (Link ID) Designated Router address: 192.168.253.1
     (Link Data) Router Interface address: 192.168.253.250
    Link connected to: Stub Network
     (Link ID) Net: 10.0.70.17
     (Link Data) Network Mask: 255.255.255.255
    Link connected to: Stub Network
     (Link ID) Net: 10.0.70.10
     (Link Data) Network Mask: 255.255.255.255`;

const LSDB_LEAKED = LSDB_CLEAN + `
    Link connected to: Stub Network
     (Link ID) Net: 172.16.0.0
     (Link Data) Network Mask: 255.255.255.0
                AS External Link States
  Link State ID: 172.16.5.0 (External Network Number)
  Network Mask: /24`;

describe('FRR wizard: management-address advertisement check', () => {
  it('a kernel default route whose src is the mgmt IP is not advertisement', () => {
    expect(mgmtIpsInRoutes(['172.16.0.254'], SHOW_IP_ROUTE)).toEqual([]);
  });

  it('parses self-originated stub and external prefixes', () => {
    expect(ospfSelfOriginatedPrefixes(LSDB_CLEAN)).toEqual(['10.0.70.17/32', '10.0.70.10/32']);
    expect(ospfSelfOriginatedPrefixes(LSDB_LEAKED)).toEqual(['10.0.70.17/32', '10.0.70.10/32', '172.16.0.0/24', '172.16.5.0/24']);
  });

  it('flags the mgmt IP when OSPF originates a prefix covering it', () => {
    const view = (lsdb: string): string => SHOW_IP_ROUTE + '\n' + ospfSelfOriginatedPrefixes(lsdb).map(p => `O>* ${p}`).join('\n');
    expect(mgmtIpsInRoutes(['172.16.0.254'], view(LSDB_CLEAN))).toEqual([]);
    expect(mgmtIpsInRoutes(['172.16.0.254'], view(LSDB_LEAKED))).toEqual(['172.16.0.254']);
  });
});

describe('FRR wizard: dummy address presence', () => {
  const mappings = [
    { service: 'AMF', ip: '10.0.70.1', dummyName: 'dummy-amf' },
    { service: 'UPF', ip: '10.0.70.11', dummyName: 'dummy-upf' },
  ];
  it('matches whole addresses, not prefixes of longer ones', () => {
    const ipOut = '5: dummy-upf    inet 10.0.70.11/32 scope global dummy-upf\\       valid_lft forever';
    // 10.0.70.1 is a prefix of 10.0.70.11 as text; it must still read as missing.
    expect(missingServiceAddresses(mappings, ipOut).map(m => m.dummyName)).toEqual(['dummy-amf']);
  });
  it('reports nothing missing once every address is present', () => {
    const ipOut = 'x: dummy-amf inet 10.0.70.1/32 scope global\ny: dummy-upf inet 10.0.70.11/32 scope global';
    expect(missingServiceAddresses(mappings, ipOut)).toEqual([]);
  });
});


describe('OSPF router ID from the FRR page', () => {
  it('accepts a dotted IPv4 router ID or a blank one', () => {
    expect(protocolConfigError({ protocol: 'ospf', priority: '0', routerId: '192.168.253.250' })).toBeNull();
    expect(protocolConfigError({ protocol: 'ospf', priority: '0', routerId: '' })).toBeNull();
  });
  it.each(['10.0.70', '256.1.1.1', 'core1', '1.2.3.4.5'])('rejects %s', (rid) => {
    expect(protocolConfigError({ protocol: 'ospf', priority: '0', routerId: rid })).toMatch(/router ID/);
  });
  it('a blank router ID is dropped so the stored one survives the merge', () => {
    expect(normaliseProtocolConfig({ protocol: 'ospf', routerId: '  ' })).not.toHaveProperty('routerId');
    expect(normaliseProtocolConfig({ protocol: 'ospf', routerId: ' 192.168.253.250 ' })?.routerId).toBe('192.168.253.250');
  });
  it('the FRR page sends and reads back routerId', () => {
    // The generator has always honoured cfg.routerId; the page never sent it,
    // so a UI-driven setup could only get FRR's auto-chosen router ID.
    const page = fs.readFileSync(path.resolve(__dirname, '../../../../../frontend/src/pages/FRRPage.tsx'), 'utf-8');
    const build = page.slice(page.indexOf('const buildProtocolConfig = () =>'));
    expect(build.slice(0, build.indexOf('\n  };'))).toMatch(/protocol: 'ospf'[^\n]*routerId: ospfRouterId\.trim\(\)/);
    expect(page).toMatch(/parsed\.routerId !== undefined\) setOspfRouterId/);
    expect(page).toMatch(/<label className="nms-label" htmlFor="ospf-router-id">/);
  });
});
