import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  validateArfcn, calcArfcnOptions, detectTddPattern, numOrUndef,
  computedPlmn, formatLastInform, getNRRfStatus,
} from '../sercomm-nr-calc';

// n48: freq = 3000 + 0.015 * (arfcn - 600000) MHz. 3550 MHz = 636666.67, so
// the raster-valid even ARFCNs nearest the band edges are 636668 (3550.020)
// and 646666 (3699.990).
describe('validateArfcn (n48)', () => {
  it('treats empty and "0" as unset (valid, no frequency data)', () => {
    expect(validateArfcn('', '20', '48')).toEqual({ valid: true });
    expect(validateArfcn('0', '20', '48')).toEqual({ valid: true });
  });

  it('rejects non-numeric and negative input', () => {
    expect(validateArfcn('abc', '20', '48').valid).toBe(false);
    expect(validateArfcn('-5', '20', '48').valid).toBe(false);
  });

  it('accepts the first even ARFCN inside the band (center only, bw 0)', () => {
    const r = validateArfcn('636668', '0', '48');
    expect(r.valid).toBe(true);
    expect(r.centerMhz).toBeCloseTo(3550.02, 3);
  });

  it('rejects one step below the band floor as outside n48', () => {
    // 636666 -> 3549.990 MHz: one raster step under 3550.
    const r = validateArfcn('636666', '0', '48');
    expect(r.valid).toBe(false);
    expect(r.error).toMatch(/outside n48/);
  });

  it('accepts the last even ARFCN inside the band, rejects the next one up', () => {
    expect(validateArfcn('646666', '0', '48').valid).toBe(true);   // 3699.990
    const over = validateArfcn('646668', '0', '48');               // 3700.020
    expect(over.valid).toBe(false);
    expect(over.error).toMatch(/outside n48/);
  });

  it('rejects an odd ARFCN (30 kHz raster) and suggests neighbours', () => {
    const r = validateArfcn('640001', '0', '48');
    expect(r.valid).toBe(false);
    expect(r.error).toMatch(/30 kHz channel raster/);
    expect(r.error).toMatch(/640000/);
  });

  it('with a bandwidth, rejects an edge that spills below 3550 even though center is in band', () => {
    // 636668 centre 3550.02 with 20 MHz -> lower edge 3540: would transmit outside CBRS.
    const r = validateArfcn('636668', '20', '48');
    expect(r.valid).toBe(false);
    expect(r.error).toMatch(/Lower edge/);
  });

  it('with a bandwidth, rejects an upper edge past 3700', () => {
    const r = validateArfcn('646666', '20', '48');
    expect(r.valid).toBe(false);
    expect(r.error).toMatch(/Upper edge/);
  });

  it('accepts a 100 MHz cell centred at 3630 MHz (ARFCN 642000) and reports edges', () => {
    // The incident cell: 3580-3680 MHz.
    const r = validateArfcn('642000', '100', '48');
    expect(r.valid).toBe(true);
    expect(r.centerMhz).toBeCloseTo(3630, 6);
    expect(r.lowerMhz).toBeCloseTo(3580, 6);
    expect(r.upperMhz).toBeCloseTo(3680, 6);
  });

  it('100 MHz: centre 3600 fits exactly; 3650.01 pushes the upper edge past 3700', () => {
    expect(validateArfcn('640000', '100', '48').valid).toBe(true);   // 3600 -> 3550..3650 (lower edge exactly 3550)
    const r = validateArfcn('643334', '100', '48');                  // 3650.01
    expect(r.valid).toBe(false);
    expect(r.error).toMatch(/Upper edge/);
  });

  it('unknown band: only the odd-ARFCN check applies', () => {
    expect(validateArfcn('1000', '20', '99')).toEqual({ valid: true });
    expect(validateArfcn('1001', '20', '99').valid).toBe(false);
  });
});

describe('calcArfcnOptions', () => {
  it('100 MHz in n48: ten even-snapped centres 3600..3645 (3650 is dropped: its snapped upper edge exceeds 3700)', () => {
    const o = calcArfcnOptions(100, 48);
    expect(o.map(x => x.arfcn)).toEqual([
      640000, 640334, 640668, 641000, 641334, 641668, 642000, 642334, 642668, 643000,
    ]);
    expect(o.map(x => Math.round(x.centerMhz))).toEqual([3600, 3605, 3610, 3615, 3620, 3625, 3630, 3635, 3640, 3645]);
  });

  it('every suggested ARFCN is even (on the 30 kHz raster) and accepted by validateArfcn', () => {
    for (const bw of [10, 20, 40, 100] as const) {
      const o = calcArfcnOptions(bw, 48);
      expect(o.length).toBeGreaterThan(0);
      for (const x of o) {
        expect(x.arfcn % 2).toBe(0);
        expect(validateArfcn(String(x.arfcn), String(bw), '48').valid).toBe(true);
      }
    }
  });

  it('each option stays inside the band and no ARFCN is suggested twice', () => {
    for (const bw of [10, 20, 40, 100] as const) {
      const o = calcArfcnOptions(bw, 48);
      for (const x of o) {
        expect(x.lowerMhz).toBeGreaterThanOrEqual(3550 - 0.001);
        expect(x.upperMhz).toBeLessThanOrEqual(3700 + 0.001);
      }
      expect(new Set(o.map(x => x.arfcn)).size).toBe(o.length);
    }
  });

  it('40 MHz: first centre 3570 (ARFCN 638000), last 3675 (ARFCN 645000, since the snapped 3680 would overrun the band)', () => {
    const o = calcArfcnOptions(40, 48);
    expect(o[0].arfcn).toBe(638000);
    expect(o[0].lowerMhz).toBeCloseTo(3550, 6);
    expect(o[0].upperMhz).toBeCloseTo(3590, 6);
    expect(o).toHaveLength(22);
    const last = o[o.length - 1];
    expect(Math.round(last.centerMhz)).toBe(3675);
    expect(last.upperMhz).toBeLessThanOrEqual(3700.001);
  });

  it('every option keeps the whole channel inside the band', () => {
    for (const bw of [10, 20, 25, 30, 40, 50, 60, 80, 100] as const) {
      for (const o of calcArfcnOptions(bw, 48)) {
        expect(o.lowerMhz).toBeGreaterThanOrEqual(3550 - 0.01);
        expect(o.upperMhz).toBeLessThanOrEqual(3700 + 0.01);
      }
    }
  });

  it('returns [] for an unknown band', () => {
    expect(calcArfcnOptions(20, 99)).toEqual([]);
  });
});

describe('detectTddPattern', () => {
  const cases: Array<[string, string[]]> = [
    ['p82', ['3', '2', '6', '4', '1', '4', '0', '0', '0']],
    ['p31', ['1', '0', '10', '2', '1', '0', '1', '12', '0']],
    ['p41', ['3', '1', '10', '2', '0', '0', '0', '0', '0']],
    ['p55', ['1', '2', '12', '0', '0', '0', '0', '0', '0']],
    ['p73', ['3', '1', '10', '2', '1', '2', '2', '10', '2']],
    ['p64', ['3', '4', '6', '4', '1', '2', '0', '0', '0']],
  ];
  it.each(cases)('recognises %s', (key, a) => {
    expect(detectTddPattern(a[0], a[1], a[2], a[3], a[4], a[5], a[6], a[7], a[8])).toBe(key);
  });

  it('empty pattern-2 fields count as 0, so 4:1 matches with blanks', () => {
    expect(detectTddPattern('3', '1', '10', '2', '', '', '', '', '')).toBe('p41');
  });

  it('p41 vs p73 share pattern 1; np2/pattern-2 fields must disambiguate', () => {
    // Same pattern 1 numbers, differing only in pattern 2 -> must NOT collapse to p41.
    expect(detectTddPattern('3', '1', '10', '2', '1', '2', '2', '10', '2')).toBe('p73');
  });

  it('unrecognised or non-numeric input is custom', () => {
    expect(detectTddPattern('9', '9', '9', '9', '0', '0', '0', '0', '0')).toBe('custom');
    expect(detectTddPattern('', '', '', '', '', '', '', '', '')).toBe('custom');
  });
});

describe('numOrUndef', () => {
  it('keeps an explicit 0 (several verified TDD presets need it)', () => {
    expect(numOrUndef('0')).toBe(0);
  });
  it('empty and non-numeric are undefined', () => {
    expect(numOrUndef('')).toBeUndefined();
    expect(numOrUndef('x')).toBeUndefined();
  });
  it('parses integers and truncates decimals', () => {
    expect(numOrUndef('12')).toBe(12);
    expect(numOrUndef('3.9')).toBe(3);
  });
});

describe('computedPlmn', () => {
  it('this deployment: MCC 001 + two-digit MNC 01 -> 00101 (5 digits)', () => {
    expect(computedPlmn('001', '01')).toBe('00101');
  });
  it('three-digit MNC 070 stays 3 digits -> 001070, distinct from 70', () => {
    expect(computedPlmn('001', '070')).toBe('001070');
    expect(computedPlmn('001', '70')).toBe('00170');
    expect(computedPlmn('001', '70')).not.toBe(computedPlmn('001', '070'));
  });
  it('a one-digit MNC is zero-padded to two digits (width inferred, not preserved)', () => {
    expect(computedPlmn('001', '1')).toBe('00101');
  });
  it('empty mcc or mnc yields empty string', () => {
    expect(computedPlmn('', '01')).toBe('');
    expect(computedPlmn('001', '')).toBe('');
  });
});

describe('formatLastInform / getNRRfStatus', () => {
  afterEach(() => vi.useRealTimers());
  const NOW = new Date('2026-11-28T12:00:00Z');
  const ago = (s: number) => new Date(NOW.getTime() - s * 1000).toISOString();

  it('formats null, seconds, minutes, hours', () => {
    vi.useFakeTimers(); vi.setSystemTime(NOW);
    expect(formatLastInform(null)).toBe('Never');
    expect(formatLastInform(ago(59))).toBe('59s ago');
    expect(formatLastInform(ago(60))).toBe('1m ago');
    expect(formatLastInform(ago(3599))).toBe('59m ago');
    expect(formatLastInform(ago(3600))).toBe('1h ago');
    expect(formatLastInform(ago(86399))).toBe('23h ago');
    expect(formatLastInform(ago(86400))).toBe(new Date(ago(86400)).toLocaleDateString());
  });

  const dev = (lastInform: string | null, adminState: string) =>
    ({ lastInform, nrConfig: { adminState } }) as unknown as Parameters<typeof getNRRfStatus>[0];

  it('offline when never informed or stale > 5 min', () => {
    vi.useFakeTimers(); vi.setSystemTime(NOW);
    expect(getNRRfStatus(dev(null, 'UNLOCKED'))).toBe('offline');
    expect(getNRRfStatus(dev(ago(301), 'UNLOCKED'))).toBe('offline');
  });
  it('on when fresh and UNLOCKED, off when fresh and anything else', () => {
    vi.useFakeTimers(); vi.setSystemTime(NOW);
    expect(getNRRfStatus(dev(ago(10), 'UNLOCKED'))).toBe('on');
    expect(getNRRfStatus(dev(ago(10), 'LOCKED'))).toBe('off');
  });
});
