import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Grafana's admin password must not be a value published in this repository.
// It used to be the compose default `open5gs`, so every fresh install shipped
// a known admin login. monitoring-init now writes the password file Grafana
// reads (GF_SECURITY_ADMIN_PASSWORD__FILE): the operator's GF_ADMIN_PASSWORD,
// or a generated one on a fresh install.
//
// The script is the deliverable, so it is tested by RUNNING it against a
// temporary data directory, not by grepping it.

const repoRoot = path.resolve(__dirname, '../../..');
const script = path.join(repoRoot, 'monitoring/monitoring-init.sh');
const read = (rel: string): string => fs.readFileSync(path.join(repoRoot, rel), 'utf-8');

function run(dir: string, env: Record<string, string> = {}): string {
  return execFileSync('sh', [script], {
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      PROMETHEUS_DATA: path.join(dir, 'prometheus_data'),
      GRAFANA_DATA: path.join(dir, 'grafana_data'),
      SKIP_CHOWN: '1',
      ...env,
    },
    encoding: 'utf-8',
  });
}

const pwFile = (dir: string): string => path.join(dir, 'grafana_data', '.nms-admin-password');

describe('monitoring-init: Grafana admin password', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gf-init-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('generates a random password on a fresh install and prints it once', () => {
    const out = run(dir);
    const pw = fs.readFileSync(pwFile(dir), 'utf-8');
    expect(pw).toMatch(/^[A-Za-z0-9]{24}$/);
    expect(pw).not.toBe('open5gs');
    expect(out).toContain('GRAFANA FIRST RUN');
    expect(out).toContain(pw);
    expect(fs.statSync(pwFile(dir)).mode & 0o777).toBe(0o600);

    // Second start: same password, not printed again.
    const out2 = run(dir);
    expect(fs.readFileSync(pwFile(dir), 'utf-8')).toBe(pw);
    expect(out2).not.toContain(pw);
  });

  it('two fresh installs do not get the same password', () => {
    run(dir);
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'gf-init-'));
    try {
      run(other);
      expect(fs.readFileSync(pwFile(other), 'utf-8')).not.toBe(fs.readFileSync(pwFile(dir), 'utf-8'));
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  it('uses GF_ADMIN_PASSWORD when the operator set one', () => {
    const out = run(dir, { GF_ADMIN_PASSWORD: 'operator-chosen' });
    expect(fs.readFileSync(pwFile(dir), 'utf-8')).toBe('operator-chosen');
    expect(out).not.toContain('operator-chosen');
  });

  it('does not generate a new password for an already-initialised Grafana', () => {
    // An existing deployment: Grafana's database exists, created with the old
    // compose default. Grafana ignores admin_password after first init, so a
    // generated value would be a password that does not work.
    fs.mkdirSync(path.join(dir, 'grafana_data'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'grafana_data', 'grafana.db'), '');
    const out = run(dir);
    expect(fs.readFileSync(pwFile(dir), 'utf-8')).toBe('open5gs');
    expect(out).not.toContain('GRAFANA FIRST RUN');
  });
});

describe('compose wiring for the Grafana admin password', () => {
  const compose = read('docker-compose.yml');
  const envExample = read('.env.example');

  it('ships no known default password', () => {
    expect(compose).not.toMatch(/GF_SECURITY_ADMIN_PASSWORD=\$\{GF_ADMIN_PASSWORD:-open5gs\}/);
    expect(compose).not.toMatch(/GF_ADMIN_PASSWORD:-[^}]/);
    expect(envExample).toMatch(/^GF_ADMIN_PASSWORD=$/m);
  });

  it('Grafana reads the file monitoring-init writes', () => {
    const grafana = compose.slice(compose.indexOf('\n  grafana:'));
    expect(grafana).toMatch(/GF_SECURITY_ADMIN_PASSWORD__FILE=\/var\/lib\/grafana\/\.nms-admin-password/);
    expect(grafana).toMatch(/\.\/monitoring\/grafana_data:\/var\/lib\/grafana/);
    const init = compose.slice(compose.indexOf('\n  monitoring-init:'), compose.indexOf('\n  prometheus:'));
    expect(init).toMatch(/\.\/monitoring\/monitoring-init\.sh:\/monitoring-init\.sh:ro/);
    expect(init).toMatch(/GF_ADMIN_PASSWORD=\$\{GF_ADMIN_PASSWORD:-\}/);
  });
});
