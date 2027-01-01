/**
 * Automatic legacy -> EasyCore migration after an NMS update.
 *
 * Started once after app.listen() (never awaited), so the NMS is reachable
 * and GET /api/easycore/status reports progress from the first second. The
 * long, host-side work runs in backup-restore/easycore/auto-migrate.sh as
 * the transient systemd unit open5gs-nms-easycore-migrate: it belongs to
 * the host, so a backend restart mid-build does not interrupt it, and the one
 * unit name is the lock that keeps two phases from ever running together.
 *
 * Phases, in order: staging (build + verify everything while the legacy core
 * serves) -> cutover (backup, stop, swap, verify; the script rolls itself
 * back on any failure) -> deploying (the NMS renders the EasyCore IMS and
 * VoWiFi configuration from the saved settings, then checks every unit that
 * was running before is running again, else rolls back) -> cleanup (the stock
 * packages are unregistered from dpkg and stock leftovers swept). An EasyCore
 * host only ever gets the cleanup. Which step comes next is decided by
 * decideNextStep() from persisted facts after every step.
 */
import pino from 'pino';
import { CommandResult } from '../../../domain/interfaces/host-executor';
import type { StackState } from '../../../domain/services/easycore-stack';
import {
  MigrationJob, MigrationPhase, MigrationFailure, PHASE_SCRIPT, ScriptPhase,
  activeUnitsFromBaseline, decideNextStep, parseCoreStackSetting, parseDetect, parseJob,
} from '../../../domain/services/easycore-auto-migrate';

export const MIGRATION_UNIT = 'open5gs-nms-easycore-migrate';
export const MIGRATION_STATE_DIR = '/var/lib/open5gs-nms/easycore-migrate';
export const MIGRATION_JOB_FILE = `${MIGRATION_STATE_DIR}/job.json`;
export const MIGRATION_LOG = '/var/log/open5gs-nms/easycore-migrate.log';
export const MIGRATION_BACKUP_ROOT = '/var/backups/open5gs-nms';
/**
 * Left by `migrate-host.sh rollback` (by hand or from auto-migrate.sh). A
 * rollback done by hand puts the host back on stock but leaves the job record
 * saying done, and stack.json gone reads exactly like a host that was never
 * migrated, so without this the next backend start (an `up -d`, a reboot)
 * would quietly migrate the host again.
 */
export const MIGRATION_ROLLBACK_MARKER = `${MIGRATION_STATE_DIR}/rolled-back`;

export interface AutoMigrateDeps {
  /** Run a short command on the host (nsenter, safe timeouts). */
  exec(cmd: string, args: string[], timeoutMs?: number): Promise<CommandResult>;
  /** Read a host file (absolute host path); null when absent. */
  readHostFile(path: string): string | null;
  /** The last lines of a host file; [] when absent. */
  tailHostFile(path: string, lines: number): string[];
  /** Write a host file atomically (absolute host path). */
  writeHostFile(path: string, content: string): void;
  hostExists(path: string): boolean;
  repoDir(): string | null;
  readStack(): StackState;
  hasImsConfig(): boolean;
  deployIms(): Promise<{ warnings: string[] }>;
  hasVowifiConfig(): boolean;
  deployVowifi(): Promise<void>;
  /** Resolves when nothing else that writes core binaries is running (the MME patcher). */
  beforeCutover(): Promise<void>;
  sleep(ms: number): Promise<void>;
  coreStackEnv: string | undefined;
  pinsKey: string;
}

export interface MigrationStatus {
  enabled: boolean;
  reason?: string;
  running: boolean;
  unitActive: boolean;
  job: MigrationJob | null;
  log: string[];
}

const POLL_MS = 15_000;
const UNIT_SETTLE_MS = 90_000;
const MAX_STEPS = 25;

export class EasycoreAutoMigrator {
  private running = false;
  private lastReason: string | undefined;

  constructor(private readonly deps: AutoMigrateDeps, private readonly logger: pino.Logger) {}

  /** Fire-and-forget entry point. Refuses while a run is already in progress. */
  start(opts: { force?: boolean } = {}): { started: boolean; reason?: string } {
    const setting = parseCoreStackSetting(this.deps.coreStackEnv);
    if (setting.kind !== 'easycore') {
      this.lastReason = setting.kind === 'legacy'
        ? 'CORE_STACK=legacy: automatic migration to EasyCore is switched off'
        : `CORE_STACK=${setting.value} is neither easycore nor legacy`;
      return { started: false, reason: this.lastReason };
    }
    if (this.running) return { started: false, reason: 'a migration run is already in progress in this backend' };
    this.running = true;
    void this.run(Boolean(opts.force))
      .catch((err: unknown) => {
        this.logger.error({ err }, 'EasyCore auto-migration: run aborted');
        this.lastReason = `run aborted: ${err instanceof Error ? err.message : String(err)}`;
      })
      .finally(() => { this.running = false; });
    return { started: true };
  }

  isRunning(): boolean { return this.running; }

  async status(logLines = 80): Promise<MigrationStatus> {
    const setting = parseCoreStackSetting(this.deps.coreStackEnv);
    return {
      enabled: setting.kind === 'easycore',
      reason: this.lastReason,
      running: this.running,
      unitActive: await this.unitActive(),
      job: this.readJob(),
      log: this.deps.tailHostFile(MIGRATION_LOG, logLines),
    };
  }

  // ── the loop ────────────────────────────────────────────────────────────

  /** Exposed for tests: one full run, awaited. */
  async run(force: boolean): Promise<void> {
    let forced = force;
    // The opt-out is checked before the host is even asked anything.
    const setting = parseCoreStackSetting(this.deps.coreStackEnv);
    if (setting.kind !== 'easycore') {
      this.lastReason = setting.kind === 'legacy'
        ? 'CORE_STACK=legacy: automatic migration to EasyCore is switched off'
        : `CORE_STACK=${setting.value} is neither easycore nor legacy`;
      return;
    }
    for (let n = 0; n < MAX_STEPS; n++) {
      const stack = this.deps.readStack();
      const unitActive = await this.unitActive();
      const job = unitActive ? this.readJob() : await this.absorbRollbackMarker(this.readJob(), stack.stack);
      const script = job ? PHASE_SCRIPT[job.phase] : undefined;
      const decision = decideNextStep({
        setting: parseCoreStackSetting(this.deps.coreStackEnv),
        stack: stack.stack,
        corePresent: this.deps.hostExists('/usr/bin/open5gs-nrfd'),
        job,
        unitActive,
        phaseExit: script ? this.readExit(script) : null,
        cutoverStopped: this.deps.hostExists(`${MIGRATION_STATE_DIR}/cutover.backup-dir`),
        pinsKey: this.deps.pinsKey,
        force: forced,
      });
      forced = false;
      this.logger.info({ decision: decision.kind, phase: job?.phase }, 'EasyCore auto-migration: next step');

      switch (decision.kind) {
        case 'none':
          this.lastReason = decision.reason;
          return;
        case 'wait':
          await this.waitForUnit();
          continue;
        case 'stage':
          if (!(await this.startStaging(job))) return;
          continue;
        case 'cutover':
          await this.deps.beforeCutover();
          if (!(await this.launch(job!, 'cutover', [job!.backupDir!]))) return;
          continue;
        case 'deploy':
          await this.deploy(job!);
          continue;
        case 'rollback': {
          const j = { ...job!, ...(decision.failure ? { failure: decision.failure } : {}) };
          if (!(await this.launch(j, 'rolling-back', [this.backupDirOf(j, stack)]))) return;
          continue;
        }
        case 'cleanup': {
          const base: MigrationJob = job ?? this.newJob('auto');
          const dir = this.backupDirOf(base, stack);
          if (!(await this.launch({ ...base, backupDir: dir }, 'cleanup', [dir]))) return;
          continue;
        }
        case 'done':
          this.save({ ...job!, phase: 'done', finishedAt: new Date().toISOString(),
            cleanup: { ok: decision.cleanup.ok, at: new Date().toISOString(), ...(decision.cleanup.message ? { message: decision.cleanup.message } : {}) } });
          this.lastReason = undefined;
          return;
        case 'fail':
          this.save({ ...job!, phase: 'failed', failure: decision.failure, finishedAt: new Date().toISOString() });
          this.logger.error({ failure: decision.failure }, 'EasyCore auto-migration failed');
          return;
        case 'rolled-back': {
          const failure: MigrationFailure = job?.failure
            ? { ...job.failure, rolledBack: decision.ok }
            : { phase: 'rollback', message: 'rolled back', at: new Date().toISOString(), rolledBack: decision.ok };
          if (!decision.ok) {
            failure.phase = 'rollback';
            failure.message = `${failure.message}; the rollback did not bring every NF back — see the migration log`;
          }
          this.save({ ...job!, phase: 'failed', failure, finishedAt: new Date().toISOString() });
          this.logger.error({ failure }, 'EasyCore auto-migration rolled back');
          return;
        }
      }
    }
    this.logger.error('EasyCore auto-migration: step budget exhausted');
  }

  /**
   * A rollback marker on a host no migration phase is resolving: record a
   * by-hand rollback as a failed job for the pins it ran, so the same release
   * does not migrate it again by itself. The automatic rollbacks (cutover
   * exit 20, a failed deploy) resolve their own job; for those the marker is
   * only cleared.
   */
  private async absorbRollbackMarker(job: MigrationJob | null, stack: StackState['stack']): Promise<MigrationJob | null> {
    if (!this.deps.hostExists(MIGRATION_ROLLBACK_MARKER)) return job;
    if (job && ['staging', 'cutover', 'rolling-back'].includes(job.phase)) return job;
    let out = job;
    if (stack === 'legacy' && job?.phase !== 'failed') {
      const at = new Date().toISOString();
      out = {
        ...(job ?? this.newJob('manual')),
        phase: 'failed',
        finishedAt: at,
        failure: {
          phase: 'rollback', rolledBack: true, manual: true, at,
          message: 'rolled back to the stock core by hand (migrate-host.sh rollback)',
        },
      };
      this.save(out);
      this.logger.warn('EasyCore auto-migration: the host was rolled back by hand; not migrating it again automatically for this release');
    }
    await this.deps.exec('rm', ['-f', MIGRATION_ROLLBACK_MARKER]);
    return out;
  }

  // ── steps ───────────────────────────────────────────────────────────────

  private async startStaging(prev: MigrationJob | null): Promise<boolean> {
    const repo = this.deps.repoDir();
    if (!repo) {
      this.lastReason = 'cannot find the open5gs-nms checkout on the host (the compose working_dir label)';
      return false;
    }
    // A cheap health check before 15+ minutes of building: the cutover's own
    // pre-flight (all 17 NFs active, 5 GB free) would refuse anyway.
    const pre = await this.deps.exec('bash', [`${repo}/backup-restore/easycore/migrate-host.sh`, 'preflight'], 60_000);
    const samePins = prev?.pinsKey === this.deps.pinsKey;
    const base: MigrationJob = {
      ...(prev && samePins ? prev : this.newJob(prev?.trigger ?? 'auto')),
      stagingAttempts: samePins && prev ? prev.stagingAttempts : 0,
    };
    // A retry reuses the job for the same pins (its staging-attempt count),
    // but not the last attempt's outcome: a stale cleanup/finishedAt made a
    // running retry read as finished and cleaned up.
    delete base.failure;
    delete base.waitingReason;
    delete base.cleanup;
    delete base.finishedAt;
    if (pre.exitCode !== 0) {
      const reason = (pre.stdout + pre.stderr).trim().split('\n').slice(-4).join('; ');
      this.save({ ...base, phase: 'waiting', waitingReason: `pre-flight: ${reason}` });
      this.lastReason = 'the host did not pass the pre-flight; checked again on the next backend start';
      return false;
    }
    const det = await this.deps.exec('bash', [`${repo}/backup-restore/easycore/auto-migrate.sh`, 'detect'], 30_000);
    if (det.exitCode !== 0) {
      this.lastReason = `auto-migrate.sh detect failed: ${det.stderr.trim()}`;
      return false;
    }
    const d = parseDetect(det.stdout);
    const ts = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
    const job: MigrationJob = {
      ...base,
      stagingAttempts: base.stagingAttempts + 1,
      components: { kamailio: d.kamailio, pyhss: d.pyhss, vowifi: d.vowifi },
      backupDir: `${MIGRATION_BACKUP_ROOT}/easycore-auto-${ts}`,
      startedAt: new Date().toISOString(),
    };
    return this.launch(job, 'staging', []);
  }

  /** Run one script phase as the migration unit and wait for it to end. */
  private async launch(job: MigrationJob, phase: MigrationPhase, args: string[]): Promise<boolean> {
    const script = PHASE_SCRIPT[phase] as ScriptPhase;
    const repo = this.deps.repoDir();
    if (!repo) {
      this.lastReason = 'cannot find the open5gs-nms checkout on the host (the compose working_dir label)';
      return false;
    }
    // Persist the phase BEFORE starting it, so a backend restart from here on
    // resolves this phase's outcome rather than starting a new one.
    this.save({ ...job, phase });
    await this.deps.exec('rm', ['-f', `${MIGRATION_STATE_DIR}/${script}.exit`]);
    if (phase === 'cutover') await this.deps.exec('rm', ['-f', `${MIGRATION_STATE_DIR}/cutover.backup-dir`]);
    await this.deps.exec('install', ['-d', '-m', '0755', MIGRATION_STATE_DIR, '/var/log/open5gs-nms', MIGRATION_BACKUP_ROOT]);
    await this.deps.exec('systemctl', ['reset-failed', MIGRATION_UNIT]);
    const r = await this.deps.exec('systemd-run', [
      `--unit=${MIGRATION_UNIT}`, '--collect',
      `--description=open5gs-nms EasyCore migration (${script})`,
      `--property=StandardOutput=append:${MIGRATION_LOG}`,
      `--property=StandardError=append:${MIGRATION_LOG}`,
      '--setenv=HOME=/root',
      '--', '/bin/bash', `${repo}/backup-restore/easycore/auto-migrate.sh`, script, ...args,
    ], 30_000);
    if (r.exitCode !== 0) {
      // Most likely the unit already exists: someone else started a phase.
      this.logger.warn({ stderr: r.stderr }, 'EasyCore auto-migration: systemd-run refused');
      if (await this.unitActive()) { await this.waitForUnit(); return true; }
      this.lastReason = `could not start the migration unit: ${r.stderr.trim()}`;
      return false;
    }
    this.logger.info({ phase, script }, 'EasyCore auto-migration: phase started');
    await this.waitForUnit();
    return true;
  }

  private async deploy(job: MigrationJob): Promise<void> {
    this.save({ ...job, phase: 'deploying' });
    const warnings: string[] = [...(job.warnings ?? [])];
    try {
      if (job.components?.kamailio) {
        if (this.deps.hasImsConfig()) {
          const r = await this.deps.deployIms();
          warnings.push(...r.warnings.map(w => `IMS: ${w}`));
        } else {
          warnings.push('IMS is installed but has no saved configuration; press Configure on the IMS page');
        }
      }
      if (job.components?.vowifi) {
        if (this.deps.hasVowifiConfig()) await this.deps.deployVowifi();
        else warnings.push('VoWiFi is installed but has no saved configuration; press Configure on the VoWiFi page');
      }
      // Everything that ran before the cutover must run after it.
      const baseline = job.backupDir ? this.deps.readHostFile(`${job.backupDir}/baseline.txt`) : null;
      const expected = baseline ? activeUnitsFromBaseline(baseline) : [];
      const down = await this.unitsNotActive(expected);
      if (down.length) throw new Error(`not running after the deploy: ${down.join(', ')}`);
      // Hand over to the loop: a 'cleanup' job with no exit status yet is
      // launched by the next decision. A stale status from an earlier run
      // must not be read as this one's.
      await this.deps.exec('rm', ['-f', `${MIGRATION_STATE_DIR}/remove-stock.exit`]);
      this.save({ ...job, phase: 'cleanup', warnings });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error({ err }, 'EasyCore auto-migration: deploy failed, rolling back');
      const failure: MigrationFailure = { phase: 'deploy', message: `deploying the EasyCore IMS/VoWiFi configuration failed: ${message}`, at: new Date().toISOString() };
      const j: MigrationJob = { ...job, warnings, failure };
      await this.launch(j, 'rolling-back', [this.backupDirOf(j, this.deps.readStack())]);
    }
  }

  // ── helpers ─────────────────────────────────────────────────────────────

  private async unitsNotActive(units: string[]): Promise<string[]> {
    let down = units;
    for (let waited = 0; ; waited += 10_000) {
      const still: string[] = [];
      for (const u of down) {
        const r = await this.deps.exec('systemctl', ['is-active', u]);
        if (r.stdout.trim() !== 'active') still.push(u);
      }
      down = still;
      if (!down.length || waited >= UNIT_SETTLE_MS) return down;
      await this.deps.sleep(10_000);
    }
  }

  private async unitActive(): Promise<boolean> {
    const r = await this.deps.exec('systemctl', ['is-active', MIGRATION_UNIT]);
    return ['active', 'activating', 'deactivating', 'reloading'].includes(r.stdout.trim());
  }

  private async waitForUnit(): Promise<void> {
    while (await this.unitActive()) await this.deps.sleep(POLL_MS);
  }

  private readExit(script: ScriptPhase): number | null {
    const t = this.deps.readHostFile(`${MIGRATION_STATE_DIR}/${script}.exit`);
    if (t === null) return null;
    const n = Number.parseInt(t.trim(), 10);
    return Number.isFinite(n) ? n : null;
  }

  private backupDirOf(job: MigrationJob, stack: StackState): string {
    if (job.backupDir) return job.backupDir;
    if (stack.backupDir && /^\/[\w./-]+$/.test(stack.backupDir)) return stack.backupDir;
    const ts = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
    return `${MIGRATION_BACKUP_ROOT}/easycore-cleanup-${ts}`;
  }

  private newJob(trigger: 'auto' | 'manual'): MigrationJob {
    const at = new Date().toISOString();
    return { phase: 'staging', pinsKey: this.deps.pinsKey, trigger, startedAt: at, updatedAt: at, stagingAttempts: 0 };
  }

  private readJob(): MigrationJob | null {
    return parseJob(this.deps.readHostFile(MIGRATION_JOB_FILE));
  }

  private save(job: MigrationJob): void {
    this.deps.writeHostFile(MIGRATION_JOB_FILE, JSON.stringify({ ...job, updatedAt: new Date().toISOString() }, null, 2) + '\n');
  }
}
