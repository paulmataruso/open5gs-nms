import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// The UDM loads secp256r1 (Profile B) keys only as SEC1 "EC PRIVATE KEY" and
// X25519 (Profile A) only as PKCS#8 "PRIVATE KEY" (Open5GS ogs-base64.c). The
// keytool used to write PKCS#8 for both, so every Profile B key it generated
// was rejected by the UDM. Runs the real tool on throwaway keys.
const TOOL = path.resolve(__dirname, '../../../../tools/suci-keytool.py');
const hasDeps = spawnSync('python3', ['-c', 'import Cryptodome, osmocom']).status === 0;
const maybe = hasDeps ? describe : describe.skip;

maybe('suci-keytool writes each profile in the PEM form the UDM reads', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suci-'));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  const firstLine = (curve: string): string => {
    const f = path.join(dir, `${curve}.key`);
    execFileSync('python3', [TOOL, '--key-file', f, 'generate-key', '--curve', curve]);
    return fs.readFileSync(f, 'utf-8').split('\n')[0];
  };

  it('Profile B (secp256r1) is SEC1', () => {
    expect(firstLine('secp256r1')).toBe('-----BEGIN EC PRIVATE KEY-----');
  });

  it('Profile A (curve25519) stays PKCS#8', () => {
    expect(firstLine('curve25519')).toBe('-----BEGIN PRIVATE KEY-----');
  });

  it('the public key still exports from a SEC1 file', () => {
    const f = path.join(dir, 'secp256r1.key');
    const out = execFileSync('python3', [TOOL, '--key-file', f, 'dump-pub-key', '--compressed']).toString().trim();
    expect(out).toMatch(/^0[23][0-9a-f]{64}$/);
  });
});

maybe('suci-keytool repairs a key the UDM could not load', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suci-repair-'));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = (f: string, ...args: string[]): string =>
    execFileSync('python3', [TOOL, '--key-file', f, ...args]).toString().trim();

  it('converts an old PKCS#8 P-256 key to SEC1 with the same public key and mode', () => {
    const f = path.join(dir, 'old.key');
    // How the keytool wrote Profile B keys before the fix.
    execFileSync('python3', ['-c',
      `from Cryptodome.PublicKey import ECC; open(${JSON.stringify(f)},'w').write(ECC.generate(curve='secp256r1').export_key(format='PEM'))`]);
    fs.chmodSync(f, 0o600);
    expect(run(f, 'pem-form')).toBe('pkcs8');
    const pub = run(f, 'dump-pub-key', '--compressed');

    expect(run(f, 'to-sec1')).toBe('sec1');
    expect(run(f, 'pem-form')).toBe('sec1');
    expect(run(f, 'dump-pub-key', '--compressed')).toBe(pub);
    expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir).filter((n) => n.startsWith('.suci-'))).toEqual([]);
  });

  it('refuses an X25519 key', () => {
    const f = path.join(dir, 'x.key');
    run(f, 'generate-key', '--curve', 'curve25519');
    expect(() => run(f, 'to-sec1')).toThrow();
    expect(run(f, 'pem-form')).toBe('pkcs8');
  });
});
