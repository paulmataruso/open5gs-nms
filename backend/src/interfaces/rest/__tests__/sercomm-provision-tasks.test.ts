import { buildSercommTasks, type SercommProvisionInput } from '../genieacs-controller';

const GRANT_METHOD = 'Device.Services.FAPService.1.FAPControl.LTE.X_000E8F_SAS.ExtendFreqA.GrantMethod';
const URL = 'http://genieacs:7557/devices/x/tasks?connection_request';

function input(over: Partial<SercommProvisionInput> = {}): SercommProvisionInput {
  return {
    mcc: '001', mnc: '01', tac: '1', mmeIp: '127.0.0.2', mmeCfgIdList: '1',
    earfcn: '55540', earfcn2: '', pci: '1', cellIdentity: '1', cellIdentity2: '2',
    txPower: '20', bandwidth: '20', freqBand: '48', syncSource: '0',
    carrierNumber: '1', caEnable: false, contiguousCC: false,
    sasEnable: true, sasMethod: '0', sasManufacturerPrefix: true,
    sasInstallMethod: '0', sasCpiEnable: false, sasCategory: 'A',
    sasChannelType: 'GAA', sasLocation: 'indoor', sasLocationSource: '0',
    sasHeightType: 'AGL', sasUserId: '254361', sasIcgGroupId: '',
    sasPeerCertVerify: false, sasGrantMethod: 'FREQ_GRANT_BY_CARRIER',
    latitude: '43353200', longitude: '-72183800', enable256QAM: false,
    ...over,
  };
}

type Spv = { name: string; parameterValues?: Array<[string, string, string]> };
const paramsOf = (t: { body: unknown }): Array<[string, string, string]> =>
  (t.body as Spv).parameterValues ?? [];
const names = (t: { body: unknown }): string[] => paramsOf(t).map(p => p[0]);

describe('buildSercommTasks — GrantMethod isolation', () => {
  // No radio in this deployment exposes ExtendFreqA.GrantMethod (verified by
  // refreshObject over the whole _SAS subtree of both live P27-SCE4255W units
  // and the SCE5164). A TR-069 SetParameterValues naming an unknown parameter
  // faults the WHOLE request, so if this param rides in the main batch, one
  // unsupported vendor param discards ~100 good ones and leaves the radio
  // half-provisioned.
  it('keeps GrantMethod OUT of the main parameter batch', () => {
    const tasks = buildSercommTasks(URL, input());
    expect(names(tasks[0])).not.toContain(GRANT_METHOD);
    // the rest of the SAS block is still in that batch
    expect(names(tasks[0])).toContain(
      'Device.Services.FAPService.1.FAPControl.LTE.X_000E8F_SAS.Category',
    );
    expect(names(tasks[0]).length).toBeGreaterThan(50);
  });

  it('sends GrantMethod as the LAST task, alone', () => {
    const tasks = buildSercommTasks(URL, input());
    const last = tasks[tasks.length - 1];
    // Last on purpose: a faulted GenieACS task can stall the device queue, so
    // it must not sit ahead of the post-reboot batch or the refreshObject.
    expect(paramsOf(last)).toEqual([[GRANT_METHOD, 'FREQ_GRANT_BY_CARRIER', 'xsd:string']]);
    expect(tasks.filter(t => names(t).includes(GRANT_METHOD))).toHaveLength(1);
  });

  it('carries the operator-chosen grant method through, and defaults when blank', () => {
    const blocks = buildSercommTasks(URL, input({ sasGrantMethod: 'FREQ_GRANT_BY_BLOCKS' }));
    expect(paramsOf(blocks[blocks.length - 1])[0][1]).toBe('FREQ_GRANT_BY_BLOCKS');
    const blank = buildSercommTasks(URL, input({ sasGrantMethod: '' }));
    expect(paramsOf(blank[blank.length - 1])[0][1]).toBe('FREQ_GRANT_BY_CARRIER');
  });

  it('still emits the post-reboot batch and the RRMConfig refresh', () => {
    const tasks = buildSercommTasks(URL, input({ caEnable: true, carrierNumber: '2' }));
    const kinds = tasks.map(t => (t.body as Spv).name);
    expect(kinds).toEqual(['setParameterValues', 'setParameterValues', 'refreshObject', 'setParameterValues']);
  });
});
