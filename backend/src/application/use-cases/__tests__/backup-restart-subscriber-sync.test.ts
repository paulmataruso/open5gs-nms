// A subscribers-only restore must push the restored subscribers into every
// configured module and re-provision the charging plans. It used to stop at
// MongoDB: PyHSS/OsmoHLR stayed empty and the restored charging plans pointed
// at OCS offers the new host had never created, so every 4G PDN failed Gy
// with 5030 (found restoring a production backup onto a fresh VM).

jest.mock('../../../interfaces/rest/ims-controller', () => ({
  readCurrentImsConfig: jest.fn(), configureIms: jest.fn(),
  syncImsSubscribers: jest.fn(() => Promise.resolve({ synced: 10 })),
}));
jest.mock('../../../interfaces/rest/sms-controller', () => ({
  readCurrentSmsConfig: jest.fn(() => ({ mcc: '001' })), configureSms: jest.fn(),
  syncHlrSubscribers: jest.fn(() => Promise.resolve({ synced: 10 })),
  getMscMnccMode: jest.fn(), setMscMnccMode: jest.fn(),
}));
jest.mock('../../../interfaces/rest/mms-controller', () => ({
  readMmsState: jest.fn(), configureMms: jest.fn(),
  syncMmsSubscribers: jest.fn(() => Promise.resolve({ synced: 0 })),
}));
jest.mock('../../../interfaces/rest/ocs-controller', () => ({
  configureOcs: jest.fn(),
  readState: jest.fn(() => ({})),
  syncOcsSubscribersIfConfigured: jest.fn(() => Promise.resolve({ subscriberSyncWarning: 'no default offer' })),
}));
jest.mock('../../../interfaces/rest/charging-plans-controller', () => ({
  resyncChargingPlanAssignments: jest.fn(() => Promise.resolve({ plans: 2, provisioned: 2, provisionFailed: 0, assigned: 13, failed: 0, conflicted: 0, conflictedImsis: [] })),
}));

jest.mock('fs', () => {
  const actual = jest.requireActual<typeof import('fs')>('fs');
  const mockConfigured = new Set(['/proc/1/root/etc/open5gs/.ims-config.json', '/proc/1/root/etc/open5gs/.ocs-config.json']);
  return {
    ...actual,
    existsSync: (p: import('fs').PathLike): boolean =>
      String(p).startsWith('/proc/1/root/') ? mockConfigured.has(String(p)) : actual.existsSync(p),
  };
});

import { BackupRestartUseCase } from '../backup-restart-usecase';
import { syncImsSubscribers } from '../../../interfaces/rest/ims-controller';
import { syncHlrSubscribers } from '../../../interfaces/rest/sms-controller';
import { syncMmsSubscribers } from '../../../interfaces/rest/mms-controller';
import { resyncChargingPlanAssignments } from '../../../interfaces/rest/charging-plans-controller';


function makeUseCase(): BackupRestartUseCase {
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const audit = { log: jest.fn(() => Promise.resolve(undefined)) };
  return new BackupRestartUseCase(
    {} as never, {} as never, 'mongodb://x', logger as never, audit as never, {} as never,
  );
}

async function runAndWait(uc: BackupRestartUseCase, categories: string[]): Promise<ReturnType<BackupRestartUseCase['getRunState']>> {
  uc.startRestart(categories as never, 'test');
  for (let i = 0; i < 100 && uc.getRunState().status === 'running'; i++) await new Promise(r => setTimeout(r, 5));
  return uc.getRunState();
}

describe('subscribers-only restore', () => {
  beforeEach(() => { jest.clearAllMocks(); });

  it('syncs every configured module and re-provisions the charging plans', async () => {
    const state = await runAndWait(makeUseCase(), ['subscribers']);
    expect(state.status).toBe('complete');
    expect(syncImsSubscribers).toHaveBeenCalledTimes(1);
    expect(syncHlrSubscribers).toHaveBeenCalledTimes(1);
    expect(resyncChargingPlanAssignments).toHaveBeenCalledTimes(1);
    // MMS is not configured in this fixture: skipped, not failed, not called.
    expect(syncMmsSubscribers).not.toHaveBeenCalled();
    const byStep = Object.fromEntries(state.results.map(r => [r.step, r]));
    expect(byStep['ims-subscribers']).toMatchObject({ success: true, skipped: false });
    expect(byStep['sms-subscribers']).toMatchObject({ success: true, skipped: false });
    expect(byStep['ocs-subscribers']).toMatchObject({ success: true, skipped: false });
    expect(byStep['mms-subscribers']).toMatchObject({ skipped: true });
  });

  it('reports a failed charging-plan link as a failed step', async () => {
    (resyncChargingPlanAssignments as jest.Mock).mockResolvedValueOnce({ plans: 1, provisioned: 0, provisionFailed: 1, assigned: 0, failed: 0, conflicted: 0, conflictedImsis: [] });
    const state = await runAndWait(makeUseCase(), ['subscribers']);
    expect(state.results.find(r => r.step === 'ocs-subscribers')).toMatchObject({ success: false });
  });

  it('does nothing extra when no subscribers were restored', async () => {
    await runAndWait(makeUseCase(), ['radio-backups']);
    expect(syncImsSubscribers).not.toHaveBeenCalled();
    expect(resyncChargingPlanAssignments).not.toHaveBeenCalled();
  });
});
