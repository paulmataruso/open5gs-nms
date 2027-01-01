import { zoneForFqdn, upsertMarkedHostsLine } from '../bind-zone-records';

// The S-CSCF's cdp resolves its OCS <Peer FQDN> with getaddrinfo(). The record
// used to be written as `ocs` in the EPC zone whatever OCS's Origin-Host was,
// so on a stock host (`ocs.localdomain`) it never resolved, cdp logged "Peer
// not connected to ocs.localdomain" and every IMS call failed with 402.
describe('zoneForFqdn', () => {
  const zones = ['ims.mnc001.mcc001.3gppnetwork.org', 'epc.mnc001.mcc001.3gppnetwork.org', '3gppnetwork.org'];
  it('places the record in the zone that covers the Origin-Host', () => {
    expect(zoneForFqdn('ocs.epc.mnc001.mcc001.3gppnetwork.org', zones))
      .toEqual({ zone: 'epc.mnc001.mcc001.3gppnetwork.org', label: 'ocs' });
  });
  it('prefers the longest covering zone', () => {
    expect(zoneForFqdn('ocs.epc.mnc001.mcc001.3gppnetwork.org', ['3gppnetwork.org', 'epc.mnc001.mcc001.3gppnetwork.org'])?.zone)
      .toBe('epc.mnc001.mcc001.3gppnetwork.org');
  });
  it('returns null when no served zone covers it (stock ocs.localdomain)', () => {
    expect(zoneForFqdn('ocs.localdomain', zones)).toBeNull();
  });
  it('does not match a zone that is only a string suffix', () => {
    expect(zoneForFqdn('ocs.xepc.mnc001.mcc001.3gppnetwork.org', ['epc.mnc001.mcc001.3gppnetwork.org'])).toBeNull();
  });
});

describe('upsertMarkedHostsLine', () => {
  const M = 'nms: ocs';
  it('appends one marked line and leaves the rest alone', () => {
    const out = upsertMarkedHostsLine('127.0.0.1 localhost\n127.0.1.3  hss.ims.x\n', '127.0.1.10', 'ocs.localdomain', M);
    expect(out).toBe('127.0.0.1 localhost\n127.0.1.3  hss.ims.x\n127.0.1.10  ocs.localdomain  # nms: ocs\n');
  });
  it('replaces its own earlier line, so a renamed Origin-Host leaves nothing behind', () => {
    const once = upsertMarkedHostsLine('127.0.0.1 localhost\n', '127.0.1.10', 'ocs.localdomain', M);
    const twice = upsertMarkedHostsLine(once, '127.0.1.10', 'ocs.epc.example', M);
    expect(twice).toBe('127.0.0.1 localhost\n127.0.1.10  ocs.epc.example  # nms: ocs\n');
  });
});
