import { describe, it, expect } from 'vitest';
import { generateRemoteUpfYaml, generateRemoteSgwuYaml, isLoopback } from '../remote-nf-yaml';

const upfForm = (o = {}) => ({
  label: 'Edge Site 1', pfcpAddress: '172.16.10.20', gtpuAddress: '172.16.10.21', logPath: '',
  sessions: [{ subnet: '10.45.0.0/16', gateway: '10.45.0.1', dnn: 'internet', dev: 'ogstun' }], ...o,
});
const sgwuForm = (o = {}) => ({
  label: 'Edge Site 1', pfcpAddress: '10.0.1.158', gtpuAddress: '10.0.1.159', tac: '1', apn: 'internet', eCellId: '', logPath: '', ...o,
});

describe('generateRemoteUpfYaml', () => {
  it('emits pfcp/gtpu servers, SMF client and session block', () => {
    const y = generateRemoteUpfYaml(upfForm(), '10.0.2.10');
    expect(y).toContain('upf:\n  pfcp:\n    server:\n      - address: 172.16.10.20');
    expect(y).toContain('    client:\n      smf:\n        - address: 10.0.2.10');
    expect(y).toContain('  gtpu:\n    server:\n      - address: 172.16.10.21');
    expect(y).toContain('    - subnet: 10.45.0.0/16\n      gateway: 10.45.0.1\n      dnn: internet\n      dev: ogstun');
    expect(y).toContain('path: /var/log/open5gs/upf.log');
    expect(y).toContain('must be able to reach 172.16.10.20 on UDP/8805');
  });

  it('omits the SMF client block for the placeholder address', () => {
    const y = generateRemoteUpfYaml(upfForm(), '<SMF-real-routable-IP>');
    expect(y).not.toContain('client:');
  });

  it('emits several sessions (internet + ims pools), skips subnet-less ones and empty optional keys', () => {
    const y = generateRemoteUpfYaml(upfForm({ sessions: [
      { subnet: '10.45.0.0/16', gateway: '10.45.0.1', dnn: 'internet', dev: '' },
      { subnet: '', gateway: '9.9.9.9', dnn: 'x', dev: '' },
      { subnet: '10.46.0.0/24', gateway: '10.46.0.1', dnn: 'ims', dev: '' },
    ] }), '10.0.2.10');
    expect(y).toContain('- subnet: 10.46.0.0/24');
    expect(y).not.toContain('9.9.9.9');
    expect(y).not.toContain('dev:');
  });

  it('falls back to the default UE pool when no sessions given, and to placeholder IPs for blank addresses', () => {
    const y = generateRemoteUpfYaml(upfForm({ sessions: [], pfcpAddress: '', gtpuAddress: '' }), '10.0.2.10');
    expect(y).toContain('- subnet: 10.45.0.0/16');
    // Blank addresses become visible placeholders, never someone's real address.
    expect(y).toContain('- address: <PFCP-IP>');
    expect(y).toContain('- address: <GTPU-IP>');
    expect(y).not.toMatch(/\b172\.16\.10\.2[01]\b/);
  });

  it('honours a custom log path', () => {
    expect(generateRemoteUpfYaml(upfForm({ logPath: '/data/upf.log' }), 'x')).toContain('path: /data/upf.log');
  });
});

describe('generateRemoteSgwuYaml', () => {
  it('emits pfcp/gtpu servers and SGW-C client', () => {
    const y = generateRemoteSgwuYaml(sgwuForm(), '10.0.2.11');
    expect(y).toContain('sgwu:\n  pfcp:\n    server:\n      - address: 10.0.1.158');
    expect(y).toContain('    client:\n      sgwc:\n        - address: 10.0.2.11');
    expect(y).toContain('  gtpu:\n    server:\n      - address: 10.0.1.159');
    expect(y).toContain('path: /var/log/open5gs/sgwu.log');
  });

  it('omits the client block for the placeholder', () => {
    expect(generateRemoteSgwuYaml(sgwuForm(), '<SGW-C-routable-IP>')).not.toContain('client:');
  });

  it('GTP-U address falls back to the PFCP address, then to a placeholder', () => {
    expect(generateRemoteSgwuYaml(sgwuForm({ gtpuAddress: '' }), 'x')).toMatch(/gtpu:\n {4}server:\n {6}- address: 10\.0\.1\.158/);
    // With neither address there is nothing to fall back to: a visible
    // placeholder, never someone else's real address.
    expect(generateRemoteSgwuYaml(sgwuForm({ gtpuAddress: '', pfcpAddress: '' }), 'x')).toMatch(/gtpu:\n {4}server:\n {6}- address: <GTPU-IP>/);
  });

  it('does not emit tac/apn/eCellId -- they belong to the OTHER output path', () => {
    // NOT dead form fields: handleAddToSgwc() consumes exactly one of the three
    // (they are mutually exclusive in the UI, each onChange clearing the other
    // two) to build the SGW-C's own client entry. The remote SGW-U YAML simply
    // is not where they go, so do not "wire them up" here or delete them there.
    const y = generateRemoteSgwuYaml(sgwuForm({ tac: '4660', apn: 'ims', eCellId: '99' }), 'x');
    expect(y).not.toContain('4660');
    expect(y).not.toContain('ims');
    expect(y).not.toContain('99');
  });
});

// UpfEditor and SgwuEditor used to each carry a byte-identical copy of isLoopback;
// they were merged into one shared function, so a "do the copies agree" test is moot.
describe('isLoopback', () => {
  const cases: Array<[string, boolean]> = [
    ['127.0.0.1', true], ['127.0.1.5', true], ['127.255.255.254', true], ['localhost', true],
    ['128.0.0.1', false], ['10.0.2.100', false], ['', false], ['not-an-ip', false],
    ['1127.0.0.1', false],
    ['127.example.com', false], // a hostname beginning '127.' is NOT loopback: the check requires a digit
    ['::1', true],            // IPv6 loopback IS recognised now that the four copies are merged
  ];
  it.each(cases)('isLoopback(%j) = %s', (ip, want) => expect(isLoopback(ip)).toBe(want));
});
