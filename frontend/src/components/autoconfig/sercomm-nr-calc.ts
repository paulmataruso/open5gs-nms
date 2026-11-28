// Pure NR-ARFCN / TDD-pattern / formatting helpers for SercommNRTab. Kept in a
// .ts module, separate from the component, so the .tsx exports only components
// and Vite Fast Refresh keeps working for that page (react-refresh/only-export-components).
import type { SercommNRDevice } from '../../api';

// ─── TDD Patterns ─────────────────────────────────────────────────────────────
// All six named presets have been verified against real hardware (set on the
// radio's own local UI, then read back fresh via GenieACS — see memory
// sercomm-nr-tdd-slot-patterns for the full verification log). "8:2", "3:1",
// "7:3", and "6:4" require pattern 2 — omitting it produced a wrong, non-working
// config even when the pattern-1 numbers were right ("7:3" was wrong on every
// single field, pattern 1 and 2 both). "4:1" and "5:5" don't need pattern 2.
// Only one of the six old hardcoded guesses ("4:1") turned out fully correct —
// don't assume an unverified preset's numbers are right just because they look
// plausible.
export const TDD_PATTERNS = [
  { key: 'p82', label: '8:2 — FR1.30-4  (DDDSUUDDD)', numDlSlot: 3, numUlSlot: 2, numDlSymbol: 6, numUlSymbol: 4, np2Pres: 1, numDlSlot2: 4, numUlSlot2: 0, numDlSymbolP2: 0, numUlSymbolP2: 0 },
  { key: 'p31', label: '3:1 — FR1.30-6  (DSSU)', numDlSlot: 1, numUlSlot: 0, numDlSymbol: 10, numUlSymbol: 2, np2Pres: 1, numDlSlot2: 0, numUlSlot2: 1, numDlSymbolP2: 12, numUlSymbolP2: 0 },
  { key: 'p41', label: '4:1 — FR1.30-2  (DDDSU)', numDlSlot: 3, numUlSlot: 1, numDlSymbol: 10, numUlSymbol: 2, np2Pres: 0, numDlSlot2: 0, numUlSlot2: 0, numDlSymbolP2: 0, numUlSymbolP2: 0 },
  { key: 'p55', label: '5:5 — FR1.30-5  (DSUU)', numDlSlot: 1, numUlSlot: 2, numDlSymbol: 12, numUlSymbol: 0, np2Pres: 0, numDlSlot2: 0, numUlSlot2: 0, numDlSymbolP2: 0, numUlSymbolP2: 0 },
  { key: 'p73', label: '7:3 — FR1.30-3  (DDDSUDDSUU)', numDlSlot: 3, numUlSlot: 1, numDlSymbol: 10, numUlSymbol: 2, np2Pres: 1, numDlSlot2: 2, numUlSlot2: 2, numDlSymbolP2: 10, numUlSymbolP2: 2 },
  { key: 'p64', label: '6:4 — CBRSA_1   (DDDSUUUUDD)', numDlSlot: 3, numUlSlot: 4, numDlSymbol: 6, numUlSymbol: 4, np2Pres: 1, numDlSlot2: 2, numUlSlot2: 0, numDlSymbolP2: 0, numUlSymbolP2: 0 },
  { key: 'custom', label: 'Custom (manual entry)', numDlSlot: null, numUlSlot: null, numDlSymbol: null, numUlSymbol: null, np2Pres: null, numDlSlot2: null, numUlSlot2: null, numDlSymbolP2: null, numUlSymbolP2: null },
] as const;

export type TddPatternKey = typeof TDD_PATTERNS[number]['key'];

export function detectTddPattern(
  dlSlot: string, ulSlot: string, dlSym: string, ulSym: string,
  np2: string, dlSlot2: string, ulSlot2: string, dlSym2: string, ulSym2: string,
): TddPatternKey {
  const dl = parseInt(dlSlot), ul = parseInt(ulSlot), dls = parseInt(dlSym), uls = parseInt(ulSym);
  const np2p = parseInt(np2) || 0, dl2 = parseInt(dlSlot2) || 0, ul2 = parseInt(ulSlot2) || 0, dls2 = parseInt(dlSym2) || 0, uls2 = parseInt(ulSym2) || 0;
  return (TDD_PATTERNS.find(p =>
    p.numDlSlot === dl && p.numUlSlot === ul && p.numDlSymbol === dls && p.numUlSymbol === uls &&
    (p.np2Pres ?? 0) === np2p && (p.numDlSlot2 ?? 0) === dl2 && (p.numUlSlot2 ?? 0) === ul2 &&
    (p.numDlSymbolP2 ?? 0) === dls2 && (p.numUlSymbolP2 ?? 0) === uls2
  )?.key ?? 'custom') as TddPatternKey;
}

// Unlike `parseInt(x) || undefined`, this preserves an explicit "0" as a real value
// instead of treating it as unset (0 is falsy, so `0 || undefined` silently becomes
// undefined — a real bug for TDD fields where several verified presets need 0).
export function numOrUndef(s: string): number | undefined {
  if (s === '') return undefined;
  const n = parseInt(s);
  return isNaN(n) ? undefined : n;
}

// ─── NR-ARFCN validation ──────────────────────────────────────────────────────
export interface ArfcnCheck {
  valid: boolean;
  error?: string;
  centerMhz?: number;
  lowerMhz?: number;
  upperMhz?: number;
}

export const NR_BAND_INFO: Record<number, { minFreq: number; maxFreq: number; freqOffs: number; nRefOffs: number; step: number }> = {
  //                                                     step = ΔF_Global (MHz)
  48: { minFreq: 3550, maxFreq: 3700, freqOffs: 3000, nRefOffs: 600000, step: 0.015 },
  46: { minFreq: 5150, maxFreq: 5925, freqOffs: 3000, nRefOffs: 600000, step: 0.015 },
  96: { minFreq: 5925, maxFreq: 7125, freqOffs: 3000, nRefOffs: 600000, step: 0.015 },
};

// ─── ARFCN Calculator ─────────────────────────────────────────────────────────
export const CALC_BWS = [10, 20, 25, 30, 40, 50, 60, 80, 100] as const;
export type CalcBw = typeof CALC_BWS[number];

export interface ArfcnOption {
  arfcn:    number;
  centerMhz: number;
  lowerMhz:  number;
  upperMhz:  number;
}

export function calcArfcnOptions(bwMhz: CalcBw, band: number = 48): ArfcnOption[] {
  const info = NR_BAND_INFO[band];
  if (!info) return [];
  const halfBw    = bwMhz / 2;
  const minCenter = info.minFreq + halfBw;
  const maxCenter = info.maxFreq - halfBw;
  if (minCenter > maxCenter) return [];
  const STEP_MHZ  = 5;
  const options: ArfcnOption[] = [];
  const seen = new Set<number>();
  for (let c = minCenter; c <= maxCenter + 0.001; c += STEP_MHZ) {
    const center  = Math.round(c * 1000) / 1000;
    const raw     = Math.round((center - info.freqOffs) / info.step) + info.nRefOffs;
    // SNAP TO EVEN. The ARFCN step is 15 kHz but the channel raster is 30 kHz,
    // so only an even ARFCN is on-raster -- which is exactly what
    // validateArfcn() enforces. A 5 MHz centre step is 333.33 raster steps, so
    // the unsnapped value lands odd most of the time and this calculator used
    // to suggest channels its own validator then rejected.
    const arfcn = 2 * Math.round(raw / 2);
    if (seen.has(arfcn)) continue;          // snapping can collide
    const centerMhz = (arfcn - info.nRefOffs) * info.step + info.freqOffs;
    const lowerMhz = centerMhz - halfBw;
    const upperMhz = centerMhz + halfBw;
    // Snapping moves the centre, so re-check the channel still fits the band
    // rather than trusting the pre-snap bounds.
    if (lowerMhz < info.minFreq - 0.001 || upperMhz > info.maxFreq + 0.001) continue;
    seen.add(arfcn);
    options.push({ arfcn, centerMhz, lowerMhz, upperMhz });
  }
  return options;
}

export function validateArfcn(arfcnStr: string, bwMhzStr: string, bandStr: string): ArfcnCheck {
  if (!arfcnStr || arfcnStr === '0') return { valid: true };
  const arfcn = parseInt(arfcnStr);
  const bwMhz = parseInt(bwMhzStr) || 0;
  const band  = parseInt(bandStr);
  if (isNaN(arfcn) || arfcn <= 0) return { valid: false, error: 'ARFCN must be a positive integer' };

  const info = NR_BAND_INFO[band];
  if (!info) {
    // Unknown band — skip deep checks but still flag odd ARFCN for 30 kHz SCS
    if (arfcn % 2 !== 0) {
      return { valid: false, error: `ARFCN ${arfcn} is odd — not on 30 kHz channel raster. Try ${arfcn - 1} or ${arfcn + 1}.` };
    }
    return { valid: true };
  }

  const centerMhz = (arfcn - info.nRefOffs) * info.step + info.freqOffs;
  const lowerMhz  = centerMhz - bwMhz / 2;
  const upperMhz  = centerMhz + bwMhz / 2;

  if (centerMhz < info.minFreq || centerMhz > info.maxFreq) {
    return {
      valid: false,
      error: `ARFCN ${arfcn} → ${centerMhz.toFixed(3)} MHz is outside n${band} (${info.minFreq}–${info.maxFreq} MHz)`,
      centerMhz, lowerMhz, upperMhz,
    };
  }

  // 30 kHz channel raster: ARFCN step = 15 kHz, so 30 kHz raster = even ARFCN
  if (arfcn % 2 !== 0) {
    return {
      valid: false,
      error: `ARFCN ${arfcn} is not on the 30 kHz channel raster — use ${arfcn - 1} or ${arfcn + 1} (${((arfcn - 1 - info.nRefOffs) * info.step + info.freqOffs).toFixed(3)} MHz)`,
      centerMhz, lowerMhz, upperMhz,
    };
  }

  if (bwMhz > 0 && lowerMhz < info.minFreq) {
    return {
      valid: false,
      error: `Lower edge ${lowerMhz.toFixed(1)} MHz is below n${band} minimum ${info.minFreq} MHz — raise ARFCN or reduce BW`,
      centerMhz, lowerMhz, upperMhz,
    };
  }
  if (bwMhz > 0 && upperMhz > info.maxFreq) {
    return {
      valid: false,
      error: `Upper edge ${upperMhz.toFixed(1)} MHz exceeds n${band} maximum ${info.maxFreq} MHz — lower ARFCN or reduce BW`,
      centerMhz, lowerMhz, upperMhz,
    };
  }

  return { valid: true, centerMhz, lowerMhz, upperMhz };
}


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

export function getNRRfStatus(d: SercommNRDevice): 'on' | 'off' | 'offline' {
  const fiveMin = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  if (!d.lastInform || d.lastInform < fiveMin) return 'offline';
  return d.nrConfig.adminState === 'UNLOCKED' ? 'on' : 'off';
}

export function computedPlmn(mcc: string, mnc: string): string {
  if (!mcc || !mnc) return '';
  return `${mcc}${mnc.padStart(mnc.length >= 3 ? 3 : 2, '0')}`;
}
