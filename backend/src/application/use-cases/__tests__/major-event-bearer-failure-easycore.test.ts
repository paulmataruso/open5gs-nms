import { execFileSync } from 'child_process';
import { classifyMajorEvent, MAJOR_EVENT_GREP_PATTERNS } from '../major-event-classifier';

// The E-RAB setup failure warning, as each core writes it. The EasyCore line
// is copied verbatim from this host's mme.log (2026-12-31, after the cutover).
const STOCK = '12/24 10:00:00.000: [mme] WARNING:     Cause[Group:1 Cause:37] (../src/mme/s1ap-handler.c:1885)';
const EASYCORE = '12/31 10:12:13.930: [mme] WARNING:     Cause[Group:1 Cause:27] (../src/src/mme/s1ap-handler.c:1850)';
// Same shape, other handlers: routine releases must never count as failures.
const NEAR_MISSES = [
  '12/31 10:12:13.930: [mme] WARNING:     Cause[Group:1 Cause:20] (../src/src/mme/s1ap-handler.c:4949)',
  '12/31 10:12:13.930: [mme] WARNING:     Cause[Group:1 Cause:20] (../src/mme/s1ap-handler.c:2105)',
  '12/31 10:12:13.930: [mme] WARNING:     Cause[Group:1 Cause:27] (../src/mme/s1ap-handler.c:1850)',
  '12/31 10:12:13.930: [mme] WARNING:     Cause[Group:1 Cause:27] (../src/src/mme/s1ap-handler.c:1885)',
];

const grepMatches = (line: string): boolean => {
  try { execFileSync('grep', ['-qE', MAJOR_EVENT_GREP_PATTERNS.mme], { input: line + '\n' }); return true; } catch { return false; }
};

describe('bearer_setup_failure on both cores', () => {
  it.each([['stock c0ec755', STOCK], ['EasyCore', EASYCORE]])('classifies the %s E-RAB failure line', (_n, line) => {
    expect(classifyMajorEvent(line, 'mme')?.type).toBe('bearer_setup_failure');
    expect(grepMatches(line)).toBe(true);
  });

  it.each(NEAR_MISSES)('does not classify %s', line => {
    expect(classifyMajorEvent(line, 'mme')?.type).not.toBe('bearer_setup_failure');
    expect(grepMatches(line)).toBe(false);
  });
});
