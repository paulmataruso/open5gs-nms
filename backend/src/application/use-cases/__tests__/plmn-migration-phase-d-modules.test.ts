/**
 * Phase D must move every module that embeds the PLMN, and must not report
 * success over a module that failed.
 *
 * Observed live, fresh host, PLMN 999/70 -> 001/01: every phase returned
 * success, yet afterwards osmo-bsc.cfg still broadcast 999/70 (while osmo-msc
 * was on 001/01), the VectorCore SMSC kept `smsc.ims.mnc070.mcc999...` and
 * the SecGW kept `secgw.epc.mnc070.mcc999...`. Phase D never touched any of
 * the three.
 */
const ims = { configureIms: jest.fn(), readCurrentImsConfig: jest.fn() };
const sms = { configureSms: jest.fn(), readCurrentSmsConfig: jest.fn() };
class VowifiConfigureError extends Error {}
const vowifi = { configureVowifi: jest.fn(), loadState: jest.fn(), VowifiConfigureError };
const gsm = { configureGsm: jest.fn(), getGsmStaleness: jest.fn(), isGsmInstalled: jest.fn() };
const smsc = {
  configureVectorcoreSmsc: jest.fn(), isVectorcoreSmscConfigured: jest.fn(), readVectorcoreSmscImsDomain: jest.fn(),
};
const secgw = { configureSecgw: jest.fn(), loadState: jest.fn(), writeRadioConfFile: jest.fn() };
const ocs = { ocsIdentityDrift: jest.fn() };
jest.mock('../../../interfaces/rest/ims-controller', () => ims);
jest.mock('../../../interfaces/rest/sms-controller', () => sms);
jest.mock('../../../interfaces/rest/vowifi-controller', () => vowifi);
jest.mock('../../../interfaces/rest/gsm-controller', () => gsm);
jest.mock('../../../interfaces/rest/vectorcore-smsc-controller', () => smsc);
jest.mock('../../../interfaces/rest/secgw-controller', () => secgw);
jest.mock('../../../interfaces/rest/ocs-controller', () => ocs);
// Phase E's general cross-service pass needs a full set of NF configs; it is
// not what these tests are about.
jest.mock('../../../domain/services/cross-service-validator', () => ({
  CrossServiceValidator: class { validate(): { allIssues: never[] } { return { allIssues: [] }; } },
}));

import { PlmnMigrationUseCase, PlmnMigrationPlan } from '../plmn-migration-usecase';
import type { IHostExecutor } from '../../../domain/interfaces/host-executor';

const OLD_SECGW = 'secgw.epc.mnc070.mcc999.3gppnetwork.org';
const NEW_SECGW = 'secgw.epc.mnc001.mcc001.3gppnetwork.org';

const PLAN: PlmnMigrationPlan = {
  // Recomputed plans read mme.yaml, which Phase A already moved — so the plan's
  // own "old" equals the new one here, exactly as in production. The real old
  // PLMN comes from the state file.
  oldMcc: '001', oldMnc: '01', newMcc: '001', newMnc: '01',
  oldImsDomain: '', newImsDomain: '', oldPubDomain: '', newPubDomain: '',
  imsInstalled: false, smsConfigured: false, vowifiInstalled: false, warnings: [],
};

// The DNS use-case, as far as Phase D/E use it: superseded-zone cleanup.
const DNS = {
  removeSupersededZones: jest.fn().mockResolvedValue([]),
  pendingSupersededZones: jest.fn().mockResolvedValue([]),
};

function secgwState(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    configured: true, gatewayIp: '10.0.75.20', interfaceMode: 'dummy', poolCidr: '10.0.75.200/29',
    gatewayFqdn: OLD_SECGW, radios: [], ...overrides,
  };
}

function makeUseCase(): { uc: PlmnMigrationUseCase; host: { [k: string]: jest.Mock } } {
  const ok = { stdout: '', stderr: '', exitCode: 0 };
  const host = {
    readFile: jest.fn((p: string) => p.endsWith('state.json')
      ? Promise.resolve(JSON.stringify({ oldMcc: '999', oldMnc: '70', newMcc: '001', newMnc: '01' }))
      : Promise.reject(new Error(`absent: ${p}`))),
    restartService: jest.fn().mockResolvedValue(ok),
    executeCommand: jest.fn().mockResolvedValue(ok),
  };
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
  const uc = new PlmnMigrationUseCase(
    host as unknown as IHostExecutor, {} as never, DNS as never,
    { log: jest.fn().mockResolvedValue(undefined) } as never, logger as never,
  );
  return { uc, host };
}

beforeEach(() => {
  jest.clearAllMocks();
  ims.readCurrentImsConfig.mockReturnValue(null);
  sms.readCurrentSmsConfig.mockReturnValue(null);
  vowifi.loadState.mockReturnValue({ installStatus: 'none', configured: false });
  gsm.isGsmInstalled.mockReturnValue(false);
  gsm.getGsmStaleness.mockResolvedValue({ installedOnDisk: false, configured: false });
  smsc.isVectorcoreSmscConfigured.mockReturnValue(false);
  secgw.loadState.mockReturnValue({ configured: false, radios: [] });
  ocs.ocsIdentityDrift.mockReturnValue(null);
});

describe('Phase D — 2G GSM', () => {
  it('reconfigures a configured GSM module so osmo-bsc broadcasts the new PLMN', async () => {
    gsm.isGsmInstalled.mockReturnValue(true);
    gsm.getGsmStaleness.mockResolvedValue({ installedOnDisk: true, configured: true });
    gsm.configureGsm.mockResolvedValue({ eigrpApplied: null });
    const r = await makeUseCase().uc.applyPhaseD(PLAN);
    expect(gsm.configureGsm).toHaveBeenCalledTimes(1);
    expect(r.success).toBe(true);
    expect(r.details.join(' ')).toContain('2G GSM reconfigured');
  });

  it('runs after SMS, since osmo-bsc talks to the MSC SMS just moved', async () => {
    sms.readCurrentSmsConfig.mockReturnValue({ hlrBindIp: '127.0.0.1' });
    sms.configureSms.mockResolvedValue({ mcc: '001', mnc: '01', tac: 1 });
    gsm.isGsmInstalled.mockReturnValue(true);
    gsm.getGsmStaleness.mockResolvedValue({ installedOnDisk: true, configured: true });
    gsm.configureGsm.mockResolvedValue({ eigrpApplied: null });
    await makeUseCase().uc.applyPhaseD(PLAN);
    expect(sms.configureSms.mock.invocationCallOrder[0]).toBeLessThan(gsm.configureGsm.mock.invocationCallOrder[0]);
  });

  it('skips GSM with a note when it is not configured', async () => {
    const r = await makeUseCase().uc.applyPhaseD(PLAN);
    expect(gsm.configureGsm).not.toHaveBeenCalled();
    expect(r.details).toContain('2G GSM not configured on this host — skipped');
  });
});

describe('Phase D — VectorCore SMSC', () => {
  it('reconfigures the SMSC after IMS, so it picks up the new IMS domain', async () => {
    ims.readCurrentImsConfig.mockReturnValue({ mcc: '999', mnc: '70' });
    ims.configureIms.mockResolvedValue({ imsDomain: 'ims.mnc001.mcc001.3gppnetwork.org' });
    smsc.isVectorcoreSmscConfigured.mockReturnValue(true);
    smsc.configureVectorcoreSmsc.mockResolvedValue({ success: true, imsDomain: 'ims.mnc001.mcc001.3gppnetwork.org' });
    const r = await makeUseCase().uc.applyPhaseD(PLAN);
    expect(smsc.configureVectorcoreSmsc).toHaveBeenCalledTimes(1);
    expect(ims.configureIms.mock.invocationCallOrder[0]).toBeLessThan(smsc.configureVectorcoreSmsc.mock.invocationCallOrder[0]);
    expect(r.success).toBe(true);
  });

  it('a failed SMSC Configure fails the phase — it does not read as success', async () => {
    smsc.isVectorcoreSmscConfigured.mockReturnValue(true);
    smsc.configureVectorcoreSmsc.mockResolvedValue({ success: false, error: 'not installed' });
    const r = await makeUseCase().uc.applyPhaseD(PLAN);
    expect(r.success).toBe(false);
    expect(r.error).toContain('VectorCore SMSC FAILED: not installed');
  });
});

describe('Phase D — SecGW', () => {
  it('moves an identity derived from the OLD PLMN, rewriting radio tunnels but keeping revoked ones out', async () => {
    const radios = [{ id: 'r1', status: 'active' }, { id: 'r2', status: 'revoked' }];
    secgw.loadState
      .mockReturnValueOnce(secgwState({ radios }))
      .mockReturnValue(secgwState({ radios, gatewayFqdn: NEW_SECGW }));
    secgw.configureSecgw.mockResolvedValue({ success: true, gatewayFqdn: NEW_SECGW });
    const { uc, host } = makeUseCase();
    const r = await uc.applyPhaseD(PLAN);
    expect(secgw.configureSecgw).toHaveBeenCalledWith({ gatewayIp: '10.0.75.20', interfaceMode: 'dummy', poolCidr: '10.0.75.200/29' });
    expect(secgw.writeRadioConfFile).toHaveBeenCalledTimes(1);
    expect(secgw.writeRadioConfFile).toHaveBeenCalledWith({ id: 'r1', status: 'active' }, expect.anything());
    expect(host.executeCommand).toHaveBeenCalledWith('swanctl', ['--load-all'], 15000);
    expect(r.success).toBe(true);
    expect(r.details.join(' ')).toContain(`${OLD_SECGW} -> ${NEW_SECGW}`);
    expect(r.details.join(' ')).toMatch(/WARNING: 1 SecGW radio/);
  });

  it('leaves an identity the NMS did not derive from the old PLMN alone, with a warning', async () => {
    secgw.loadState.mockReturnValue(secgwState({ gatewayFqdn: 'secgw.example.net' }));
    const r = await makeUseCase().uc.applyPhaseD(PLAN);
    expect(secgw.configureSecgw).not.toHaveBeenCalled();
    expect(r.success).toBe(true);
    expect(r.details.join(' ')).toMatch(/WARNING: SecGW identity secgw\.example\.net .* left unchanged/);
  });

  it('a failed SecGW Configure fails the phase', async () => {
    secgw.loadState.mockReturnValue(secgwState());
    secgw.configureSecgw.mockResolvedValue({ success: false, error: 'strongSwan not installed' });
    const r = await makeUseCase().uc.applyPhaseD(PLAN);
    expect(r.success).toBe(false);
    expect(r.error).toContain('SecGW FAILED: strongSwan not installed');
  });
});

describe('Phase D — a failed module neither hides nor stops the rest', () => {
  it('records a failed IMS, still migrates the modules after it, and reports failure', async () => {
    ims.readCurrentImsConfig.mockReturnValue({ mcc: '999', mnc: '70' });
    ims.configureIms.mockRejectedValue(new Error('kamailio-pcscf failed'));
    gsm.isGsmInstalled.mockReturnValue(true);
    gsm.getGsmStaleness.mockResolvedValue({ installedOnDisk: true, configured: true });
    gsm.configureGsm.mockResolvedValue({ eigrpApplied: null });
    // ...and the LAST module too, so "carries on" is not just "carries on once".
    secgw.loadState.mockReturnValue(secgwState());
    secgw.configureSecgw.mockResolvedValue({ success: true, gatewayFqdn: NEW_SECGW });
    const r = await makeUseCase().uc.applyPhaseD(PLAN);
    expect(gsm.configureGsm).toHaveBeenCalled();
    expect(secgw.configureSecgw).toHaveBeenCalled();
    expect(r.success).toBe(false);
    expect(r.error).toContain('IMS FAILED: kamailio-pcscf failed');
  });

  it('a failed daemon restart after SMS Configure is a failure, not swallowed', async () => {
    sms.readCurrentSmsConfig.mockReturnValue({ hlrBindIp: '127.0.0.1' });
    sms.configureSms.mockResolvedValue({ mcc: '001', mnc: '01', tac: 1 });
    const { uc, host } = makeUseCase();
    host.restartService.mockImplementation((u: string) => Promise.resolve(
      u === 'osmo-msc' ? { stdout: '', stderr: 'Job failed', exitCode: 1 } : { stdout: '', stderr: '', exitCode: 0 }));
    const r = await uc.applyPhaseD(PLAN);
    expect(r.success).toBe(false);
    expect(r.error).toContain('osmo-msc (Job failed)');
  });
});

describe('Phase E — checks the modules Phase D now moves', () => {
  function phaseE(readFile: (p: string) => Promise<string>): Promise<{ success: boolean; details: string[]; error?: string }> {
    const host = {
      readFile: jest.fn(readFile),
      isServiceActive: jest.fn().mockResolvedValue(true),
    };
    const repo = { loadAll: jest.fn().mockResolvedValue({}) };
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
    const uc = new PlmnMigrationUseCase(
      host as never, repo as never, DNS as never, { log: jest.fn().mockResolvedValue(undefined) } as never, logger as never,
    );
    return uc.applyPhaseE(PLAN);
  }

  it('fails when osmo-bsc.cfg still carries the old PLMN', async () => {
    gsm.isGsmInstalled.mockReturnValue(true);
    const r = await phaseE(p => p.endsWith('osmo-bsc.cfg')
      ? Promise.resolve('network\n network country code 999\n mobile network code 70\n')
      : Promise.reject(new Error('absent')));
    expect(r.success).toBe(false);
    expect(r.details).toContain('osmo-bsc.cfg network code: 999/70 [MISMATCH]');
  });

  it('passes a migrated osmo-bsc.cfg, and fails a stale SMSC realm, SecGW identity and OCS drift', async () => {
    gsm.isGsmInstalled.mockReturnValue(true);
    smsc.isVectorcoreSmscConfigured.mockReturnValue(true);
    smsc.readVectorcoreSmscImsDomain.mockReturnValue('ims.mnc070.mcc999.3gppnetwork.org');
    secgw.loadState.mockReturnValue(secgwState());
    ocs.ocsIdentityDrift.mockReturnValue({ from: 'ocs.old (old)', to: 'ocs.new (new)' });
    const r = await phaseE(p => p.endsWith('osmo-bsc.cfg')
      ? Promise.resolve(' network country code 001\n mobile network code 01\n')
      : Promise.reject(new Error('absent')));
    expect(r.details).toContain('osmo-bsc.cfg network code: 001/01 [OK]');
    expect(r.details).toContain('VectorCore SMSC realm: ims.mnc070.mcc999.3gppnetwork.org [MISMATCH]');
    expect(r.details).toContain(`SecGW identity: ${OLD_SECGW} [MISMATCH]`);
    expect(r.details.some(d => d.startsWith('SigScale OCS identity') && d.endsWith('[MISMATCH]'))).toBe(true);
    expect(r.success).toBe(false);
  });
});

describe('Phase A — SEPP serving PLMNs', () => {
  function phaseA(serving: Array<{ plmn_id: { mcc: string; mnc: string } }> | undefined): {
    run: () => Promise<{ success: boolean; details: string[] }>; saveSepp1: jest.Mock; sepp: { rawYaml: { sepp: { serving?: unknown[] } } };
  } {
    const sepp = { rawYaml: { sepp: serving ? { serving } : {} } };
    const saveSepp1 = jest.fn().mockResolvedValue(undefined);
    const repo = {
      loadMme: jest.fn().mockResolvedValue({ rawYaml: {} }),
      loadAmf: jest.fn().mockResolvedValue({ rawYaml: {} }),
      loadSmf: jest.fn().mockResolvedValue({ rawYaml: {} }),
      loadNrf: jest.fn().mockResolvedValue({ rawYaml: {} }),
      loadSepp1: jest.fn().mockResolvedValue(sepp),
      saveSepp1,
    };
    const dns = {
      computeMigrationPlan: jest.fn().mockResolvedValue({}),
      applyPhaseA: jest.fn().mockResolvedValue({ success: true, details: [] }),
    };
    const host = {
      readFile: jest.fn().mockResolvedValue(JSON.stringify({ oldMcc: '999', oldMnc: '70', newMcc: '001', newMnc: '01' })),
    };
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
    const uc = new PlmnMigrationUseCase(
      host as never, repo as never, dns as never, { log: jest.fn().mockResolvedValue(undefined) } as never, logger as never,
    );
    return { run: () => uc.applyPhaseA({ ...PLAN, oldMcc: '999', oldMnc: '70' }), saveSepp1, sepp };
  }

  it('moves only the entries on the OLD PLMN, keeping any other home PLMN', async () => {
    const t = phaseA([
      { plmn_id: { mcc: '999', mnc: '70' } },
      { plmn_id: { mcc: '310', mnc: '410' } },
    ]);
    const r = await t.run();
    expect(r.success).toBe(true);
    expect(t.saveSepp1).toHaveBeenCalledTimes(1);
    expect(t.sepp.rawYaml.sepp.serving).toEqual([
      { plmn_id: { mcc: '001', mnc: '01' } },
      { plmn_id: { mcc: '310', mnc: '410' } },
    ]);
  });

  it('writes nothing when SEPP has no serving list (the stock sepp1.yaml)', async () => {
    const t = phaseA(undefined);
    await t.run();
    expect(t.saveSepp1).not.toHaveBeenCalled();
  });
});

describe('Phase E — SEPP serving', () => {
  it('fails while sepp1.yaml still lists the old PLMN, and passes once it does not', async () => {
    const run = (serving: unknown[]): Promise<{ success: boolean; details: string[] }> => {
      const host = {
        readFile: jest.fn((p: string) => p.endsWith('state.json')
          ? Promise.resolve(JSON.stringify({ oldMcc: '999', oldMnc: '70', newMcc: '001', newMnc: '01' }))
          : Promise.reject(new Error('absent'))),
        isServiceActive: jest.fn().mockResolvedValue(true),
      };
      const repo = { loadAll: jest.fn().mockResolvedValue({ sepp1: { rawYaml: { sepp: { serving } } } }) };
      const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
      return new PlmnMigrationUseCase(
        host as never, repo as never, DNS as never, { log: jest.fn().mockResolvedValue(undefined) } as never, logger as never,
      ).applyPhaseE(PLAN);
    };
    const stale = await run([{ plmn_id: { mcc: '999', mnc: '70' } }]);
    expect(stale.success).toBe(false);
    expect(stale.details).toContain('sepp1.yaml serving plmn_id: MISMATCH (still lists the old PLMN)');
    const moved = await run([{ plmn_id: { mcc: '001', mnc: '01' } }, { plmn_id: { mcc: '310', mnc: '410' } }]);
    expect(moved.details).toContain('sepp1.yaml serving plmn_id: OK');
    expect(moved.success).toBe(true);
  });
});

describe('Phase D — the superseded PLMN zones', () => {
  it('are removed once every module has moved', async () => {
    const r = await makeUseCase().uc.applyPhaseD(PLAN);
    expect(r.success).toBe(true);
    expect(DNS.removeSupersededZones).toHaveBeenCalledTimes(1);
  });

  it('are kept while a module failed to move, since it may still use an old name', async () => {
    smsc.isVectorcoreSmscConfigured.mockReturnValue(true);
    smsc.configureVectorcoreSmsc.mockResolvedValue({ success: false, error: 'boom' });
    DNS.pendingSupersededZones.mockResolvedValueOnce(['epc.mnc070.mcc999.3gppnetwork.org']);
    const r = await makeUseCase().uc.applyPhaseD(PLAN);
    expect(r.success).toBe(false);
    expect(DNS.removeSupersededZones).not.toHaveBeenCalled();
    expect(r.details.join(' ')).toContain('Kept previous zone(s) epc.mnc070.mcc999.3gppnetwork.org');
  });
});
