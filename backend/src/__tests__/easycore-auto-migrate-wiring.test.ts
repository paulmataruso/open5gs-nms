import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync, SpawnSyncReturns } from 'child_process';

/**
 * The automatic EasyCore migration is only as safe as its wiring: the opt-out
 * must reach the backend container, a CORE_STACK=legacy bootstrap must record
 * the choice where the backend reads it, the run must start after listen(),
 * and the stock cleanup must never purge or touch an EasyCore file. The
 * host-side scripts are exercised for real where that is safe (a scratch root
 * and a scratch state directory).
 */
const REPO = path.resolve(__dirname, '../../..');
const read = (p: string): string => fs.readFileSync(path.join(REPO, p), 'utf-8');
const EC = path.join(REPO, 'backup-restore/easycore');

function backendEnvBlock(): string {
  const compose = read('docker-compose.yml');
  const start = compose.indexOf('\n  backend:');
  const envStart = compose.indexOf('    environment:', start);
  const healthcheck = compose.indexOf('    healthcheck:', envStart);
  return compose.slice(envStart, healthcheck);
}

describe('EasyCore auto-migration wiring', () => {
  it('passes CORE_STACK to the backend container, defaulting to easycore', () => {
    expect(backendEnvBlock()).toContain('- CORE_STACK=${CORE_STACK:-easycore}');
  });

  it('documents CORE_STACK in .env.example', () => {
    expect(read('.env.example')).toMatch(/^CORE_STACK=easycore$/m);
  });

  it('records CORE_STACK=legacy in .env when the host is bootstrapped legacy', () => {
    const boot = read('backup-restore/bootstrap-fresh-host.sh');
    const block = boot.slice(boot.indexOf('if [[ "$CORE_STACK" == "legacy" ]]; then\n  if grep'));
    expect(block).toContain("sed -i -E 's/^[[:space:]]*CORE_STACK=.*/CORE_STACK=legacy/'");
    expect(block).toContain("printf '\\nCORE_STACK=legacy\\n' >> \"$REPO_ROOT/.env\"");
    // ...after .env exists (it is created from .env.example in step 7).
    expect(boot.indexOf('cp "$REPO_ROOT/.env.example" "$REPO_ROOT/.env"')).toBeLessThan(boot.indexOf('CORE_STACK=legacy recorded in .env'));
  });

  it('starts the migration only after app.listen(), and releases the cutover when the MME patcher ends', () => {
    const index = read('backend/src/index.ts');
    const listen = index.indexOf('const httpServer = app.listen(');
    expect(listen).toBeGreaterThan(-1);
    expect(index.indexOf('easycoreMigrator.start()')).toBeGreaterThan(listen);
    const patcher = index.slice(index.indexOf("task: 'mme-dup-release-access-bearers-patch'"));
    expect(patcher.slice(patcher.indexOf("child.on('close'"), patcher.indexOf("child.on('error'"))).toContain('mmePatchSettled()');
    expect(patcher.slice(patcher.indexOf("child.on('error'"), patcher.indexOf("child.on('error'") + 200)).toContain('mmePatchSettled()');
  });

  it('removes the stock packages with dpkg --remove, never a purge', () => {
    const mh = read('backup-restore/easycore/migrate-host.sh');
    const remove = mh.slice(mh.indexOf('\nremove-stock)'), mh.indexOf('\nsweep-stock)'));
    expect(remove).toContain('DEBIAN_FRONTEND=noninteractive dpkg --remove $pkgs');
    expect(remove).not.toMatch(/--purge|\bpurge \$|apt-get (remove|purge)/);
    // Their prerm (stops the NF) and postrm (masks its unit) never run.
    expect(remove).toContain("printf '#!/bin/sh\\n# Neutralised by open5gs-nms remove-stock");
    // Each EasyCore path a package ships is diverted before the removal.
    expect(remove.indexOf('dpkg-divert --quiet --local --no-rename')).toBeLessThan(remove.indexOf('dpkg --remove $pkgs'));
    expect(remove).toContain('stack_is_easycore || die');
  });

  it('diverts stock files out of the library directory, and pins the stock packages out of apt', () => {
    const mh = read('backup-restore/easycore/migrate-host.sh');
    // A <path>.distrib beside libogsX.so.2.8.0 is adopted by ldconfig as the
    // SONAME target: a reinstalled stock package put its libraries under the
    // EasyCore binaries (seen live on a test host).
    expect(mh).not.toMatch(/--divert "[^"]*\.distrib"/);
    expect(mh).toContain('DIVERT_ROOT=/var/lib/open5gs-nms/dpkg-diverted');
    const remove = mh.slice(mh.indexOf('\nremove-stock)'), mh.indexOf('\nsweep-stock)'));
    // Older .distrib diversions are moved before the checksums are taken.
    expect(remove.indexOf('[ "$to" = "$p.distrib" ] || continue')).toBeGreaterThan(-1);
    expect(remove.indexOf('[ "$to" = "$p.distrib" ] || continue')).toBeLessThan(remove.indexOf('md5sum_list >"$work/before"'));
    expect(remove).toContain("'Package: open5gs*'");
    expect(remove).toContain("'Pin-Priority: -1'");
    const rollback = mh.slice(mh.indexOf('\nrollback)'));
    expect(rollback).toContain('rm -f "$APT_PIN"');
  });

  it('restores what remove-stock took away on rollback, offline', () => {
    const mh = read('backup-restore/easycore/migrate-host.sh');
    const rollback = mh.slice(mh.indexOf('\nrollback)'));
    expect(rollback).toContain('"$dir"/stock-packages-*.tar "$dir"/stock-leftovers-*.tar');
    expect(rollback).toContain('stock-units-copied');
    // apt-mark fails on a package remove-stock removed: that must not abort the rollback.
    expect(rollback).toMatch(/apt-mark unhold \$\(cat "\$dir\/held-packages"\) >\/dev\/null 2>&1 \|\| true/);
  });

  it('leaves the rollback marker the backend reads, as its last step', () => {
    const mh = read('backup-restore/easycore/migrate-host.sh');
    const rollback = mh.slice(mh.indexOf('\nrollback)'), mh.indexOf('\n*)', mh.indexOf('\nrollback)')));
    const marker = rollback.indexOf('/var/lib/open5gs-nms/easycore-migrate}/rolled-back');
    expect(marker).toBeGreaterThan(rollback.indexOf('tar -xzPf "$dir/etc.tgz"'));
    const ts = read('backend/src/application/use-cases/easycore/easycore-auto-migrate.ts');
    expect(ts).toContain("export const MIGRATION_ROLLBACK_MARKER = `${MIGRATION_STATE_DIR}/rolled-back`;");
    expect(ts).toContain("export const MIGRATION_STATE_DIR = '/var/lib/open5gs-nms/easycore-migrate';");
  });
});

describe('migrate-host.sh sweep-stock (run against a scratch root)', () => {
  let tmp: string;
  let root: string;
  let bk: string;
  const lib = 'usr/lib/x86_64-linux-gnu';
  const put = (rel: string, body = rel): void => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  };
  const exists = (rel: string): boolean => fs.existsSync(path.join(root, rel));
  const sweep = (): SpawnSyncReturns<string> => spawnSync('bash', [path.join(EC, 'migrate-host.sh'), 'sweep-stock', bk], {
    encoding: 'utf-8', env: { ...process.env, EC_ROOT: root, TMPDIR: tmp },
  });

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-sweep-'));
    root = path.join(tmp, 'root');
    bk = path.join(tmp, 'backup');
    fs.mkdirSync(path.join(bk, 'core'), { recursive: true });
    put('etc/open5gs-nms/stack.json', '{"stack":"easycore"}\n');
    // What core-install recorded as EasyCore's own files.
    fs.writeFileSync(path.join(bk, 'core/replaced.list'), `/usr/bin/open5gs-amfd\n/${lib}/libogscore.so.2.8.0\n/${lib}/freeDiameter/dict_nasreq.fdx\n`);
    fs.writeFileSync(path.join(bk, 'core/added'), `/${lib}/libogsdiameter-s13.so.2.8.0\n`);
    for (const p of ['usr/bin/open5gs-amfd', `${lib}/libogscore.so.2.8.0`, `${lib}/freeDiameter/dict_nasreq.fdx`, `${lib}/libogsdiameter-s13.so.2.8.0`]) put(p, `easycore ${p}`);
    // Stock leftovers.
    for (const p of ['usr/bin/open5gs-smfd.pre-late-csr-patch-backup', 'usr/bin/open5gs-eird', `${lib}/libogscore.so.2.7.1`,
      `${lib}/freeDiameter/dict_legacy.fdx`, 'usr/local/bin/open5gs-nrfd', `${lib}/libfdcore.so.1.4.0`]) put(p);
    // Not Open5GS at all.
    put(`${lib}/libosmogsm.so.20`);
    put(`${lib}/pkgconfig/libosmogsm.pc`);
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('removes and archives exactly the stock leftovers, and leaves every EasyCore file byte-identical', () => {
    const r = sweep();
    expect(r.status).toBe(0);
    for (const gone of ['usr/bin/open5gs-smfd.pre-late-csr-patch-backup', 'usr/bin/open5gs-eird', `${lib}/libogscore.so.2.7.1`,
      `${lib}/freeDiameter/dict_legacy.fdx`, 'usr/local/bin/open5gs-nrfd', `${lib}/libfdcore.so.1.4.0`]) {
      expect(exists(gone)).toBe(false);
    }
    for (const kept of ['usr/bin/open5gs-amfd', `${lib}/libogscore.so.2.8.0`, `${lib}/freeDiameter/dict_nasreq.fdx`, `${lib}/libogsdiameter-s13.so.2.8.0`]) {
      expect(fs.readFileSync(path.join(root, kept), 'utf-8')).toBe(`easycore ${kept}`);
    }
    expect(exists(`${lib}/libosmogsm.so.20`)).toBe(true);
    expect(exists(`${lib}/pkgconfig/libosmogsm.pc`)).toBe(true);
    const tars = fs.readdirSync(bk).filter(f => /^stock-leftovers-.*\.tar$/.test(f));
    expect(tars).toHaveLength(1);
    const listing = spawnSync('tar', ['-tPf', path.join(bk, tars[0])], { encoding: 'utf-8' }).stdout;
    expect(listing).toContain('open5gs-smfd.pre-late-csr-patch-backup');
    expect(listing).not.toContain('open5gs-amfd\n');

    // The archive is what rollback extracts: it puts the leftovers back.
    spawnSync('tar', ['-xpPf', path.join(bk, tars[0])]);
    expect(exists('usr/bin/open5gs-smfd.pre-late-csr-patch-backup')).toBe(true);
  });

  it('is a no-op the second time', () => {
    expect(sweep().status).toBe(0);
    const r = sweep();
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('no stock leftovers');
    expect(fs.readdirSync(bk).filter(f => f.endsWith('.tar'))).toHaveLength(1);
  });

  it('refuses on a host not marked EasyCore, removing nothing', () => {
    put('etc/open5gs-nms/stack.json', '{"stack":"legacy"}\n');
    const r = sweep();
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('not marked EasyCore');
    expect(exists('usr/bin/open5gs-eird')).toBe(true);
  });

  it('refuses without a record of the EasyCore files, rather than guessing', () => {
    fs.rmSync(path.join(bk, 'core'), { recursive: true });
    const r = sweep();
    expect(r.status).not.toBe(0);
    expect(exists('usr/bin/open5gs-eird')).toBe(true);
    expect(exists('usr/bin/open5gs-amfd')).toBe(true);
  });

  it('remove-stock refuses on a host not marked EasyCore before asking dpkg anything', () => {
    put('etc/open5gs-nms/stack.json', '{"stack":"legacy"}\n');
    const r = spawnSync('bash', [path.join(EC, 'migrate-host.sh'), 'remove-stock', bk], {
      encoding: 'utf-8', env: { ...process.env, EC_ROOT: root, TMPDIR: tmp },
    });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('refusing to remove the stock core');
  });
});

describe('auto-migrate.sh exit-status contract', () => {
  let tmp: string;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-auto-')); });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));
  // EC_STACK_FILE points at a file that does not exist: a legacy host has no
  // stack.json, and every test below must hold there (the dev host this suite
  // often runs on is itself marked EasyCore, which hid a real defect).
  const run = (...args: string[]): SpawnSyncReturns<string> => spawnSync('bash', [path.join(EC, 'auto-migrate.sh'), ...args], {
    encoding: 'utf-8',
    env: { ...process.env, EC_STATE_DIR: path.join(tmp, 'state'), EC_LOCK: path.join(tmp, 'lock'), EC_STAGE_ROOT: path.join(tmp, 'stage'), EC_STACK_FILE: path.join(tmp, 'no-stack.json') },
  });

  it('refuses a cutover with exit 10 (nothing stopped) and records it in <state>/cutover.exit', () => {
    // On any host this reaches a refusal before migrate-host.sh is called: an
    // EasyCore host, a host with no core, or (an empty stage root) a missing stage.
    const r = run('cutover', path.join(tmp, 'backup'));
    expect(r.status).toBe(10);
    expect(fs.readFileSync(path.join(tmp, 'state/cutover.exit'), 'utf-8').trim()).toBe('10');
    expect(fs.existsSync(path.join(tmp, 'backup'))).toBe(false);
  });

  it('detect prints the keys the backend parses', () => {
    const r = run('detect');
    expect(r.status).toBe(0);
    for (const k of ['stack', 'core', 'kamailio', 'pyhss', 'vowifi']) expect(r.stdout).toMatch(new RegExp(`^${k}=`, 'm'));
  });

  it('detect succeeds on a host with no stack.json (every legacy host), reporting legacy', () => {
    const r = run('detect');
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^stack=legacy$/m);
  });

  it('detect reads stack.json when it says easycore', () => {
    fs.writeFileSync(path.join(tmp, 'no-stack.json'), '{\n  "stack": "easycore"\n}\n');
    expect(run('detect').stdout).toMatch(/^stack=easycore$/m);
  });

  it('rejects an unknown phase', () => {
    expect(run('purge').status).toBe(2);
  });
});

describe('smoke-stage.sh FQDN resolution (the host side, before the sandbox)', () => {
  let tmp: string;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-smoke-')); });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('skips a name that resolves nowhere instead of ending the smoke test', () => {
    // The stock sepp1.yaml names peer PLMNs that resolve nowhere; this used to
    // end the whole staging with exit 2 on every stock host.
    const etc = path.join(tmp, 'etc');
    const bin = path.join(tmp, 'bin');
    fs.mkdirSync(etc); fs.mkdirSync(bin);
    fs.writeFileSync(path.join(etc, 'sepp1.yaml'), 'n32:\n  - uri: https://sepp.5gc.mnc002.mcc002.3gppnetwork.org\n');
    fs.writeFileSync(path.join(etc, 'amf.yaml'), 'sbi:\n  - fqdn: amf.5gc.mnc001.mcc001.3gppnetwork.org\n');
    fs.writeFileSync(path.join(bin, 'getent'),
      '#!/bin/sh\ncase "$2" in amf.5gc.mnc001.*) echo "127.0.9.5 STREAM $2";; *) exit 2;; esac\n', { mode: 0o755 });
    const r = spawnSync('bash', [path.join(EC, 'smoke-stage.sh'), path.join(tmp, 'stage')], {
      encoding: 'utf-8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, EC_OPEN5GS_ETC: etc, EC_SMOKE_RESOLVE_ONLY: '1' },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^127\.0\.9\.5 amf\.5gc\.mnc001\.mcc001\.3gppnetwork\.org$/m);
    expect(r.stdout).not.toContain('mnc002');
  });

  it('keeps migrate-host.sh\'s dpkg/ls lookups from aborting when nothing matches', () => {
    const mh = read('backup-restore/easycore/migrate-host.sh');
    for (const lookup of ["pkgs=$(dpkg -l 'open5gs*'", "kpk=$(dpkg -l 'kamailio*'", 'units=$(cd /etc/systemd/system && ls pyhss-*.service']) {
      const line = mh.split('\n').find(l => l.includes(lookup)) ?? '';
      expect(line).toMatch(/\) \|\| true/);
    }
  });
});
