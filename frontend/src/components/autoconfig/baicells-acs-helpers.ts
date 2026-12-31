// Pure helpers for BaicellsAcsTab: SAS grant cross-checking, MME-pool table
// validation, radio <-> form mapping and formatting. Kept in a .ts module,
// separate from the component, so the .tsx exports only components and Vite
// Fast Refresh keeps working for that page (react-refresh/only-export-components).
import type { BaicellsRadio, ProvisionInput, MmePoolEntry } from '../../api';
import type { SasGrant } from '../../api/sas';

// ─── Helpers ─────────────────────────────────────────────────────────────────
export function formatLastInform(ts: string | null): string {
  if (!ts) return 'Never';
  const d    = new Date(ts);
  const diff = Math.floor((Date.now() - d.getTime()) / 1000);
  if (diff < 60)    return `${diff}s ago`;
  if (diff < 3600)  return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return d.toLocaleDateString();
}

// ─── SAS grant cross-check ───────────────────────────────────────────────────
// GenieACS's cached sasEnableMode is only as reliable as the radio's own
// self-report — Baicells firmware has been observed to keep operating on a
// previously-granted channel even after enableMode is toggled off (no
// relinquish/reboot forces re-sync). Cross-checking against our own SAS
// server's grant records catches that kind of drift independently of what
// the radio itself claims.
export interface GrantCrossCheck {
  status: 'ok' | 'mismatch';
  message: string;
}

// Grants come from EasySASBench, which denormalises the owning CBSD's serial and
// FCC ID onto each grant — so the radio is matched on the grant itself and
// there is no CBSD lookup to do first. `low`/`high` are Hz and
// `grantExpireTime` is epoch milliseconds (EasySASBench stores every timestamp
// that way), unlike the ISO string the NMS's own former SAS returned.
/** Merge overlapping/adjacent grant ranges into the distinct runs they cover.
 *  Two adjacent 20 MHz grants are one usable 40 MHz run, so a cell spanning
 *  both is authorised even though neither grant contains it alone. */
export function mergeGrantRanges(grants: SasGrant[]): Array<{ low: number; high: number }> {
  const ranges = grants
    .map(g => ({ low: g.low / 1e6, high: g.high / 1e6 }))
    .sort((a, b) => a.low - b.low);
  const out: Array<{ low: number; high: number }> = [];
  for (const r of ranges) {
    const last = out[out.length - 1];
    // `>=` so exactly-abutting grants (one's high == the next's low) merge:
    // there is no unauthorised gap between them.
    if (last && r.low <= last.high + 0.001) last.high = Math.max(last.high, r.high);
    else out.push({ ...r });
  }
  return out;
}

export function crossCheckGrant(radio: BaicellsRadio, grants: SasGrant[]): GrantCrossCheck {
  const activeGrants = grants.filter(
    g => g.serial === radio.serial
      && (!radio.sasFccId || g.fccId === radio.sasFccId)
      && (g.state === 'GRANTED' || g.state === 'AUTHORIZED'),
  );
  // No record at all for this radio: the cross-check has nothing to say.
  // Distinct from "registered with no live grant", which IS reportable below.
  if (!grants.some(g => g.serial === radio.serial)) return { status: 'ok', message: '' };

  const isSasMode = radio.sasEnableMode === '2';

  if (isSasMode && activeGrants.length === 0) {
    return {
      status: 'mismatch',
      message: 'Radio reports SAS mode 2, but no active grant is on file for this CBSD in the SAS server.',
    };
  }

  if (!isSasMode && activeGrants.length > 0) {
    const g       = activeGrants[0];
    const lowMhz  = g.low / 1e6;
    const highMhz = g.high / 1e6;
    const expiry  = new Date(g.grantExpireTime).toLocaleString();
    return {
      status: 'mismatch',
      message: `Radio reports SAS enableMode ${radio.sasEnableMode} (not mode 2), but the SAS server has an active grant on ${lowMhz}–${highMhz} MHz (expires ${expiry}). The radio is likely still operating on that grant — the enableMode flag is stale. Push Config with SAS mode 2 to resync it.`,
    };
  }

  if (isSasMode && activeGrants.length > 0) {
    const liveEarfcn = parseFloat(radio.earfcn || '0');
    if (liveEarfcn > 0) {
      const liveFreq = 3550 + 0.1 * (liveEarfcn - 55240);
      // Merge every active grant, not just activeGrants[0]: a radio can hold
      // several, and two adjacent grants legitimately cover one wider cell.
      // Checking the first alone both misses that and ignores the others.
      const merged = mergeGrantRanges(activeGrants);
      const bwMhz  = parseFloat(radio.bandwidthMhz || '0');
      // The cell occupies centre +/- bw/2. Comparing CENTRES alone passes a
      // cell that is wider than its grant -- the exact shape of the 2026-10-24
      // incident, where a 100 MHz cell ran inside a 40 MHz grant and the SSB
      // sat outside the authorised edge.
      const lowNeed  = bwMhz > 0 ? liveFreq - bwMhz / 2 : liveFreq;
      const highNeed = bwMhz > 0 ? liveFreq + bwMhz / 2 : liveFreq;
      const covering = merged.find(r => lowNeed >= r.low - 0.001 && highNeed <= r.high + 0.001);
      if (!covering) {
        const ranges = merged.map(r => `${r.low}–${r.high} MHz`).join(', ');
        const occupied = bwMhz > 0
          ? `occupies ${lowNeed.toFixed(1)}–${highNeed.toFixed(1)} MHz (${bwMhz} MHz wide, centre ${liveFreq.toFixed(1)})`
          : `is centred on ${liveFreq.toFixed(1)} MHz`;
        return {
          status: 'mismatch',
          message: `Live EARFCN ${radio.earfcn} ${occupied}, which is not fully inside the authorised grant${merged.length > 1 ? 's' : ''} (${ranges}). Transmitting outside a grant is a real compliance breach, and a cell whose SSB falls outside the grant edge fails to bring UEs up.`,
        };
      }
    }
  }

  return { status: 'ok', message: '' };
}

// ─── Editable form state ──────────────────────────────────────────────────────
export interface RadioForm {
  mcc: string; mnc: string; tac: string; mmeIp: string;
  bandwidthMhz: string; earfcn: string; cellId: string; pci: string; band: string;
  txPower: string;
  // SAS fields
  sasEnableMode: string;        // '0'=off '1'=OMC DP '2'=direct SAS
  sasServerUrl: string;
  sasUserId: string;
  sasFccId: string;
  sasCallSign: string;
  sasGroupType: string;
  sasGroupId: string;
  sasLegacyMode: boolean;
  sasRegistrationType: string;
  sasReqLowFrequency: string;   // MHz 3550-3700
  sasReqHighFrequency: string;  // MHz 3550-3700
  sasPreferredFrequency: string; // MHz
  sasPreferredBandwidth: string; // n25/n50/n75/n100
  sasPreferredPower: string;     // 17-43 dBm
  sasFrequencySelectionLogic: string;
  sasMaxEIRP: string;            // 0-37 dBm/MHz
  sasEirpCapability: string;     // dBm/10MHz
}

export function radioToForm(r: BaicellsRadio): RadioForm {
  return {
    mcc: r.mcc, mnc: r.mnc, tac: r.tac, mmeIp: r.mmeIp,
    bandwidthMhz: r.bandwidthMhz, earfcn: r.earfcn, cellId: r.cellId, pci: r.pci, band: r.band,
    txPower: r.txPower,
    sasEnableMode:              r.sasEnableMode || '2',
    sasServerUrl:               r.sasServerUrl  || `http://${window.location.hostname}:8888/sas/v1.2/`,
    sasUserId:                  r.sasUserId     || '256000',
    sasFccId:                   r.sasFccId      || '2AG32PBS3101S',
    sasCallSign:                r.sasCallSign   || '',
    sasGroupType:               r.sasGroupType  || 'INTERFERENCE_COORDINATION',
    sasGroupId:                 r.sasGroupId    || 'baicells',
    sasLegacyMode:              r.sasLegacyMode === 'true' || r.sasLegacyMode === '1',
    sasRegistrationType:        r.sasRegistrationType        || 'Single-step',
    // Normalize reqLow/HighFrequency — radio may have old bad Hz values (3550000000)
    // Data model says MHz range 3550-3700, so if value > 10000 it's been set incorrectly in Hz
    sasReqLowFrequency:  (() => { const v = parseFloat(r.sasReqLowFrequency || '3560'); return String(v > 10000 ? Math.round(v / 1e6) : v); })(),
    sasReqHighFrequency: (() => { const v = parseFloat(r.sasReqHighFrequency || '3580'); return String(v > 10000 ? Math.round(v / 1e6) : v); })(),
    // PreferredFrequency format is 'pvalue:svalue' e.g. '3590:3590' (primary:secondary cell)
    sasPreferredFrequency: r.sasPreferredFrequency || '3570:3570',
    sasPreferredBandwidth:      r.sasPreferredBandwidth      || 'n100',
    sasPreferredPower:          r.sasPreferredPower          || '20',
    sasFrequencySelectionLogic: r.sasFrequencySelectionLogic || 'Frequency,Bandwidth,Power',
    sasMaxEIRP:                 r.sasMaxEIRP                 || '20',
    sasEirpCapability:          r.sasEirpCapability          || '23',
  };
}

export function formToInput(f: RadioForm): ProvisionInput {
  return {
    mcc: f.mcc.trim(), mnc: f.mnc.trim(), mmeIp: f.mmeIp.trim(),
    tac: parseInt(f.tac), bandwidthMhz: parseInt(f.bandwidthMhz),
    earfcn: parseInt(f.earfcn), cellId: parseInt(f.cellId),
    pci: parseInt(f.pci), band: parseInt(f.band),
    txPower: parseInt(f.txPower),
    sasEnableMode:              f.sasEnableMode,
    sasServerUrl:               f.sasServerUrl.trim(),
    sasUserId:                  f.sasUserId.trim(),
    sasFccId:                   f.sasFccId.trim(),
    sasCallSign:                f.sasCallSign.trim(),
    sasGroupType:               f.sasGroupType.trim(),
    sasGroupId:                 f.sasGroupId.trim(),
    sasLegacyMode:              f.sasLegacyMode,
    sasRegistrationType:        f.sasRegistrationType,
    sasReqLowFrequency:         f.sasReqLowFrequency.trim(),
    sasReqHighFrequency:        f.sasReqHighFrequency.trim(),
    sasPreferredFrequency:      f.sasPreferredFrequency.trim(),
    sasPreferredBandwidth:      f.sasPreferredBandwidth,
    sasPreferredPower:          f.sasPreferredPower.trim(),
    sasFrequencySelectionLogic: f.sasFrequencySelectionLogic,
    sasMaxEIRP:                 f.sasMaxEIRP.trim(),
    sasEirpCapability:          f.sasEirpCapability.trim(),
  };
}

// ─── MME Pool table — editable. Unlike the neighbor tables, live writes to
// this object are confirmed working (2026-08-19, zero faults on real
// hardware), so this one supports Add/Remove/Save. The one hard rule (user's
// explicit requirement, 2026-08-19): the SAME PLMN + MME IP pair can never
// appear in two rows — the same PLMN with a DIFFERENT MME IP is a legitimate
// multi-MME pool and stays allowed. Enforced here for fast feedback and
// again server-side as the real gate (never trust client-side validation
// alone for a write that reaches real hardware).
export function nextFreeMmePoolIndex(rows: MmePoolEntry[]): number | null {
  for (let i = 1; i <= 16; i++) if (!rows.some(r => r.index === i)) return i;
  return null;
}

export function validateMmePoolTable(rows: MmePoolEntry[]): string[] {
  const errors: string[] = [];
  const seen = new Map<string, number>();
  for (const r of rows) {
    const label = `Row #${r.index}`;
    if (!/^\d{5,6}$/.test(r.plmn)) errors.push(`${label}: PLMN must be 5-6 digits`);
    if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(r.mmeIp) || !r.mmeIp.split('.').every(o => Number(o) <= 255)) {
      errors.push(`${label}: MME IP must be a valid IPv4 address`);
    }
    const combo = `${r.plmn}|${r.mmeIp}`;
    const first = seen.get(combo);
    if (first !== undefined) {
      errors.push(`${label}: PLMN ${r.plmn} + MME IP ${r.mmeIp} already used in row #${first} — the same PLMN+MME-IP combination cannot be added twice`);
    } else {
      seen.set(combo, r.index);
    }
  }
  return errors;
}
