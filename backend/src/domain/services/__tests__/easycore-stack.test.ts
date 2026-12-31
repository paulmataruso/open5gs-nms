import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { parseStack, readStack, isEasycore, EASYCORE_PATCHER_SKIP_GUARD, STACK_FILE_HOST, preMigrationRestoreBlockedReason } from '../easycore-stack';
import { buildSmfLateCsrPatchScript } from '../../../application/use-cases/smf-late-csr-patch';
import { buildSmfGxPeerhostPatchScript } from '../../../application/use-cases/smf-gx-peerhost-patch';
import { buildMmeDupReleaseAccessBearersPatchScript } from '../../../application/use-cases/mme-dup-release-access-bearers-patch';

describe('parseStack', () => {
  it('reads a missing, empty or corrupt file as legacy', () => {
    expect(parseStack(null).stack).toBe('legacy');
    expect(parseStack('').stack).toBe('legacy');
    expect(parseStack('{not json').stack).toBe('legacy');
    expect(parseStack('[]').stack).toBe('legacy');
  });
  it('only the exact value easycore switches the stack', () => {
    expect(parseStack('{"stack":"easycore"}').stack).toBe('easycore');
    expect(parseStack('{"stack":"EasyCore"}').stack).toBe('legacy');
    expect(parseStack('{"stack":"legacy"}').stack).toBe('legacy');
  });
  it('readStack/isEasycore fall back to legacy when the file is absent', () => {
    const f = path.join(os.tmpdir(), `stack-${process.pid}-${Date.now()}.json`);
    expect(readStack(f).stack).toBe('legacy');
    fs.writeFileSync(f, JSON.stringify({ stack: 'easycore', migratedAt: 'x' }));
    try {
      expect(isEasycore(f)).toBe(true);
    } finally {
      fs.unlinkSync(f);
    }
  });
});

describe('preMigrationRestoreBlockedReason', () => {
  const easy = { stack: 'easycore' as const, migratedAt: '2026-12-31T09:27:11Z' };
  it('never blocks on a legacy host', () => {
    expect(preMigrationRestoreBlockedReason({ stack: 'legacy' }, '2020-01-01T00:00:00Z', 'Kamailio')).toBeNull();
  });
  it('blocks a snapshot taken before the migration (the live October snapshot)', () => {
    expect(preMigrationRestoreBlockedReason(easy, '2026-10-11T17:18:05.592Z', 'Kamailio')).toMatch(/predates the migration/);
  });
  it('allows a snapshot taken after the migration', () => {
    expect(preMigrationRestoreBlockedReason(easy, '2027-01-02T00:00:00Z', 'Kamailio')).toBeNull();
  });
  it('blocks when either time is missing or unparseable', () => {
    expect(preMigrationRestoreBlockedReason({ stack: 'easycore' }, '2027-01-02T00:00:00Z', 'K')).not.toBeNull();
    expect(preMigrationRestoreBlockedReason(easy, null, 'K')).not.toBeNull();
    expect(preMigrationRestoreBlockedReason(easy, 'garbage', 'K')).not.toBeNull();
  });
});

describe('upstream core patchers are gated on the easycore stack', () => {
  const scripts: Array<[string, string]> = [
    ['smf-late-csr', buildSmfLateCsrPatchScript()],
    ['smf-gx-peerhost', buildSmfGxPeerhostPatchScript()],
    ['mme-dup-rab', buildMmeDupReleaseAccessBearersPatchScript()],
  ];
  it.each(scripts)('%s checks the stack before doing anything else', (_name, script) => {
    const guardAt = script.indexOf(EASYCORE_PATCHER_SKIP_GUARD);
    expect(guardAt).toBeGreaterThan(0);
    // Nothing that builds, clones or copies may come before the guard.
    for (const needle of ['git clone', 'apt-get', 'ninja', 'cp build/', 'systemctl']) {
      const at = script.indexOf(needle);
      if (at >= 0) expect(at).toBeGreaterThan(guardAt);
    }
  });

  it('the guard skips on an easycore stack file and falls through otherwise', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-'));
    const f = path.join(dir, 'stack.json');
    const guard = EASYCORE_PATCHER_SKIP_GUARD.split(STACK_FILE_HOST).join(f);
    const run = (): string => execFileSync('bash', ['-c', `${guard}\necho FELLTHROUGH`], { encoding: 'utf-8' });
    try {
      expect(run()).toContain('FELLTHROUGH'); // absent
      fs.writeFileSync(f, '{"stack":"legacy"}');
      expect(run()).toContain('FELLTHROUGH');
      fs.writeFileSync(f, '{\n  "stack": "easycore"\n}');
      const out = run();
      expect(out).toContain('skipping the upstream patcher');
      expect(out).not.toContain('FELLTHROUGH');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
