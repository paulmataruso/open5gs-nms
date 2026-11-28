// Pure helpers for FemtoConfigTab (Sercomm 4G femtocells): radio <-> form
// mapping, the default SAS URL and last-inform formatting. Kept in a .ts module,
// separate from the component, so the .tsx exports only components and Vite
// Fast Refresh keeps working for that page (react-refresh/only-export-components).
import type { SercommRadio, SercommProvisionInput } from '../../api';

// ─── Helpers ──────────────────────────────────────────────────────────────────
export function formatLastInform(ts: string | null): string {
  if (!ts) return 'Never';
  const d    = new Date(ts);
  const diff = Math.floor((Date.now() - d.getTime()) / 1000);
  if (diff < 60)    return `${diff}s ago`;
  if (diff < 3600)  return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return d.toLocaleDateString();
}

// ─── Form state ────────────────────────────────────────────────────────────────
export interface SercommForm {
  mcc: string; mnc: string; tac: string; mmeIp: string; mmeCfgIdList: string;
  carrierNumber: string; bandwidth: string; contiguousCC: boolean;
  freqBand1: string; freqBand2: string;
  earfcn: string; earfcn2: string;
  cellIdentity: string; cellIdentity2: string;
  pci1: string; pci2: string;
  txPower: string;
  syncSource: string;
  caEnable: boolean;
  sasEnable: boolean;
  sasMethod: string;           // '0'=Direct SAS, '1'=Domain Proxy
  sasManufacturerPrefix: boolean; // prepend 'Sercomm-' to serial
  sasInstallMethod: string;    // '0'=Single-Step, '1'=Multi-Step (CPIInstallParamSuppliedEnable)
  sasCpiEnable: boolean;       // CPI required (Cat B outdoor)
  sasCategory: string;         // 'A' or 'B'
  sasChannelType: string;      // 'GAA' or 'PAL'
  sasLocation: string;         // 'indoor' or 'outdoor'
  sasLocationSource: string;   // '0'=Manual, '1'=GPS (HighAccuracyLocationEnable)
  sasHeightType: string;       // 'AGL' or 'AMSL'
  sasServerUrl: string;
  sasUserId: string;
  sasIcgGroupId: string;
  sasPeerCertVerify: boolean;
  sasGrantMethod: string;       // 'FREQ_GRANT_BY_CARRIER' | 'FREQ_GRANT_BY_BLOCKS'
  latitude: string; longitude: string;
  enable256QAM: boolean;
}

export function radioToForm(r: SercommRadio, mmeIpFallback = ''): SercommForm {
  // Convert microdegrees (×10⁶) back to decimal degrees for display
  const latRaw = r.latitude  ? parseFloat(r.latitude)  : null;
  const lonRaw = r.longitude ? parseFloat(r.longitude) : null;
  const latDecimal = latRaw !== null
    ? (Math.abs(latRaw) > 900 ? (latRaw / 1_000_000).toFixed(6) : latRaw.toFixed(6))
    : '';
  const lonDecimal = lonRaw !== null
    ? (Math.abs(lonRaw) > 1800 ? (lonRaw / 1_000_000).toFixed(6) : lonRaw.toFixed(6))
    : '';

  const cellId1 = r.cellIdentity || '138777000';

  const isCA = r.caEnable === '1' || r.caEnable?.toLowerCase() === 'true';
  // A TR-069 boolean arrives as 'True'/'False' (boolT on the write side) or as
  // '1'/'0'. An ABSENT param must fall back to the default rather than read as
  // false, or an unread parameter would look like a deliberate "off".
  const boolParam = (v: string | undefined, dflt: boolean): boolean =>
    v === undefined || v === '' ? dflt : (v === '1' || v.toLowerCase() === 'true');

  return {
    mcc:           r.mcc  || '',
    mnc:           r.mnc  || '',
    tac:           r.tac  || '1',
    mmeIp:         r.mmeIp || mmeIpFallback,
    mmeCfgIdList:  r.mmeCfgIdList || '{1}',
    carrierNumber: isCA ? (r.cellNumber || '2') : '1',
    bandwidth:     r.bandwidth ? String(parseInt(r.bandwidth) / 5) : '20',
    freqBand1:     r.band || '48',
    freqBand2:     isCA ? (r.band || '48') : '',
    earfcn:        r.earfcn   || '56000',
    earfcn2:       isCA ? (r.earfcn2 || '56198') : '',
    cellIdentity:  cellId1,
    cellIdentity2: isCA ? (r.cellIdentity2 || '138777001') : '',
    pci1:          r.pci ? r.pci.split(',')[0].trim() : '361',
    pci2:          isCA ? (r.pci ? (r.pci.split(',')[1]?.trim() || String(parseInt(r.pci.split(',')[0].trim()) + 1)) : '362') : '',
    txPower:       r.txPower  || '13',
    syncSource:    r.syncSource || 'FREE_RUNNING',
    caEnable:      isCA,
    sasEnable:             r.sasEnable === '1' || r.sasEnable?.toLowerCase() === 'true',
    // Every value below comes from the RADIO when the device has reported it,
    // falling back to the documented default only when it has not. These used
    // to be unconditional constants, so opening an existing radio and saving
    // reverted a Cat B / PAL / GRANT_BY_BLOCKS install to Cat A / GAA /
    // FREQ_GRANT_BY_CARRIER -- formToInput submits all of them.
    sasMethod:             r.sasMethod || '0',                 // 0 = Direct SAS
    sasManufacturerPrefix: boolParam(r.sasManufacturerPrefix, true),
    sasInstallMethod:      boolParam(r.sasInstallMethod, false) ? '1' : '0',
    sasCpiEnable:          boolParam(r.sasCpiEnable, false),
    sasCategory:           r.sasCategory || 'A',
    sasChannelType:        r.sasChannelType || 'GAA',
    sasLocation:           r.sasLocation || 'indoor',
    sasLocationSource:     '0',      // Manual -- never written to the device,
                                     // so there is nothing to read back.
    sasHeightType:         r.sasHeightType || 'AGL',
    sasServerUrl:          r.sasServerUrl || DEFAULT_SERCOMM_SAS_URL,
    sasUserId:             r.sasUserId || cellId1,
    sasIcgGroupId:         r.icgGroupId || '',
    sasPeerCertVerify:     boolParam(r.sasPeerCertVerify, false),
    sasGrantMethod:        r.sasGrantMethod || 'FREQ_GRANT_BY_CARRIER',
    // Round-trip the radio's real contiguous-CA setting. formToInput used to
    // hardcode false, so a contiguous install was silently un-set on save.
    contiguousCC:          boolParam(r.contiguousCC, false),
    latitude:              latDecimal,
    longitude:             lonDecimal,
    enable256QAM: r.enable256QAM === '1' || r.enable256QAM?.toLowerCase() === 'true',
  };
}

// Default SAS URL for Sercomm — HTTPS on port 8443
export const DEFAULT_SERCOMM_SAS_URL = `https://${window.location.hostname}:8443/sas/v1.2`;

export function formToInput(f: SercommForm): SercommProvisionInput {
  return {
    mcc: f.mcc.trim(), mnc: f.mnc.trim(), tac: f.tac.trim(), mmeIp: f.mmeIp.trim(), mmeCfgIdList: f.mmeCfgIdList.trim(),
    earfcn: f.earfcn.trim(), earfcn2: f.earfcn2.trim(),
    pci: f.pci2.trim() ? `${f.pci1.trim()},${f.pci2.trim()}` : f.pci1.trim(),
    cellIdentity: f.cellIdentity.trim(), cellIdentity2: f.cellIdentity2.trim(),
    txPower: f.txPower.trim(), bandwidth: f.bandwidth.trim(),
    freqBand: f.freqBand2.trim() ? `${f.freqBand1.trim()},${f.freqBand2.trim()}` : f.freqBand1.trim(), syncSource: f.syncSource,
    carrierNumber: f.carrierNumber, caEnable: f.caEnable, contiguousCC: f.contiguousCC,
    sasEnable: f.sasEnable,
    sasMethod: f.sasMethod,
    sasManufacturerPrefix: f.sasManufacturerPrefix,
    sasInstallMethod: f.sasInstallMethod,
    sasCpiEnable: f.sasCpiEnable,
    sasCategory: f.sasCategory,
    sasChannelType: f.sasChannelType,
    sasLocation: f.sasLocation,
    sasLocationSource: f.sasLocationSource,
    sasHeightType: f.sasHeightType,
    sasUserId: f.sasUserId.trim(),
    sasIcgGroupId: f.sasIcgGroupId.trim(),
    sasPeerCertVerify: f.sasPeerCertVerify,
    sasGrantMethod: f.sasGrantMethod,
    latitude:  f.latitude.trim()  ? String(Math.round(parseFloat(f.latitude)  * 1_000_000)) : '',
    longitude: f.longitude.trim() ? String(Math.round(parseFloat(f.longitude) * 1_000_000)) : '',
    enable256QAM: f.enable256QAM,
  };
}
