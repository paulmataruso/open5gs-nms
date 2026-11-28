// Outcome and duration helpers for a captured call summary. Kept out of
// FullCallsCard.tsx so that file exports only components and Vite Fast Refresh
// keeps working.
import type { CallSummary } from '../../api/sipTrace';

/** Plain words for the outcomes that actually come up, code otherwise. */
const OUTCOME: Record<number, string> = {
  200: 'Answered',
  404: 'Not found',
  408: 'Timed out',
  480: 'Unavailable',
  486: 'Busy',
  487: 'Cancelled',
  603: 'Declined',
};

export function outcome(c: CallSummary): { text: string; tone: 'ok' | 'warn' | 'bad' | 'dim' } {
  // Answered with no BYE yet: the call is UP. This used to read "Answered"
  // beside a frozen 5-second duration, which described a call that had
  // already ended -- the opposite of what was happening.
  if (c.answerTime && !c.terminatedAt) return { text: 'In progress', tone: 'ok' };
  const status = c.lastStatus;
  if (status === undefined) return { text: 'Ringing', tone: 'dim' };
  const text = OUTCOME[status] ?? String(status);
  if (status < 200) return { text, tone: 'dim' };
  if (status < 300) return { text, tone: 'ok' };
  if (status < 400) return { text, tone: 'warn' };
  return { text, tone: 'bad' };
}

export function fmtSpan(ms: number): string {
  if (ms < 0) return '—';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const ss = String(s % 60).padStart(2, '0');
  return m < 60 ? `${m}m${ss}s` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m${ss}`;
}

/**
 * How long the call lasted -- counting up while it is still up.
 *
 * Deliberately NOT last-message-minus-first-message, which is what this
 * column used to show. SIP goes completely silent for the duration of a
 * conversation, so on a live call the last message is the ACK and that
 * subtraction yields the SETUP time: a real 3-minute call reported as 5
 * seconds. Talk time is measured from the ANSWER, not from the INVITE, so
 * however long it rang is not counted as conversation.
 */
export function callDuration(c: CallSummary): { text: string; live: boolean; title: string } {
  if (c.answerTime) {
    const from = new Date(c.answerTime).getTime();
    if (c.terminatedAt) {
      return {
        text: fmtSpan(new Date(c.terminatedAt).getTime() - from),
        live: false,
        title: 'Total call length, from answer to hangup.',
      };
    }
    return {
      text: fmtSpan(Date.now() - from),
      live: true,
      title: 'Call in progress — counting up from the answer. No BYE has been captured yet.',
    };
  }
  // Never answered, so there is no call length to report. What there is, is
  // how long it rang -- which is the useful number for a call that failed.
  const from = new Date(c.startTime).getTime();
  const to = c.terminatedAt ? new Date(c.terminatedAt).getTime() : Date.now();
  return {
    text: `${fmtSpan(to - from)} ringing`,
    live: !c.terminatedAt,
    title: c.terminatedAt
      ? 'Never answered — time from the INVITE to the final response.'
      : 'Still ringing — no answer yet.',
  };
}
