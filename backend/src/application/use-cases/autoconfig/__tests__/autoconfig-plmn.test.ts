// AUTOCONFIG_MCC/AUTOCONFIG_MNC: a fresh host lands on 999/70, so a run with a
// target PLMN must end on it, through the PLMN Migration use case, and only
// once DNS and the FQDN migration are confirmed.
import { readAutoconfigPlmn, plmnAlreadyApplied } from '../../../../domain/services/autoconfig-plmn';
import { AutoconfigOrchestrator } from '../autoconfig-orchestrator';

describe('readAutoconfigPlmn', () => {
  it('is unset when neither is given', () => {
    expect(readAutoconfigPlmn({})).toEqual({ kind: 'unset' });
  });
  it('keeps the MNC width exactly as written', () => {
    expect(readAutoconfigPlmn({ AUTOCONFIG_MCC: '001', AUTOCONFIG_MNC: '01' })).toEqual({ kind: 'set', mcc: '001', mnc: '01' });
    expect(readAutoconfigPlmn({ AUTOCONFIG_MCC: '310', AUTOCONFIG_MNC: '410' })).toEqual({ kind: 'set', mcc: '310', mnc: '410' });
  });
  it('rejects half a PLMN and malformed digits', () => {
    expect(readAutoconfigPlmn({ AUTOCONFIG_MCC: '001' }).kind).toBe('invalid');
    expect(readAutoconfigPlmn({ AUTOCONFIG_MCC: '01', AUTOCONFIG_MNC: '01' }).kind).toBe('invalid');
    expect(readAutoconfigPlmn({ AUTOCONFIG_MCC: '001', AUTOCONFIG_MNC: '1' }).kind).toBe('invalid');
    expect(readAutoconfigPlmn({ AUTOCONFIG_MCC: '001', AUTOCONFIG_MNC: '0a' }).kind).toBe('invalid');
  });
  it('treats 01 and 001 as different networks', () => {
    expect(plmnAlreadyApplied({ mcc: '001', mnc: '01' }, { mcc: '001', mnc: '01' })).toBe(true);
    expect(plmnAlreadyApplied({ mcc: '001', mnc: '001' }, { mcc: '001', mnc: '01' })).toBe(false);
  });
});

type Phase = { name: string; ok: boolean; detail?: string; skipped?: boolean };
type R = { phase: string; success: boolean; details: string[] };
const ok = (phase: string) => (): Promise<R> => Promise.resolve({ phase, success: true, details: [] });

type Built = { run: (ready: boolean) => Promise<void>; phase: () => Phase | undefined };
function build(env: Record<string, string>, mmeYaml: string, migration?: Record<string, jest.Mock>): Built {
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const host = { readFile: jest.fn(() => Promise.resolve(mmeYaml)) };
  const orch = new AutoconfigOrchestrator(
    {} as never, {} as never, {} as never, {} as never, host as never, 'mongodb://x',
    logger as never, { log: jest.fn() } as never, env, migration as never,
  );
  const o = orch as unknown as { applyTargetPlmn(ready: boolean): Promise<void>; state: { phases: Phase[] } };
  return { run: (ready: boolean) => o.applyTargetPlmn(ready), phase: () => o.state.phases.find(p => p.name === 'plmn') };
}

function migration(): Record<string, jest.Mock> & { ensureSeppServesLivePlmn: jest.Mock; applyPhaseD: jest.Mock } {
  return {
    computeMigrationPlan: jest.fn(() => Promise.resolve({ oldMcc: '999', oldMnc: '70' })),
    createMigrationBackup: jest.fn(() => Promise.resolve({})),
    applyPhaseA: jest.fn(ok('A')), applyPhaseB: jest.fn(ok('B')), applyPhaseC: jest.fn(ok('C')),
    applyPhaseD: jest.fn(ok('D')), applyPhaseE: jest.fn(ok('E')),
    ensureSeppServesLivePlmn: jest.fn((): Promise<string | null> => Promise.resolve(null)),
  };
}

const FRESH = 'mme:\n  gummei:\n    - plmn_id:\n        mcc: 999\n        mnc: 70\n';
const TARGET = { AUTOCONFIG_MCC: '001', AUTOCONFIG_MNC: '01' };

describe('the plmn phase', () => {
  it('backs up, then runs phases A to E in order, and reports the move', async () => {
    const m = migration();
    const t = build(TARGET, FRESH, m);
    await t.run(true);
    expect(m.computeMigrationPlan).toHaveBeenCalledWith('001', '01');
    expect(m.createMigrationBackup).toHaveBeenCalled();
    const order = ['applyPhaseA', 'applyPhaseB', 'applyPhaseC', 'applyPhaseD', 'applyPhaseE']
      .map(k => (m as Record<string, jest.Mock>)[k].mock.invocationCallOrder[0]);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(t.phase()).toMatchObject({ ok: true, skipped: false });
    expect(t.phase()!.detail).toContain('999/70 to 001/01');
  });

  it('stops at the first failed phase and fails the run', async () => {
    const m = migration();
    m.applyPhaseB.mockResolvedValueOnce({ phase: 'B', success: false, details: ['smf did not start'] });
    const t = build(TARGET, FRESH, m);
    await t.run(true);
    expect(m.applyPhaseC).not.toHaveBeenCalled();
    expect(t.phase()).toMatchObject({ ok: false });
    expect(t.phase()!.detail).toContain('smf did not start');
  });

  it('refuses to migrate without confirmed DNS and FQDNs', async () => {
    const m = migration();
    const t = build(TARGET, FRESH, m);
    await t.run(false);
    expect(m.createMigrationBackup).not.toHaveBeenCalled();
    expect(t.phase()).toMatchObject({ ok: false, skipped: true });
  });

  it('does nothing when unset or already applied', async () => {
    const m = migration();
    await build({}, FRESH, m).run(true);
    await build(TARGET, "mme:\n  gummei:\n    - plmn_id:\n        mcc: '001'\n        mnc: '01'\n", m).run(true);
    expect(m.computeMigrationPlan).not.toHaveBeenCalled();
  });

  it('fails on a malformed setting instead of guessing', async () => {
    const m = migration();
    const t = build({ AUTOCONFIG_MCC: '1', AUTOCONFIG_MNC: '01' }, FRESH, m);
    await t.run(true);
    expect(m.computeMigrationPlan).not.toHaveBeenCalled();
    expect(t.phase()).toMatchObject({ ok: false });
  });

  it('gives a fresh SEPP its home PLMN even when the PLMN does not change, and says so', async () => {
    const m = migration();
    m.ensureSeppServesLivePlmn.mockResolvedValueOnce('SEPP had a roaming peer but no serving PLMN: added 999/70');
    const t = build({}, FRESH, m);
    await t.run(true);
    expect(m.ensureSeppServesLivePlmn).toHaveBeenCalledTimes(1);
    expect(t.phase()).toMatchObject({ ok: true, skipped: false });
    expect(t.phase()!.detail).toContain('added 999/70');
  });

  it('fails the phase when the SEPP fix cannot be applied', async () => {
    const m = migration();
    m.ensureSeppServesLivePlmn.mockRejectedValueOnce(new Error('open5gs-seppd did not restart'));
    const t = build(TARGET, FRESH, m);
    await t.run(true);
    expect(t.phase()).toMatchObject({ ok: false });
  });
});
