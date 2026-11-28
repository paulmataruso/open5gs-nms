import { describe, it, expect, vi, afterEach } from 'vitest';
import { radioToForm, formToInput, formatLastInform } from '../femto-config-map';
import type { SercommRadio } from '../../../api';

const radio: SercommRadio = {
  id: 'r1', serial: 'S1', lastInform: null, rfStatus: 'on', plmnMismatch: false, ip: '10.0.0.1',
  mcc: '001', mnc: '01', tac: '7', mmeIp: '10.1.1.1', mmeCfgIdList: '{1,2}',
  earfcn: '55240', earfcn2: '55438', bandwidth: '100', pci: '100,205', band: '48',
  cellIdentity: '111', cellIdentity2: '222', txPower: '20', syncSource: 'GPS',
  caEnable: '1', cellNumber: '2', contiguousCC: '0', sasEnable: 'true', sasLocation: 'outdoor',
  sasUserId: 'user1', icgGroupId: 'grp', latitude: '37123456', longitude: '-122123456',
  enable256QAM: '1', s1Status: 'up', ueCount: '3',
};

describe('formatLastInform', () => {
  afterEach(() => vi.useRealTimers());
  it('handles null and relative buckets', () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-01-10T12:00:00Z'));
    expect(formatLastInform(null)).toBe('Never');
    expect(formatLastInform('2026-01-10T11:59:30Z')).toBe('30s ago');
    expect(formatLastInform('2026-01-10T11:50:00Z')).toBe('10m ago');
    expect(formatLastInform('2026-01-10T09:00:00Z')).toBe('3h ago');
    expect(formatLastInform('2026-01-01T09:00:00Z')).toBe(new Date('2026-01-01T09:00:00Z').toLocaleDateString());
  });
});

describe('radioToForm', () => {
  it('maps a CA radio, converting microdegrees and bandwidth', () => {
    const f = radioToForm(radio);
    expect(f.latitude).toBe('37.123456');
    expect(f.longitude).toBe('-122.123456');
    expect(f.bandwidth).toBe('20'); // stored 100 -> 20 MHz (value / 5)
    expect(f.pci1).toBe('100');
    expect(f.pci2).toBe('205');
    expect(f.carrierNumber).toBe('2');
    expect(f.freqBand2).toBe('48');
    expect(f.earfcn2).toBe('55438');
    expect(f.caEnable).toBe(true);
    expect(f.sasEnable).toBe(true);
    expect(f.enable256QAM).toBe(true);
    expect(f.sasLocation).toBe('outdoor');
    expect(f.sasUserId).toBe('user1');
    expect(f.sasIcgGroupId).toBe('grp');
  });
  it('blanks second-carrier fields and applies defaults without CA', () => {
    const f = radioToForm({ ...radio, caEnable: '0', mmeIp: '', pci: '', tac: '', cellIdentity: '' }, '9.9.9.9');
    expect(f.carrierNumber).toBe('1');
    expect(f.pci2).toBe('');
    expect(f.earfcn2).toBe('');
    expect(f.freqBand2).toBe('');
    expect(f.cellIdentity2).toBe('');
    expect(f.mmeIp).toBe('9.9.9.9');
    expect(f.tac).toBe('1');
    expect(f.pci1).toBe('361');
    expect(f.cellIdentity).toBe('138777000');
  });
  it('accepts decimal-degree coordinates as-is', () => {
    const f = radioToForm({ ...radio, latitude: '37.5', longitude: '-122.25' });
    expect(f.latitude).toBe('37.500000');
    expect(f.longitude).toBe('-122.250000');
  });
  it('DROPS: SAS settings are not read from the radio, they are reset to fixed defaults', () => {
    // An operator who had GRANT_BY_BLOCKS, Cat B, PAL or a custom SAS URL
    // loses them silently when the form opens; the radio carries none of them.
    const f = radioToForm(radio);
    expect(f.sasCategory).toBe('A');
    expect(f.sasChannelType).toBe('GAA');
    expect(f.sasGrantMethod).toBe('FREQ_GRANT_BY_CARRIER');
    expect(f.sasCpiEnable).toBe(false);
    expect(f.sasPeerCertVerify).toBe(false);
    expect(f.sasLocationSource).toBe('0');
    expect(f.sasHeightType).toBe('AGL');
    expect(f.sasMethod).toBe('0');
    expect(f.sasInstallMethod).toBe('0');
    expect(f.sasManufacturerPrefix).toBe(true);
  });
});

describe('formToInput round trip', () => {
  it('survives radio -> form -> input for the fields the radio carries', () => {
    const i = formToInput(radioToForm(radio));
    expect(i.mcc).toBe('001');
    expect(i.mnc).toBe('01');
    expect(i.tac).toBe('7');
    expect(i.mmeIp).toBe('10.1.1.1');
    expect(i.mmeCfgIdList).toBe('{1,2}');
    expect(i.earfcn).toBe('55240');
    expect(i.earfcn2).toBe('55438');
    expect(i.pci).toBe('100,205');
    expect(i.freqBand).toBe('48,48');
    expect(i.cellIdentity).toBe('111');
    expect(i.cellIdentity2).toBe('222');
    expect(i.txPower).toBe('20');
    expect(i.syncSource).toBe('GPS');
    expect(i.caEnable).toBe(true);
    expect(i.latitude).toBe('37123456');
    expect(i.longitude).toBe('-122123456');
    expect(i.enable256QAM).toBe(true);
    expect(i.sasEnable).toBe(true);
    expect(i.sasUserId).toBe('user1');
  });
  it('bandwidth 100 comes back as 20, but contiguousCC now round-trips', () => {
    // radioToForm divides by 5 but formToInput does not multiply back, so the
    // radio's stored 100 is re-provisioned as 20 unless the unit is intended
    // to differ between read and write. contiguousCC (radio '0'/'1') IS read
    // back from the radio and survives the round trip.
    const i = formToInput(radioToForm({ ...radio, contiguousCC: '1' }));
    expect(i.bandwidth).toBe('20');
    expect(i.contiguousCC).toBe(true);
  });
  it('trims, joins single-carrier values, and blanks empty coordinates', () => {
    const f = { ...radioToForm({ ...radio, caEnable: '0' }), mcc: ' 001 ', latitude: '', longitude: '' };
    const i = formToInput(f);
    expect(i.mcc).toBe('001');
    expect(i.pci).toBe('100');
    expect(i.freqBand).toBe('48');
    expect(i.latitude).toBe('');
    expect(i.longitude).toBe('');
  });
});
