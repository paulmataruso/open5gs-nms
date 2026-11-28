import { describe, it, expect, vi, afterEach } from 'vitest';
import { fmtBytes, fmtMbps, fmtAgo } from '../format';

/**
 * The three formatters the mobile pages and CallDebugCard share. They look
 * trivial and are not: each carries a unit-escalation loop or a precision
 * switch, and all three have to render something sane for a value the backend
 * could not supply. An operator reading a phone screen cannot tell a wrong
 * number from a right one, so these are pinned at their boundaries.
 */

afterEach(() => { vi.useRealTimers(); });

describe('fmtBytes', () => {
  it('renders an em dash for a value that is absent or not a number', () => {
    // A metric the backend had nothing for must not render as "0 B", which
    // reads as a real measurement of zero.
    for (const v of [null, undefined, NaN, Infinity, -Infinity]) {
      expect(fmtBytes(v as number)).toBe('—');
    }
  });

  it('stays in bytes below the first boundary', () => {
    expect(fmtBytes(0)).toBe('0 B');
    expect(fmtBytes(1023)).toBe('1023 B');
  });

  it('escalates exactly at 1024, not at 1000', () => {
    // Binary units -- 1000 B must still be bytes.
    expect(fmtBytes(1000)).toBe('1000 B');
    expect(fmtBytes(1024)).toBe('1.0 KB');
  });

  it('switches from one decimal to whole numbers at 10', () => {
    // Below 10 the decimal carries real information; above it, it is noise on
    // a narrow screen.
    expect(fmtBytes(9.9 * 1024)).toBe('9.9 KB');
    expect(fmtBytes(10 * 1024)).toBe('10 KB');
  });

  it('walks the whole unit ladder', () => {
    expect(fmtBytes(1024 ** 2)).toBe('1.0 MB');
    expect(fmtBytes(1024 ** 3)).toBe('1.0 GB');
    expect(fmtBytes(1024 ** 4)).toBe('1.0 TB');
    expect(fmtBytes(1024 ** 5)).toBe('1.0 PB');
  });

  it('clamps at the largest unit instead of running off the end', () => {
    // The loop is bounded by units.length - 1; without that it would index
    // past the array and render "undefined".
    const huge = fmtBytes(1024 ** 8);
    expect(huge).toContain('PB');
    expect(huge).not.toContain('undefined');
    expect(huge).not.toContain('NaN');
  });

  it('does not invent a unit for a negative value', () => {
    // Counters should never go backwards, but a delta computed across a
    // counter reset can. It must not render as a confident large unit.
    expect(fmtBytes(-5)).toBe('-5 B');
  });
});

describe('fmtMbps', () => {
  it('renders an em dash for an absent or non-finite value', () => {
    for (const v of [null, undefined, NaN, Infinity]) {
      expect(fmtMbps(v as number)).toBe('—');
    }
  });

  it('uses decimal thousands, unlike fmtBytes', () => {
    // Throughput is decimal (1000 Mbps = 1 Gbps) where storage is binary.
    // Having both in one file is exactly how one gets applied to the other.
    expect(fmtMbps(999)).toBe('999.0 Mbps');
    expect(fmtMbps(1000)).toBe('1.0 Gbps');
  });

  it('keeps two decimals below 10 and one above', () => {
    // A slow link is the case where the second decimal matters.
    expect(fmtMbps(0.05)).toBe('0.05 Mbps');
    expect(fmtMbps(9.99)).toBe('9.99 Mbps');
    expect(fmtMbps(10)).toBe('10.0 Mbps');
  });

  it('renders a genuine zero as a measurement, not as absent', () => {
    expect(fmtMbps(0)).toBe('0.00 Mbps');
  });
});

describe('fmtAgo', () => {
  const at = (iso: string, now: string): string => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(now));
    return fmtAgo(iso);
  };

  it('renders an em dash for absent or unparseable input', () => {
    expect(fmtAgo(null)).toBe('—');
    expect(fmtAgo(undefined)).toBe('—');
    expect(fmtAgo('not a date')).toBe('—');
  });

  it('crosses each unit boundary exactly once', () => {
    const now = '2026-11-28T12:00:00Z';
    expect(at('2026-11-28T11:59:01Z', now)).toBe('59s');
    expect(at('2026-11-28T11:59:00Z', now)).toBe('1m');
    expect(at('2026-11-28T11:00:01Z', now)).toBe('59m');
    expect(at('2026-11-28T11:00:00Z', now)).toBe('1h');
    expect(at('2026-11-27T12:00:01Z', now)).toBe('23h');
    expect(at('2026-11-27T12:00:00Z', now)).toBe('1d');
  });

  it('floors rather than rounds, so nothing reads as further in the past', () => {
    expect(at('2026-11-28T11:58:30Z', '2026-11-28T12:00:00Z')).toBe('1m');
  });

  it('clamps a future timestamp to 0s instead of showing a negative age', () => {
    // Clock skew between this host and a radio is routine, and "-4s" on a
    // phone screen reads as a bug in the NMS.
    expect(at('2026-11-28T12:00:30Z', '2026-11-28T12:00:00Z')).toBe('0s');
  });

  it('accepts the three input shapes its signature allows', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-28T12:00:00Z'));
    const ms = new Date('2026-11-28T11:58:00Z').getTime();
    expect(fmtAgo(ms)).toBe('2m');
    expect(fmtAgo(new Date(ms))).toBe('2m');
    expect(fmtAgo('2026-11-28T11:58:00Z')).toBe('2m');
  });
});
