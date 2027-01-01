import pino from 'pino';
import { AutoMigrateDeps, EasycoreAutoMigrator, MIGRATION_JOB_FILE, MIGRATION_ROLLBACK_MARKER, MIGRATION_STATE_DIR, MIGRATION_UNIT } from '../easycore-auto-migrate';
import type { StackName } from '../../../../domain/services/easycore-stack';
import type { MigrationJob } from '../../../../domain/services/easycore-auto-migrate';

const logger = pino({ level: 'silent' });
const REPO = '/opt/open5gs-nms';

type Script = 'stage' | 'cutover' | 'rollback' | 'remove-stock';

/**
 * A fake host. systemd-run "runs" the requested auto-migrate.sh phase at once
 * with the scripted exit status (and its side effect on stack.json), so the
 * whole decision loop runs end to end with no real host.
 */
interface FakeHost {
  deps: AutoMigrateDeps;
  files: Map<string, string>;
  launched: string[];
  calls: string[];
  job: () => MigrationJob | null;
  readonly stack: StackName;
  readonly deployedIms: number;
  readonly deployedVowifi: number;
  readonly beforeCutover: number;
}

function fakeHost(opts: {
  stack?: StackName;
  core?: boolean;
  exits?: Partial<Record<Script, number>>;
  env?: string;
  imsConfig?: boolean;
  deployImsThrows?: boolean;
  detect?: string;
  preflight?: number;
  job?: MigrationJob;
  baselineUnits?: string[];
  unitsDownAfterDeploy?: string[];
}): FakeHost {
  const files = new Map<string, string>();
  let stack: StackName = opts.stack ?? 'legacy';
  const launched: string[] = [];
  const calls: string[] = [];
  let deployedIms = 0;
  let deployedVowifi = 0;
  let beforeCutover = 0;
  if (opts.job) files.set(MIGRATION_JOB_FILE, JSON.stringify(opts.job));

  const fakeExec = (cmd: string, args: string[]): { stdout: string; stderr: string; exitCode: number } => {
    calls.push([cmd, ...args].join(' '));
    if (cmd === 'systemctl' && args[0] === 'is-active') {
      if (args[1] === MIGRATION_UNIT) return { stdout: 'inactive\n', stderr: '', exitCode: 3 };
      const down = opts.unitsDownAfterDeploy ?? [];
      return down.includes(args[1]) ? { stdout: 'failed\n', stderr: '', exitCode: 3 } : { stdout: 'active\n', stderr: '', exitCode: 0 };
    }
    if (cmd === 'bash' && args[0].endsWith('migrate-host.sh') && args[1] === 'preflight') {
      return { stdout: '', stderr: opts.preflight ? 'not active: open5gs-amfd' : '', exitCode: opts.preflight ?? 0 };
    }
    if (cmd === 'bash' && args[1] === 'detect') {
      return { stdout: opts.detect ?? 'stack=legacy\ncore=1\nkamailio=1\npyhss=1\nvowifi=1\n', stderr: '', exitCode: 0 };
    }
    if (cmd === 'rm') { files.delete(args[1]); return { stdout: '', stderr: '', exitCode: 0 }; }
    if (cmd === 'systemd-run') {
      const i = args.indexOf('--');
      const script = args[i + 3] as Script;
      launched.push(script);
      const rc = opts.exits?.[script] ?? 0;
      if (script === 'cutover') {
        files.set(`${MIGRATION_STATE_DIR}/cutover.backup-dir`, args[i + 4]);
        files.set(`${args[i + 4]}/baseline.txt`, `## units\n${(opts.baselineUnits ?? []).map(u => `${u} active`).join('\n')}\n`);
        if (rc === 0) stack = 'easycore';
      }
      // migrate-host.sh rollback leaves its marker, as the real script does.
      if (script === 'rollback' && rc === 0) { stack = 'legacy'; files.set(MIGRATION_ROLLBACK_MARKER, 't\n'); }
      files.set(`${MIGRATION_STATE_DIR}/${script}.exit`, `${rc}\n`);
      return { stdout: '', stderr: '', exitCode: 0 };
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  };

  const deps: AutoMigrateDeps = {
    exec: (cmd, args) => Promise.resolve(fakeExec(cmd, args)),
    readHostFile: (p) => files.get(p) ?? null,
    tailHostFile: () => [],
    writeHostFile: (p, c) => { files.set(p, c); },
    hostExists: (p) => (p === '/usr/bin/open5gs-nrfd' ? opts.core ?? true : files.has(p)),
    repoDir: () => REPO,
    readStack: () => ({ stack }),
    hasImsConfig: () => opts.imsConfig ?? true,
    deployIms: () => {
      deployedIms++;
      if (opts.deployImsThrows) return Promise.reject(new Error('P-CSCF did not start'));
      return Promise.resolve({ warnings: [] });
    },
    hasVowifiConfig: () => true,
    deployVowifi: () => { deployedVowifi++; return Promise.resolve(); },
    beforeCutover: () => { beforeCutover++; return Promise.resolve(); },
    sleep: async () => {},
    coreStackEnv: opts.env,
    pinsKey: 'p1',
  };
  const job = (): MigrationJob | null => {
    const t = files.get(MIGRATION_JOB_FILE);
    return t ? JSON.parse(t) as MigrationJob : null;
  };
  return {
    deps, launched, calls, job, files,
    get stack(): StackName { return stack; },
    get deployedIms(): number { return deployedIms; },
    get deployedVowifi(): number { return deployedVowifi; },
    get beforeCutover(): number { return beforeCutover; },
  };
}

describe('EasycoreAutoMigrator', () => {
  it('migrates a legacy host end to end: stage, cutover, deploy, cleanup', async () => {
    const h = fakeHost({ baselineUnits: ['kamailio-pcscf', 'vowifi-vectorcore-epdg'] });
    await new EasycoreAutoMigrator(h.deps, logger).run(false);
    expect(h.launched).toEqual(['stage', 'cutover', 'remove-stock']);
    expect(h.beforeCutover).toBe(1);
    expect(h.deployedIms).toBe(1);
    expect(h.deployedVowifi).toBe(1);
    expect(h.stack).toBe('easycore');
    expect(h.job()).toMatchObject({ phase: 'done', cleanup: { ok: true }, components: { kamailio: true, pyhss: true, vowifi: true } });
    // Every phase ran as the one host unit, from the host checkout.
    const runs = h.calls.filter(c => c.startsWith('systemd-run'));
    expect(runs.every(c => c.includes(`--unit=${MIGRATION_UNIT}`) && c.includes(`${REPO}/backup-restore/easycore/auto-migrate.sh`))).toBe(true);
  });

  it('only runs the stock cleanup on an EasyCore host (no build, no cutover, no restart)', async () => {
    const h = fakeHost({ stack: 'easycore' });
    await new EasycoreAutoMigrator(h.deps, logger).run(false);
    expect(h.launched).toEqual(['remove-stock']);
    expect(h.deployedIms).toBe(0);
    expect(h.calls.some(c => /systemctl (restart|stop|start) /.test(c))).toBe(false);
    expect(h.job()?.phase).toBe('done');
  });

  it('uses the hand migration\'s backup directory for an already-migrated host\'s cleanup', async () => {
    const h = fakeHost({ stack: 'easycore' });
    h.deps.readStack = (): ReturnType<AutoMigrateDeps['readStack']> => ({ stack: 'easycore', backupDir: '/var/backups/open5gs-nms/easycore-20261231-092133' });
    await new EasycoreAutoMigrator(h.deps, logger).run(false);
    expect(h.calls.find(c => c.startsWith('systemd-run'))).toMatch(/remove-stock \/var\/backups\/open5gs-nms\/easycore-20261231-092133$/);
  });

  it('does nothing on a host with no Open5GS core', async () => {
    const h = fakeHost({ core: false });
    await new EasycoreAutoMigrator(h.deps, logger).run(false);
    expect(h.launched).toEqual([]);
    expect(h.job()).toBeNull();
  });

  it('never starts with CORE_STACK=legacy, and never touches the host', async () => {
    const h = fakeHost({ env: 'legacy' });
    const m = new EasycoreAutoMigrator(h.deps, logger);
    const r = m.start();
    expect(r.started).toBe(false);
    expect(r.reason).toContain('CORE_STACK=legacy');
    expect(m.start({ force: true }).started).toBe(false);
    await m.run(true);
    expect(h.calls).toEqual([]);
  });

  it('leaves the host on its legacy core when a build fails: no cutover', async () => {
    const h = fakeHost({ exits: { stage: 1 } });
    await new EasycoreAutoMigrator(h.deps, logger).run(false);
    expect(h.launched).toEqual(['stage']);
    expect(h.beforeCutover).toBe(0);
    expect(h.stack).toBe('legacy');
    expect(h.job()).toMatchObject({ phase: 'failed', failure: { phase: 'staging' } });
  });

  it('waits, without building, when the host fails the pre-flight', async () => {
    const h = fakeHost({ preflight: 1 });
    await new EasycoreAutoMigrator(h.deps, logger).run(false);
    expect(h.launched).toEqual([]);
    expect(h.job()?.phase).toBe('waiting');
    expect(h.job()?.waitingReason).toContain('open5gs-amfd');
  });

  it('reports a cutover the script rolled back, and does not deploy or clean up', async () => {
    const h = fakeHost({ exits: { cutover: 20 } });
    await new EasycoreAutoMigrator(h.deps, logger).run(false);
    expect(h.launched).toEqual(['stage', 'cutover']);
    expect(h.deployedIms).toBe(0);
    expect(h.job()).toMatchObject({ phase: 'failed', failure: { phase: 'cutover', rolledBack: true } });
    // ...and the next backend start leaves it alone.
    const again = fakeHost({ job: h.job()! });
    await new EasycoreAutoMigrator(again.deps, logger).run(false);
    expect(again.launched).toEqual([]);
  });

  it('rolls back when the deploy fails', async () => {
    const h = fakeHost({ deployImsThrows: true });
    await new EasycoreAutoMigrator(h.deps, logger).run(false);
    expect(h.launched).toEqual(['stage', 'cutover', 'rollback']);
    expect(h.stack).toBe('legacy');
    expect(h.job()).toMatchObject({ phase: 'failed', failure: { phase: 'deploy', rolledBack: true } });
  });

  it('rolls back when a unit that ran before the cutover does not run after the deploy', async () => {
    const h = fakeHost({ baselineUnits: ['kamailio-pcscf', 'pyhss-hss'], unitsDownAfterDeploy: ['pyhss-hss'] });
    await new EasycoreAutoMigrator(h.deps, logger).run(false);
    expect(h.launched).toEqual(['stage', 'cutover', 'rollback']);
    expect(h.job()?.failure?.message).toContain('pyhss-hss');
  });

  it('rolls back a cutover a backend restart found interrupted after the stack stopped', async () => {
    const h = fakeHost({ job: { phase: 'cutover', pinsKey: 'p1', trigger: 'auto', startedAt: 't', updatedAt: 't', stagingAttempts: 1, backupDir: '/var/backups/x' } });
    h.deps.writeHostFile(`${MIGRATION_STATE_DIR}/cutover.backup-dir`, '/var/backups/x');
    await new EasycoreAutoMigrator(h.deps, logger).run(false);
    expect(h.launched).toEqual(['rollback']);
    expect(h.calls.find(c => c.startsWith('systemd-run'))).toMatch(/rollback \/var\/backups\/x$/);
  });

  it('does not migrate again a host rolled back by hand, until started from the API', async () => {
    const done: MigrationJob = { phase: 'done', pinsKey: 'p1', trigger: 'auto', startedAt: 't', updatedAt: 't', stagingAttempts: 1, backupDir: '/var/backups/x', finishedAt: 't', cleanup: { ok: true, at: 't' } };
    const h = fakeHost({ job: done });
    h.files.set(MIGRATION_ROLLBACK_MARKER, 't\n');
    const m = new EasycoreAutoMigrator(h.deps, logger);
    await m.run(false);
    expect(h.launched).toEqual([]);
    expect(h.job()).toMatchObject({ phase: 'failed', pinsKey: 'p1', failure: { phase: 'rollback', manual: true, rolledBack: true } });
    expect(h.files.has(MIGRATION_ROLLBACK_MARKER)).toBe(false);
    // Later starts (an up -d, a reboot) leave it alone too...
    await m.run(false);
    expect(h.launched).toEqual([]);
    expect((await m.status()).reason).toContain('rolled back to the stock core by hand');
    // ...and an operator's explicit start migrates it, as a fresh attempt.
    const starts: (MigrationJob | null)[] = [];
    const { deps } = h;
    const save = (p: string, c: string): void => { h.files.set(p, c); };
    deps.writeHostFile = (p, c): void => { if (p === MIGRATION_JOB_FILE) starts.push(JSON.parse(c) as MigrationJob); save(p, c); };
    await m.run(true);
    expect(h.launched).toEqual(['stage', 'cutover', 'remove-stock']);
    expect(h.job()?.phase).toBe('done');
    const staging = starts.find(j => j?.phase === 'staging');
    expect(staging?.failure).toBeUndefined();
    expect(staging?.finishedAt).toBeUndefined();
    expect(staging?.cleanup).toBeUndefined();
  });

  it('treats a by-hand rollback with no job record (a hand migration) the same way', async () => {
    const h = fakeHost({});
    h.files.set(MIGRATION_ROLLBACK_MARKER, 't\n');
    await new EasycoreAutoMigrator(h.deps, logger).run(false);
    expect(h.launched).toEqual([]);
    expect(h.job()?.failure?.manual).toBe(true);
  });

  it('keeps an automatic rollback\'s own failure, and clears the marker it left', async () => {
    const h = fakeHost({ deployImsThrows: true });
    const m = new EasycoreAutoMigrator(h.deps, logger);
    await m.run(false);
    await m.run(false);
    expect(h.launched).toEqual(['stage', 'cutover', 'rollback']);
    expect(h.job()?.failure).toMatchObject({ phase: 'deploy', rolledBack: true });
    expect(h.job()?.failure?.manual).toBeUndefined();
    expect(h.files.has(MIGRATION_ROLLBACK_MARKER)).toBe(false);
  });

  it('skips the IMS deploy, with a warning, when IMS has no saved configuration', async () => {
    const h = fakeHost({ imsConfig: false });
    await new EasycoreAutoMigrator(h.deps, logger).run(false);
    expect(h.deployedIms).toBe(0);
    expect(h.job()?.warnings?.join(' ')).toContain('IMS is installed but has no saved configuration');
  });
});
