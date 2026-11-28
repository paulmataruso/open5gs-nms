// Display formatters and time-range helpers for the TWAMP page. Kept out of
// TwampPage.tsx so that file exports only components and Vite Fast Refresh
// keeps working.
import type { TimeRangeValue } from '../components/common/TimeRangePicker';

export function fmtMs(v: number | null | undefined): string {
  return v === null || v === undefined ? '—' : `${v.toFixed(2)} ms`;
}

export function fmtVal(v: number | null | undefined, digits = 2): string {
  return v === null || v === undefined ? '—' : v.toFixed(digits);
}

export function fmtMsOrDash(v: number | null | undefined): string {
  return v === null || v === undefined ? '—' : `${v.toFixed(2)} ms`;
}

export function fmtPct(v: number | null | undefined): string {
  return v === null || v === undefined ? '—' : `${(v * 100).toFixed(2)}%`;
}

// Relative ranges re-anchor to "now" on every load; absolute ranges are fixed.
export function resolveRange(timeRange: TimeRangeValue): { from: number; to: number } {
  if (timeRange.type === 'absolute') return { from: timeRange.from.getTime(), to: timeRange.to.getTime() };
  const to = Date.now();
  return { from: to - timeRange.ms, to };
}

// >= 24h, not "wider than ~1.5 days" — see the matching comment in
// TrafficHistoryPage.tsx. Same latent bug here (a date-less "HH:MM" label
// lets the first and last point of an exactly-24h window collide, breaking
// the drag-to-zoom ReferenceArea) — this page's own default history range is
// also exactly 24h. It happens not to have been hit yet only because the
// server-side auto-bucketing here doesn't always land the first/last bucket
// on the same wall-clock minute the way Traffic History's clean 15-minute-
// aligned buckets do — that's luck, not a fix, so it gets the same threshold.
export function bucketLabeller(from: number, to: number): (ts: number) => string {
  const showDate = to - from >= 24 * 60 * 60 * 1000;
  return ts => new Date(ts).toLocaleString(undefined, showDate
    ? { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }
    : { hour: '2-digit', minute: '2-digit' });
}

export function fmtInt(v: number | null | undefined): string {
  return v === null || v === undefined ? '—' : v.toLocaleString();
}

export function fmtNum(v: number | null | undefined, digits = 2): string {
  return v === null || v === undefined ? '—' : v.toFixed(digits);
}

export function fmtWhen(ms: number | null | undefined): string {
  return ms === null || ms === undefined
    ? '—'
    : new Date(ms).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}
