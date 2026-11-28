import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  fmtMs, fmtVal, fmtMsOrDash, fmtPct, fmtInt, fmtNum, fmtWhen, resolveRange, bucketLabeller,
} from '../twamp-format';

// Real measurements are routinely exactly 0 (jitter, loss). The formatters
// must render those as values, not as the "no data" dash.

describe('fmtMs (number | null | undefined)', () => {
  it('formats a realistic RTT with two decimals and a unit', () => {
    expect(fmtMs(12.3456)).toBe('12.35 ms');
  });
  it('renders a real 0 as 0.00 ms, not a dash', () => {
    expect(fmtMs(0)).toBe('0.00 ms');
  });
  it('renders undefined as a dash', () => {
    expect(fmtMs(undefined)).toBe('—');
  });
  it('renders null as a dash', () => {
    // null is accepted (not just undefined): API payloads carry null for "no sample",
    // and throwing a TypeError there would blank the whole table. Only a real 0 is a value.
    expect(fmtMs(null)).toBe('—');
  });
  it('renders NaN as "NaN ms" (no NaN guard)', () => {
    expect(fmtMs(NaN)).toBe('NaN ms');
  });
  it('keeps the sign of a negative value', () => {
    expect(fmtMs(-1.5)).toBe('-1.50 ms');
  });
  it('does not round or add separators to a large value', () => {
    expect(fmtMs(12345.678)).toBe('12345.68 ms');
  });
});

describe('fmtVal (number | null | undefined, digits)', () => {
  it('uses 2 digits by default', () => {
    expect(fmtVal(3.14159)).toBe('3.14');
  });
  it('honours an explicit digits argument', () => {
    expect(fmtVal(3.14159, 4)).toBe('3.1416');
  });
  it('renders a real 0 as 0.00, not a dash', () => {
    expect(fmtVal(0)).toBe('0.00');
  });
  it('renders undefined as a dash', () => {
    expect(fmtVal(undefined)).toBe('—');
  });
  it('renders null as a dash', () => {
    // null is accepted (not just undefined): API payloads carry null for "no sample",
    // and throwing a TypeError there would blank the whole table. Only a real 0 is a value.
    expect(fmtVal(null)).toBe('—');
  });
  it('renders NaN as "NaN" (no NaN guard)', () => {
    expect(fmtVal(NaN)).toBe('NaN');
  });
  it('keeps the sign of a negative value', () => {
    expect(fmtVal(-0.5)).toBe('-0.50');
  });
  it('does not add a unit or separator to a large value', () => {
    expect(fmtVal(1234.5)).toBe('1234.50');
  });
});

describe('fmtMsOrDash (number | null | undefined)', () => {
  it('formats a realistic jitter value', () => {
    expect(fmtMsOrDash(1.234)).toBe('1.23 ms');
  });
  it('renders a real 0 as 0.00 ms, not a dash', () => {
    // A 0 ms jitter is a healthy link; a dash here would hide it.
    expect(fmtMsOrDash(0)).toBe('0.00 ms');
  });
  it('renders null as a dash', () => {
    expect(fmtMsOrDash(null)).toBe('—');
  });
  it('renders undefined as a dash', () => {
    expect(fmtMsOrDash(undefined)).toBe('—');
  });
  it('renders NaN as "NaN ms" (no NaN guard)', () => {
    expect(fmtMsOrDash(NaN)).toBe('NaN ms');
  });
  it('keeps the sign of a negative value', () => {
    expect(fmtMsOrDash(-2)).toBe('-2.00 ms');
  });
  it('does not round or separate a large value', () => {
    expect(fmtMsOrDash(98765.4321)).toBe('98765.43 ms');
  });
});

describe('fmtPct (expects a 0-1 RATIO, multiplies by 100)', () => {
  it('treats 0.0123 as 1.23%', () => {
    expect(fmtPct(0.0123)).toBe('1.23%');
  });
  it('renders a real 0 as 0.00%, not a dash', () => {
    // 0% loss is the best possible result; it must read as a measurement.
    expect(fmtPct(0)).toBe('0.00%');
  });
  it('renders 1 as 100.00% (a ratio, not a percent)', () => {
    expect(fmtPct(1)).toBe('100.00%');
  });
  it('renders a value of 100 as 10000.00%, confirming it is NOT a 0-100 input', () => {
    expect(fmtPct(100)).toBe('10000.00%');
  });
  it('renders a mid fraction 0.5 as 50.00%', () => {
    expect(fmtPct(0.5)).toBe('50.00%');
  });
  it('renders null and undefined as a dash', () => {
    expect(fmtPct(null)).toBe('—');
    expect(fmtPct(undefined)).toBe('—');
  });
  it('renders NaN as "NaN%" (no NaN guard)', () => {
    expect(fmtPct(NaN)).toBe('NaN%');
  });
  it('keeps the sign of a negative value', () => {
    expect(fmtPct(-0.01)).toBe('-1.00%');
  });
});

describe('fmtInt (number | null | undefined)', () => {
  it('uses locale grouping for a realistic count', () => {
    expect(fmtInt(1234567)).toBe((1234567).toLocaleString());
  });
  it('renders a real 0 as "0", not a dash', () => {
    expect(fmtInt(0)).toBe('0');
  });
  it('renders null and undefined as a dash', () => {
    expect(fmtInt(null)).toBe('—');
    expect(fmtInt(undefined)).toBe('—');
  });
  it('renders NaN as "NaN" (no NaN guard)', () => {
    expect(fmtInt(NaN)).toBe('NaN');
  });
  it('keeps the sign of a negative value', () => {
    expect(fmtInt(-42)).toBe((-42).toLocaleString());
  });
});

describe('fmtNum (number | null | undefined, digits)', () => {
  it('formats with 2 digits by default', () => {
    expect(fmtNum(7.891)).toBe('7.89');
  });
  it('renders a real 0 as 0.00, not a dash', () => {
    expect(fmtNum(0)).toBe('0.00');
  });
  it('renders null and undefined as a dash', () => {
    expect(fmtNum(null)).toBe('—');
    expect(fmtNum(undefined)).toBe('—');
  });
  it('renders NaN as "NaN" (no NaN guard)', () => {
    expect(fmtNum(NaN)).toBe('NaN');
  });
  it('keeps the sign of a negative value', () => {
    expect(fmtNum(-3.456, 1)).toBe('-3.5');
  });
  it('does not add a unit or separator to a large value', () => {
    expect(fmtNum(99999.999, 1)).toBe('100000.0');
  });
});

describe('fmtWhen (timestamp in ms | null | undefined)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 28, 12, 0, 0));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('formats a recent timestamp with month, day and time', () => {
    const ts = new Date(2026, 10, 28, 11, 30, 0).getTime();
    expect(fmtWhen(ts)).toBe(
      new Date(ts).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
    );
  });
  it('formats an old timestamp (months back) with its own date, not "now"', () => {
    const old = new Date(2026, 0, 3, 8, 15, 0).getTime();
    const out = fmtWhen(old);
    expect(out).toBe(
      new Date(old).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
    );
    expect(out).not.toBe(fmtWhen(Date.now()));
  });
  it('renders the epoch 0 as a real date, not a dash', () => {
    expect(fmtWhen(0)).not.toBe('—');
    expect(fmtWhen(0)).toBe(
      new Date(0).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
    );
  });
  it('renders null and undefined as a dash', () => {
    expect(fmtWhen(null)).toBe('—');
    expect(fmtWhen(undefined)).toBe('—');
  });
  it('renders NaN as "Invalid Date" rather than a dash', () => {
    expect(fmtWhen(NaN)).toBe('Invalid Date');
  });
});

describe('resolveRange', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 28, 12, 0, 0));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('relative range: anchors "to" to now and walks back by ms', () => {
    const now = Date.now();
    const hour = 60 * 60 * 1000;
    expect(resolveRange({ type: 'relative', ms: hour, label: '1h' })).toEqual({ from: now - hour, to: now });
  });
  it('relative range re-anchors when the clock moves', () => {
    const hour = 60 * 60 * 1000;
    const first = resolveRange({ type: 'relative', ms: hour, label: '1h' });
    vi.setSystemTime(new Date(2026, 10, 28, 13, 0, 0));
    const second = resolveRange({ type: 'relative', ms: hour, label: '1h' });
    expect(second.to - first.to).toBe(hour);
  });
  it('absolute range: returns the fixed from/to regardless of the clock', () => {
    const from = new Date(2026, 0, 1, 0, 0, 0);
    const to = new Date(2026, 0, 2, 0, 0, 0);
    expect(resolveRange({ type: 'absolute', from, to, label: 'fixed' })).toEqual({
      from: from.getTime(),
      to: to.getTime(),
    });
  });
});

describe('bucketLabeller', () => {
  const ts = new Date(2026, 10, 28, 9, 5, 0).getTime();
  const timeOnly = { hour: '2-digit', minute: '2-digit' } as const;
  const dateAndTime = { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' } as const;

  it('under 24h: labels with time only', () => {
    const from = ts - 60 * 60 * 1000;
    expect(bucketLabeller(from, ts)(ts)).toBe(new Date(ts).toLocaleString(undefined, timeOnly));
  });
  it('exactly 24h: switches to date + time (threshold is inclusive)', () => {
    const from = ts - 24 * 60 * 60 * 1000;
    expect(bucketLabeller(from, ts)(ts)).toBe(new Date(ts).toLocaleString(undefined, dateAndTime));
  });
  it('over 24h: labels with date + time', () => {
    const from = ts - 7 * 24 * 60 * 60 * 1000;
    expect(bucketLabeller(from, ts)(ts)).toBe(new Date(ts).toLocaleString(undefined, dateAndTime));
  });
  it('just under 24h by one ms stays on time-only', () => {
    const from = ts - 24 * 60 * 60 * 1000 + 1;
    expect(bucketLabeller(from, ts)(ts)).toBe(new Date(ts).toLocaleString(undefined, timeOnly));
  });
});
