import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { readExistingConfig } from '../application/use-cases/sync-prometheus-config';

// The NMS used to regenerate the TRACKED monitoring/prometheus.yml, so every
// deployment showed it modified in `git status` and a `git pull` that changed
// it would be refused. Prometheus now reads the git-ignored
// monitoring/generated/prometheus.yml, which monitoring-init seeds; the
// tracked file stays, unchanged, and is put back to the shipped copy.
//
// The script is the deliverable, so it is tested by RUNNING it.

const repoRoot = path.resolve(__dirname, '../../..');
const script = path.join(repoRoot, 'monitoring/monitoring-init.sh');
const read = (rel: string): string => fs.readFileSync(path.join(repoRoot, rel), 'utf-8');
const shipped = read('monitoring/prometheus.template.yml');

function run(dir: string): string {
  return execFileSync('sh', [script], {
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      PROMETHEUS_DATA: path.join(dir, 'prometheus_data'),
      GRAFANA_DATA: path.join(dir, 'grafana_data'),
      MONITORING_DIR: path.join(dir, 'monitoring'),
      GF_ADMIN_PASSWORD: 'x',
      SKIP_CHOWN: '1',
    },
    encoding: 'utf-8',
  });
}

function host(dir: string, legacy: string | null): void {
  fs.mkdirSync(path.join(dir, 'monitoring'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'monitoring/prometheus.template.yml'), shipped);
  if (legacy !== null) fs.writeFileSync(path.join(dir, 'monitoring/prometheus.yml'), legacy);
}

const generated = (dir: string): string => fs.readFileSync(path.join(dir, 'monitoring/generated/prometheus.yml'), 'utf-8');
const legacyOf = (dir: string): string => fs.readFileSync(path.join(dir, 'monitoring/prometheus.yml'), 'utf-8');

describe('generated Prometheus config', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-gen-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('the template is byte-identical to the tracked prometheus.yml it restores', () => {
    // If these differ, restoring would itself leave the tracked file modified.
    expect(shipped).toBe(read('monitoring/prometheus.yml'));
  });

  it('upgrade: carries the live config (with an operator job) over, then restores the tracked file', () => {
    const live = `${shipped}\n  - job_name: my-own-exporter\n    static_configs:\n      - targets: ['10.9.9.9:9100']\n`;
    host(dir, live);
    const out = run(dir);
    expect(generated(dir)).toBe(live);
    expect(legacyOf(dir)).toBe(shipped);
    expect(out).toContain('restored the shipped prometheus.yml');
  });

  it('fresh host: seeds from the shipped copy and leaves the tracked file alone', () => {
    host(dir, shipped);
    const out = run(dir);
    expect(generated(dir)).toBe(shipped);
    expect(legacyOf(dir)).toBe(shipped);
    expect(out).not.toContain('restored');
  });

  it('never overwrites a generated file that already exists', () => {
    host(dir, 'stale: true\n');
    fs.mkdirSync(path.join(dir, 'monitoring/generated'));
    fs.writeFileSync(path.join(dir, 'monitoring/generated/prometheus.yml'), 'current: true\n');
    run(dir);
    expect(generated(dir)).toBe('current: true\n');
    expect(legacyOf(dir)).toBe(shipped);
  });

  it('seeds from the template when the tracked file is missing', () => {
    host(dir, null);
    run(dir);
    expect(generated(dir)).toBe(shipped);
  });

  it('compose points Prometheus and the backend at the generated file, and git ignores it', () => {
    const compose = read('docker-compose.yml');
    expect(compose).toContain("--config.file=/etc/prometheus/generated/prometheus.yml");
    expect(compose).toContain('PROMETHEUS_CONFIG_PATH=/app/monitoring/generated/prometheus.yml');
    expect(compose).toMatch(/- \.\/monitoring:\/monitoring\n/);
    expect(read('.gitignore')).toContain('monitoring/generated/*');
  });
});

describe('readExistingConfig', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-read-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('reads the seed only while the generated file does not exist', async () => {
    const gen = path.join(dir, 'generated/prometheus.yml');
    const seed = path.join(dir, 'prometheus.yml');
    fs.writeFileSync(seed, 'seed: 1\n');
    expect(await readExistingConfig(gen, seed)).toBe('seed: 1\n');
    fs.mkdirSync(path.dirname(gen));
    fs.writeFileSync(gen, 'own: 1\n');
    expect(await readExistingConfig(gen, seed)).toBe('own: 1\n');
    expect(await readExistingConfig(path.join(dir, 'nope.yml'))).toBe('');
  });
});
