import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';
import * as stackMod from '../../../domain/services/easycore-stack';
import * as imsModules from '../kamailio-ims-modules-build';
import {
  buildKamailioSourceScript,
  EASYCORE_KAMAILIO_STAGE_DIR,
  EASYCORE_KAMAILIO_TAG,
  EASYCORE_REQUIRED_MODULES,
  REQUIRED_MODULES,
} from '../kamailio-source-build';

const REPO = path.resolve(__dirname, '../../../../..');
const KAM = path.join(REPO, 'backup-restore/easycore/kamailio');
const GOLDEN = path.join(__dirname, '__golden__/kamailio-source-build.legacy.sh');
const SNAP = '/etc/open5gs-nms/kamailio-source-build-snapshots/GOLDEN';

const lines = (file: string): string[] =>
  fs.readFileSync(file, 'utf-8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));

afterEach(() => jest.restoreAllMocks());

// The rule that keeps `git pull && docker compose up -d` a no-op on an
// existing host: until stack.json says easycore, a rebuild generates exactly
// what v0.83 generated. The golden was captured from the unmodified v0.83
// generator.
describe('legacy stack: the build script is byte-identical to v0.83', () => {
  it('with stack: legacy', () => {
    const got = buildKamailioSourceScript({ targetTag: '6.0.8', snapshotDir: SNAP, stack: 'legacy' });
    expect(got).toBe(fs.readFileSync(GOLDEN, 'utf-8'));
  });

  it('with no stack given and a legacy (or missing) stack.json', () => {
    jest.spyOn(stackMod, 'readStack').mockReturnValue({ stack: 'legacy' });
    const got = buildKamailioSourceScript({ targetTag: '6.0.8', snapshotDir: SNAP });
    expect(got).toBe(fs.readFileSync(GOLDEN, 'utf-8'));
  });

  it('a missing stack.json reads as legacy (the default path is the real one)', () => {
    expect(stackMod.readStack('/nonexistent/stack.json')).toEqual({ stack: 'legacy' });
  });

  it('refuses stageOnly, which only the EasyCore build has', () => {
    expect(() => buildKamailioSourceScript({
      targetTag: '6.0.8', snapshotDir: SNAP, stack: 'legacy', stageOnly: true,
    })).toThrow(/stageOnly/);
  });
});

describe('easycore stack: the build script', () => {
  const full = buildKamailioSourceScript({ targetTag: '6.0.8', snapshotDir: SNAP, stack: 'easycore' });
  const staged = buildKamailioSourceScript({
    targetTag: '6.0.8', snapshotDir: SNAP, stack: 'easycore', stageOnly: true, easycoreDir: '/srv/nms/backup-restore/easycore',
  });

  it('is selected by stack.json when no stack is given', () => {
    jest.spyOn(stackMod, 'readStack').mockReturnValue({ stack: 'easycore' });
    expect(buildKamailioSourceScript({ targetTag: '6.0.8', snapshotDir: SNAP })).toBe(full);
  });

  it('runs the vendored build script into the stage', () => {
    expect(full).toContain('BUILD_SH="$EASYCORE_DIR/kamailio/build-kamailio.sh"');
    expect(full).toContain(`STAGE='${EASYCORE_KAMAILIO_STAGE_DIR}'`);
    expect(full).toMatch(/bash "\$BUILD_SH" --work '\/opt\/easycore-src\/kamailio' --stage "\$STAGE" --jobs 3/);
  });

  it('finds the checkout from the compose label unless told where it is', () => {
    expect(full).toContain('com.docker.compose.project.working_dir');
    expect(staged).toContain("EASYCORE_DIR='/srv/nms/backup-restore/easycore'");
    expect(staged).not.toContain('docker inspect');
  });

  it('checks the stage holds every module the templates load', () => {
    for (const m of ['nghttp2', 'ipops', 'xhttp_prom', 'ims_ipsec_pcscf', 'cdp']) {
      expect(full).toMatch(new RegExp(`for m in [^\\n]*\\b${m}\\b`));
    }
  });

  it('stage only: touches no service and installs nothing, and never says done', () => {
    expect(staged).not.toMatch(/systemctl/);
    expect(staged).not.toMatch(/install-stage\.sh" install/);
    expect(staged).not.toMatch(/make install/);
    expect(staged).toContain('==STEP:staged==');
    // ==STEP:done== is what the source-build controller's poller takes as
    // "installed, go verify the services".
    expect(staged).not.toContain('==STEP:done==');
  });

  it('full: checks calls, snapshots, stops all four CSCFs, THEN installs by rename', () => {
    const calls = full.indexOf('check_active_calls()');
    const snap = full.indexOf('.snapshot-complete');
    const stop = full.indexOf('systemctl stop kamailio-pcscf kamailio-scscf kamailio-icscf kamailio-smsc');
    const install = full.indexOf('install-stage.sh" install "$STAGE"');
    const start = full.indexOf('systemctl start "$svc"');
    expect(calls).toBeGreaterThan(0);
    expect(snap).toBeGreaterThan(calls);
    expect(stop).toBeGreaterThan(snap);
    expect(install).toBeGreaterThan(stop);
    expect(start).toBeGreaterThan(install);
    expect(full).toContain('==STEP:done==');
    // Never `make install` or cp straight over the live module directory.
    expect(full).not.toMatch(/make install/);
    expect(full).not.toMatch(/cp [^\n]*"?\$STAGE[^\n]*\/usr\/lib/);
  });

  it('keeps the legacy snapshot layout, so restoreKamailioFromSnapshot() rolls it back', () => {
    expect(full).toContain('cp -a "/usr/sbin/kamailio" "$SNAPSHOT_DIR/kamailio-bin"');
    expect(full).toContain('cp -a "/usr/lib/x86_64-linux-gnu/kamailio/modules" "$SNAPSHOT_DIR/modules-dir"');
  });

  it('is only built for the tag the patch set was verified against', () => {
    expect(EASYCORE_KAMAILIO_TAG).toBe('6.0.8');
    expect(() => buildKamailioSourceScript({ targetTag: '6.0.9', snapshotDir: SNAP, stack: 'easycore' }))
      .toThrow(/6\.0\.8/);
  });

  it('refuses paths that could break out of the script', () => {
    expect(() => buildKamailioSourceScript({
      targetTag: '6.0.8', snapshotDir: "/x'; rm -rf /", stack: 'easycore',
    })).toThrow(/snapshotDir/);
    expect(() => buildKamailioSourceScript({
      targetTag: '6.0.8', snapshotDir: SNAP, stack: 'easycore', easycoreDir: 'relative/dir',
    })).toThrow(/easycoreDir/);
  });

  it('both variants are valid bash', () => {
    for (const s of [full, staged]) {
      expect(() => execFileSync('bash', ['-n'], { input: s })).not.toThrow();
    }
  });
});

describe('backup-restore/easycore/kamailio', () => {
  it('modules.txt is what EASYCORE_REQUIRED_MODULES says', () => {
    expect(lines(path.join(KAM, 'modules.txt'))).toEqual([...EASYCORE_REQUIRED_MODULES]);
  });

  it('builds every legacy module plus the three the EasyIMS templates add', () => {
    for (const m of REQUIRED_MODULES) expect(EASYCORE_REQUIRED_MODULES).toContain(m);
    expect(EASYCORE_REQUIRED_MODULES).toEqual(expect.arrayContaining(['nghttp2', 'ipops', 'xhttp_prom']));
    // rtpping does not exist in 6.0.8 (and WITH_RTPPING is excluded).
    expect(EASYCORE_REQUIRED_MODULES).not.toContain('rtpping');
  });

  const series = lines(path.join(KAM, 'patches/series'));
  const matrix = fs.readFileSync(path.join(KAM, 'MATRIX.md'), 'utf-8');

  it('every patch in the series exists, and every patch file is in the series', () => {
    for (const p of series) expect(fs.existsSync(path.join(KAM, 'patches', p))).toBe(true);
    const onDisk = ['easyims', 'nms'].flatMap((d) =>
      fs.readdirSync(path.join(KAM, 'patches', d)).filter((f) => f.endsWith('.patch')).map((f) => `${d}/${f}`));
    expect([...onDisk].sort()).toEqual([...series].sort());
  });

  it('applies EasyIMS first, in number order, then the NMS patches', () => {
    const easy = series.filter((p) => p.startsWith('easyims/'));
    expect(easy).toEqual([...easy].sort());
    expect(series.slice(0, easy.length)).toEqual(easy);
    expect(series.slice(easy.length)).toEqual([
      'nms/SAVE_C_PATCH.patch', 'nms/CDP_COMMON_C_PATCH.patch', 'nms/CDP_ACCTSM_C_PATCH.patch',
      'nms/CDP_MOD_C_PATCH.patch', 'nms/IMS_RO_SIP_MSISDN.patch',
    ]);
  });

  it('MATRIX.md has a row for every EasyIMS patch and every legacy NMS patch', () => {
    for (const p of series.filter((s) => s.startsWith('easyims/'))) {
      expect(matrix).toContain(`| ${path.basename(p).slice(0, 4)} |`);
    }
    for (const n of ['SAVE_C_PATCH', 'CDP_COMMON_C_PATCH', 'CDP_ACCTSM_C_PATCH', 'CDP_MOD_C_PATCH',
      'CMD_C_PATCH_KAMAILIO6', 'SECVERIFY_C_PATCH', 'CCR_C_PATCH', 'IMS_RO_C_PATCH']) {
      expect(matrix).toContain(`| \`${n}\``);
    }
  });

  it('the kept NMS patches are byte-for-byte the legacy constants', () => {
    // One fix, one text: a later edit to a legacy constant must be carried
    // to the EasyCore copy (or this test explains why it was not).
    const mods = imsModules as unknown as Record<string, string>;
    for (const n of ['SAVE_C_PATCH', 'CDP_COMMON_C_PATCH', 'CDP_ACCTSM_C_PATCH', 'CDP_MOD_C_PATCH']) {
      expect(fs.readFileSync(path.join(KAM, `patches/nms/${n}.patch`), 'utf-8')).toBe(`${mods[n]}\n`);
    }
  });

  it('the vendored modules are the four P-CSCF modules at the pinned master commit', () => {
    const upstream = fs.readFileSync(path.join(KAM, 'upstream/UPSTREAM'), 'utf-8');
    expect(upstream).toContain('pin=d19465636a210b99a6fdd19a6826d2105ec72255');
    for (const m of ['ims_ipsec_pcscf', 'ims_usrloc_pcscf', 'ims_registrar_pcscf', 'ims_qos']) {
      expect(fs.readdirSync(path.join(KAM, 'upstream/src/modules', m)).some((f) => f.endsWith('.c'))).toBe(true);
    }
    expect(fs.existsSync(path.join(KAM, 'upstream/utils/kamctl/mysql/ims_usrloc_pcscf-create.sql'))).toBe(true);
  });

  it('build-kamailio.sh is valid bash and pins 6.0.8 by commit', () => {
    const sh = path.join(KAM, 'build-kamailio.sh');
    expect(() => execFileSync('bash', ['-n', sh])).not.toThrow();
    const text = fs.readFileSync(sh, 'utf-8');
    expect(text).toContain('KAMAILIO_TAG=6.0.8');
    expect(text).toContain('KAMAILIO_COMMIT=73c93991e31cea52304b96e7bc5b3d1c9f3caa33');
    expect(text).toMatch(/--fuzz=0 --dry-run/);
  });
});
