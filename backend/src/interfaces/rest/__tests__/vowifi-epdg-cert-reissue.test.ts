import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { epdgCertGenScript } from '../vowifi-controller';

// Run the generated script for real (CLAUDE.md: test a generated shell script
// by RUNNING it). The ePDG's name follows SMF's realm, so the DNS/FQDN
// Migration Wizard renames it; VectorCore's ePDG then refuses to start unless
// the certificate's SAN covers the new name.
function run(fqdn: string, dir: string): void {
  execFileSync('bash', ['-c', epdgCertGenScript(fqdn, dir)], { stdio: 'pipe' });
}
function sanMatches(dir: string, fqdn: string): boolean {
  const out = execFileSync('openssl', ['x509', '-in', path.join(dir, 'epdg.crt'), '-noout', '-checkhost', fqdn]).toString();
  return /does match/.test(out);
}
const sha = (f: string): string => execFileSync('sha256sum', [f]).toString().split(' ')[0];

describe('ePDG certificate follows the ePDG name', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epdg-cert-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('issues a cert for the current name on a fresh host', () => {
    run('epdg.localdomain', dir);
    expect(sanMatches(dir, 'epdg.localdomain')).toBe(true);
  });

  it('leaves a matching cert alone', () => {
    run('epdg.localdomain', dir);
    const before = sha(path.join(dir, 'epdg.crt'));
    run('epdg.localdomain', dir);
    expect(sha(path.join(dir, 'epdg.crt'))).toBe(before);
  });

  it('re-issues the leaf, keeping the CA, when the name changes', () => {
    run('epdg.localdomain', dir);
    const ca = sha(path.join(dir, 'ca.crt'));
    run('epdg.epc.mnc001.mcc001.3gppnetwork.org', dir);
    expect(sanMatches(dir, 'epdg.epc.mnc001.mcc001.3gppnetwork.org')).toBe(true);
    expect(sha(path.join(dir, 'ca.crt'))).toBe(ca);
    const verify = execFileSync('openssl', ['verify', '-CAfile', path.join(dir, 'ca.crt'), path.join(dir, 'epdg.crt')]).toString();
    expect(verify).toMatch(/OK/);
  });
});
