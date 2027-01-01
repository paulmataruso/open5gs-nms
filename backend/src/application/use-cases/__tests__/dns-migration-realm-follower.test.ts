import pino from 'pino';
import { DnsMigrationUseCase, DnsMigrationPlan, RealmFollowerOutcome } from '../dns-migration-usecase';
import type { IHostExecutor } from '../../../domain/interfaces/host-executor';
import type { IConfigRepository } from '../../../domain/interfaces/config-repository';
import type { IAuditLogger } from '../../../domain/interfaces/audit-logger';

/**
 * A module that follows SMF's Diameter realm (SigScale OCS) failing to
 * follow it must fail the phase.
 *
 * Observed live on a fresh host: PLMN migration Phase B returned
 * success:true with "SigScale OCS re-align FAILED (...)" as one line of its
 * details, so the wizard showed a green tick over a charging realm that had
 * not moved. The core mesh change is already applied by then, so the phase
 * still runs to the end — it just has to say it did not fully succeed.
 */
const EMPTY_PLAN = {
  mcc: '001', mnc: '01', sgcDomain: 's', epcDomain: 'e',
  dnsEntries: [], freeDiameterChanges: [],
} as unknown as DnsMigrationPlan;

function makeUseCase(outcome: RealmFollowerOutcome): { uc: DnsMigrationUseCase; audit: jest.Mock } {
  const ok = { stdout: '', stderr: '', exitCode: 0 };
  const host: Partial<IHostExecutor> = {
    restartService: jest.fn().mockResolvedValue(ok),
    executeCommand: jest.fn().mockResolvedValue(ok),
    // Only the backup directory itself exists, so rollback skips every
    // per-file restore and goes straight to the restarts and the followers.
    fileExists: jest.fn((p: string) => Promise.resolve(p.endsWith('/123'))),
    copyFile: jest.fn().mockResolvedValue(undefined),
  };
  const repo: Partial<IConfigRepository> = { restoreBackup: jest.fn().mockResolvedValue(undefined) };
  const audit = jest.fn().mockResolvedValue(undefined);
  const uc = new DnsMigrationUseCase(
    host as IHostExecutor, repo as IConfigRepository, { log: audit } as unknown as IAuditLogger,
    pino({ level: 'silent' }), () => Promise.resolve(outcome),
  );
  return { uc, audit };
}

describe('Phase B and rollback fail when a realm follower fails', () => {
  const failed: RealmFollowerOutcome = {
    notes: ['SigScale OCS re-align FAILED (smfd down)'],
    failures: ['SigScale OCS re-align FAILED (smfd down)'],
  };

  it('Phase B reports failure, names the follower, and still keeps the log', async () => {
    const { uc, audit } = makeUseCase(failed);
    const r = await uc.applyPhaseB(EMPTY_PLAN);
    expect(r.success).toBe(false);
    expect(r.error).toContain('SigScale OCS re-align FAILED');
    expect(r.details).toContain('SigScale OCS re-align FAILED (smfd down)');
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'dns_migration_phase_b', success: false }));
  });

  it('Phase B still succeeds when the followers only have notes', async () => {
    const { uc } = makeUseCase({ notes: ['SigScale OCS re-aligned to SMF\'s realm: a -> b'], failures: [] });
    const r = await uc.applyPhaseB(EMPTY_PLAN);
    expect(r.success).toBe(true);
    expect(r.details.join(' ')).toContain('re-aligned');
  });

  it('rollback reports failure the same way', async () => {
    const { uc } = makeUseCase(failed);
    const r = await uc.rollbackMigration('123');
    expect(r.success).toBe(false);
    expect(r.error).toContain('SigScale OCS re-align FAILED');
  });
});
