// The automatic legacy -> EasyCore migration: its persisted job record and
// the one decision that drives it. Pure, so every branch is unit-testable
// without a host; the orchestrator
// (application/use-cases/easycore/easycore-auto-migrate.ts) gathers the facts,
// asks decideNextStep(), does what it says, and asks again.
//
// The decision is re-derived from persisted facts after every step (the job
// record, the host's stack.json, whether the migration unit is still running
// and the exit status the last phase left behind), never from in-memory
// progress. That is what makes a backend restart at any point safe: the next
// backend picks up exactly where the last one stopped watching.
import type { StackName } from './easycore-stack';

export type MigrationPhase =
  | 'staging'       // building + verifying the stages; nothing live touched
  | 'cutover'       // backup, stack stopped, core/IMS/ePDG swapped, stack.json written
  | 'deploying'     // NMS renders and deploys the EasyCore IMS/VoWiFi configuration
  | 'rolling-back'  // migrate-host.sh rollback after a failed deploy or interrupted cutover
  | 'cleanup'       // unregister the stock packages, sweep stock leftovers
  | 'waiting'       // the host was not healthy enough to start; re-checked on next start
  | 'failed'
  | 'done';

/** Script phases of backup-restore/easycore/auto-migrate.sh. */
export type ScriptPhase = 'stage' | 'cutover' | 'rollback' | 'remove-stock';

export const PHASE_SCRIPT: Partial<Record<MigrationPhase, ScriptPhase>> = {
  staging: 'stage',
  cutover: 'cutover',
  'rolling-back': 'rollback',
  cleanup: 'remove-stock',
};

export interface MigrationFailure {
  phase: 'preflight' | 'staging' | 'cutover' | 'deploy' | 'rollback';
  message: string;
  at: string;
  /** The host was put back on its legacy core. */
  rolledBack?: boolean;
  /** Put back by an operator running migrate-host.sh rollback, not by the migration. */
  manual?: boolean;
}

export interface MigrationComponents {
  kamailio: boolean;
  pyhss: boolean;
  vowifi: boolean;
}

export interface MigrationJob {
  phase: MigrationPhase;
  /** Pins the migration builds; a new release (new pins) resets the retry policy. */
  pinsKey: string;
  trigger: 'auto' | 'manual';
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  backupDir?: string;
  components?: MigrationComponents;
  stagingAttempts: number;
  failure?: MigrationFailure;
  /** Why the host is 'waiting' (pre-flight refused). */
  waitingReason?: string;
  /** Outcome of the last stock-package cleanup. */
  cleanup?: { ok: boolean; at: string; message?: string };
  warnings?: string[];
}

/** Automatic staging retries for one set of pins before it needs a manual start. */
export const MAX_STAGING_ATTEMPTS = 3;

export type CoreStackSetting =
  | { kind: 'easycore' }
  | { kind: 'legacy' }
  | { kind: 'invalid'; value: string };

/**
 * CORE_STACK from the backend's environment (docker-compose passes it from
 * .env). Unset means easycore, the default for every host; `legacy` switches
 * automatic migration off entirely. Anything else is refused rather than
 * guessed, so a typo can never start a migration.
 */
export function parseCoreStackSetting(value: string | undefined): CoreStackSetting {
  const v = (value ?? '').trim().toLowerCase();
  if (v === '' || v === 'easycore') return { kind: 'easycore' };
  if (v === 'legacy') return { kind: 'legacy' };
  return { kind: 'invalid', value: value ?? '' };
}

export interface DecisionInput {
  setting: CoreStackSetting;
  stack: StackName;
  /** /usr/bin/open5gs-nrfd exists on the host. */
  corePresent: boolean;
  job: MigrationJob | null;
  /** The open5gs-nms-easycore-migrate unit is running a phase right now. */
  unitActive: boolean;
  /** Exit status the job's current script phase left behind; null when it left none. */
  phaseExit: number | null;
  /** The cutover got as far as stopping the stack (its marker file exists). */
  cutoverStopped: boolean;
  pinsKey: string;
  /** An operator asked for this run (POST /api/easycore/migration/start). */
  force: boolean;
}

export type Decision =
  | { kind: 'none'; reason: string }
  | { kind: 'wait' }
  | { kind: 'stage' }
  | { kind: 'cutover' }
  | { kind: 'deploy' }
  | { kind: 'rollback'; failure: MigrationFailure | null }
  | { kind: 'cleanup' }
  | { kind: 'done'; cleanup: { ok: boolean; message?: string } }
  | { kind: 'fail'; failure: MigrationFailure }
  | { kind: 'rolled-back'; ok: boolean };

const now = (): string => new Date().toISOString();

/**
 * The next step. Order matters: the opt-out is absolute, a running unit is
 * never second-guessed, a phase that ended is resolved before anything new
 * starts, and an outage-causing step is never retried automatically for the
 * same pins once it has failed.
 */
export function decideNextStep(i: DecisionInput): Decision {
  if (i.setting.kind === 'legacy') {
    return { kind: 'none', reason: 'CORE_STACK=legacy: automatic migration to EasyCore is switched off' };
  }
  if (i.setting.kind === 'invalid') {
    return { kind: 'none', reason: `CORE_STACK=${i.setting.value} is neither easycore nor legacy; nothing is done until it is fixed` };
  }
  if (i.unitActive) return { kind: 'wait' };

  const job = i.job;
  switch (job?.phase) {
    case 'staging':
      if (i.phaseExit === 0) return { kind: 'cutover' };
      if (i.phaseExit === null) {
        // Interrupted (a host reboot): staging touches nothing live, so it
        // simply starts again, within the attempt budget.
        if (job.stagingAttempts >= MAX_STAGING_ATTEMPTS) {
          return { kind: 'fail', failure: { phase: 'staging', message: 'staging was interrupted too many times', at: now() } };
        }
        return { kind: 'stage' };
      }
      return { kind: 'fail', failure: { phase: 'staging', message: `building the EasyCore stages failed (exit ${i.phaseExit}); the host is unchanged`, at: now() } };

    case 'cutover':
      if (i.phaseExit === 0) return { kind: 'deploy' };
      if (i.phaseExit === 10) {
        return { kind: 'fail', failure: { phase: 'preflight', message: 'the cutover refused to start (a stage was missing or the pre-flight failed); nothing was stopped', at: now() } };
      }
      if (i.phaseExit === 20) {
        return { kind: 'fail', failure: { phase: 'cutover', message: 'the cutover failed and was rolled back; the host runs its legacy core', at: now(), rolledBack: true } };
      }
      if (i.phaseExit !== null) {
        return { kind: 'fail', failure: { phase: 'rollback', message: `the cutover failed and its rollback did not restore every NF (exit ${i.phaseExit}); see the migration log and the backup directory`, at: now(), rolledBack: false } };
      }
      // No exit status: the cutover was interrupted. stack.json is written
      // last, so easycore means it had in fact finished.
      if (i.stack === 'easycore') return { kind: 'deploy' };
      if (i.cutoverStopped) {
        return { kind: 'rollback', failure: { phase: 'cutover', message: 'the cutover was interrupted after the stack was stopped', at: now() } };
      }
      return { kind: 'fail', failure: { phase: 'preflight', message: 'the cutover was interrupted before anything was stopped', at: now() } };

    case 'deploying':
      if (i.stack === 'easycore') return { kind: 'deploy' };
      return { kind: 'none', reason: 'the host is no longer marked EasyCore (rolled back by hand?); nothing to deploy' };

    case 'rolling-back':
      if (i.phaseExit === 0) return { kind: 'rolled-back', ok: true };
      if (i.phaseExit === null && i.stack === 'easycore') {
        // Interrupted before the rollback removed stack.json: run it again.
        return { kind: 'rollback', failure: job.failure ?? null };
      }
      return { kind: 'rolled-back', ok: false };

    case 'cleanup':
      if (i.phaseExit === 0) return { kind: 'done', cleanup: { ok: true } };
      if (i.phaseExit === null) return { kind: 'cleanup' };
      return { kind: 'done', cleanup: { ok: false, message: `removing the stock Open5GS packages failed (exit ${i.phaseExit}); EasyCore keeps running and the packages stay held and diverted` } };

    default:
      break;
  }

  // Nothing in flight. An EasyCore host only ever gets the stock cleanup,
  // which is idempotent and never restarts anything.
  if (i.stack === 'easycore') return { kind: 'cleanup' };
  if (!i.corePresent) return { kind: 'none', reason: 'no Open5GS core is installed on this host' };

  if (job?.phase === 'failed' && job.pinsKey === i.pinsKey && !i.force) {
    const f = job.failure;
    if (f?.manual) {
      return { kind: 'none', reason: 'this host was rolled back to the stock core by hand and is not migrated again automatically for this release; start the migration from the API to retry, or set CORE_STACK=legacy to stay on stock' };
    }
    if (f && (f.phase === 'cutover' || f.phase === 'deploy' || f.phase === 'rollback')) {
      return { kind: 'none', reason: 'the last migration attempt failed during the cutover and is not retried automatically; start it again from the API once the cause is fixed' };
    }
    if ((f?.phase === 'staging' || f?.phase === 'preflight') && job.stagingAttempts >= MAX_STAGING_ATTEMPTS) {
      return { kind: 'none', reason: `the migration has failed before the cutover ${job.stagingAttempts} times; start it again from the API once the cause is fixed` };
    }
  }
  return { kind: 'stage' };
}

/** Pure: the units a baseline (migrate-host.sh baseline) recorded as active. */
export function activeUnitsFromBaseline(text: string): string[] {
  const out: string[] = [];
  let inUnits = false;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('## ')) { inUnits = line === '## units'; continue; }
    if (!inUnits || !line) continue;
    const [unit, state] = line.split(/\s+/);
    if (unit && state === 'active' && unit !== 'frr') out.push(unit);
  }
  return out;
}

/** Pure: `auto-migrate.sh detect` output. */
export function parseDetect(text: string): { stack: StackName; core: boolean } & MigrationComponents {
  const kv: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const eq = line.indexOf('=');
    if (eq > 0) kv[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return {
    stack: kv.stack === 'easycore' ? 'easycore' : 'legacy',
    core: kv.core === '1',
    kamailio: kv.kamailio === '1',
    pyhss: kv.pyhss === '1',
    vowifi: kv.vowifi === '1',
  };
}

/** Pure: parse the persisted job; anything malformed reads as no job. */
export function parseJob(text: string | null): MigrationJob | null {
  if (!text) return null;
  try {
    const j = JSON.parse(text) as Partial<MigrationJob>;
    if (!j || typeof j !== 'object' || typeof j.phase !== 'string' || typeof j.pinsKey !== 'string') return null;
    return { stagingAttempts: 0, trigger: 'auto', startedAt: '', updatedAt: '', ...j } as MigrationJob;
  } catch {
    return null;
  }
}
