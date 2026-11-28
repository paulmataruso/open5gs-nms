import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { callDuration, outcome, fmtSpan } from '../FullCallsCard';
import type { CallSummary } from '../../../api/sipTrace';

const NOW = new Date('2026-01-01T12:00:00Z');
const iso = (secOffset: number) => new Date(NOW.getTime() + secOffset * 1000).toISOString();

const call = (over: Partial<CallSummary>): CallSummary => ({
  callId: 'c', startTime: iso(-300), endTime: iso(-295), messageCount: 5, sources: [], ...over,
}) as CallSummary;

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
afterEach(() => { vi.useRealTimers(); });

describe('fmtSpan', () => {
  it.each([
    [0, '0s'], [999, '0s'], [5000, '5s'], [59999, '59s'],
    [60000, '1m00s'], [125000, '2m05s'], [3599000, '59m59s'],
    [3600000, '1h00m00'], [3725000, '1h02m05'],
  ])('%i ms -> %s', (ms, s) => { expect(fmtSpan(ms)).toBe(s); });
  it('negative span (clock skew) renders a dash, not a negative number', () => {
    expect(fmtSpan(-1)).toBe('—');
  });
});

describe('outcome', () => {
  it('answered with no BYE is In progress, not a frozen "Answered"', () => {
    expect(outcome(call({ answerTime: iso(-100), lastStatus: 200 }))).toEqual({ text: 'In progress', tone: 'ok' });
  });
  it('answered and hung up reads Answered/ok', () => {
    expect(outcome(call({ answerTime: iso(-100), terminatedAt: iso(-10), lastStatus: 200 })))
      .toEqual({ text: 'Answered', tone: 'ok' });
  });
  it('no status yet is Ringing/dim', () => {
    expect(outcome(call({ lastStatus: undefined }))).toEqual({ text: 'Ringing', tone: 'dim' });
  });
  it('provisional status is dim', () => {
    expect(outcome(call({ lastStatus: 180 }))).toEqual({ text: '180', tone: 'dim' });
  });
  it.each([[486, 'Busy'], [487, 'Cancelled'], [603, 'Declined'], [404, 'Not found'], [480, 'Unavailable'], [408, 'Timed out']])(
    '%i is bad with plain wording', (code, text) => {
      expect(outcome(call({ lastStatus: code, terminatedAt: iso(-1) }))).toEqual({ text, tone: 'bad' });
    });
  it('redirect is warn; unknown code shown numerically', () => {
    expect(outcome(call({ lastStatus: 302 }))).toEqual({ text: '302', tone: 'warn' });
    expect(outcome(call({ lastStatus: 503 }))).toEqual({ text: '503', tone: 'bad' });
  });
});

describe('callDuration', () => {
  it('measures answer->hangup, NOT first->last message (SIP is silent during the conversation)', () => {
    // INVITE at -300, ACK (last captured message) at -295, answered at -290, BYE at -110:
    // talk time is 180s; first->last would wrongly say 5s.
    const d = callDuration(call({
      startTime: iso(-300), endTime: iso(-295), answerTime: iso(-290), terminatedAt: iso(-110),
    }));
    expect(d.text).toBe('3m00s');
    expect(d.live).toBe(false);
  });

  it('excludes ring time from talk time', () => {
    const d = callDuration(call({ startTime: iso(-100), answerTime: iso(-60), terminatedAt: iso(-50) }));
    expect(d.text).toBe('10s');
  });

  it('in-progress call counts up from answer and is live', () => {
    const d = callDuration(call({ startTime: iso(-300), endTime: iso(-295), answerTime: iso(-185) }));
    expect(d.text).toBe('3m05s');
    expect(d.live).toBe(true);
    expect(d.title).toMatch(/No BYE/);
    vi.advanceTimersByTime(10_000);
    expect(callDuration(call({ answerTime: iso(-185) })).text).toBe('3m15s');
  });

  it('answered and hung up in the same instant is 0s', () => {
    expect(callDuration(call({ answerTime: iso(-10), terminatedAt: iso(-10) })).text).toBe('0s');
  });

  it('cancelled/rejected call reports ringing time, not a call length', () => {
    const d = callDuration(call({ startTime: iso(-30), terminatedAt: iso(-22), lastStatus: 487 }));
    expect(d.text).toBe('8s ringing');
    expect(d.live).toBe(false);
  });

  it('still-ringing call is live and counts to now', () => {
    const d = callDuration(call({ startTime: iso(-4) }));
    expect(d.text).toBe('4s ringing');
    expect(d.live).toBe(true);
  });
});
