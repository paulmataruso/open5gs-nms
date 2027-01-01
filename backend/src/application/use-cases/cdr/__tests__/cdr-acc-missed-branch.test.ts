import * as fs from 'fs';
import * as path from 'path';
import { missedRowIsFinal } from '../cdr-sync-monitor';

// VM140 upgrade retest (2027-01-01), a VoNR call to the PSTN gateway's echo
// test on the EasyCore S-CSCF: the I-CSCF answered the first branch 604 (the
// HSS does not know 500), failure_route[ONNET_failure] broke out to the PSTN
// gateway, and Asterisk answered. acc logged the 604 to missed_calls and then
// NOT the INVITE 200, because on_missed() resets db_missed_flag -- the same
// flag as db_flag -- and the Call History row read 'failed' for an answered
// call.

const TEMPLATES = path.join(__dirname, '..', '..', '..', '..', 'config', 'ims-templates');

function modparam(cfg: string, name: string): string | undefined {
  const m = new RegExp(`^modparam\\("acc",\\s*"${name}",\\s*(\\w+)\\)`, 'm').exec(cfg);
  return m?.[1];
}

describe.each(['legacy', 'easycore'])('%s S-CSCF acc flags', (stack) => {
  const cfg = fs.readFileSync(path.join(TEMPLATES, stack, 'kamailio_scscf', 'kamailio_scscf.cfg'), 'utf-8');
  const define = (name: string): string | undefined => new RegExp(`^#!define ${name} (\\d+)$`, 'm').exec(cfg)?.[1];

  it('accounts answers and failed branches with different flags', () => {
    const acct = modparam(cfg, 'db_flag');
    const missed = modparam(cfg, 'db_missed_flag');
    expect(acct).toBeDefined();
    expect(missed).toBeDefined();
    expect(define(acct as string)).toBeDefined();
    expect(define(missed as string)).toBeDefined();
    expect(define(missed as string)).not.toBe(define(acct as string));
  });

  it('sets both flags wherever accounting is switched on', () => {
    const acct = modparam(cfg, 'db_flag') as string;
    const missed = modparam(cfg, 'db_missed_flag') as string;
    const setsAcct = cfg.split('\n').filter(l => l.trim() === `setflag(${acct});`).length;
    expect(setsAcct).toBeGreaterThan(0);
    expect(cfg.split('\n').filter(l => l.trim() === `setflag(${missed});`).length).toBe(setsAcct);
  });
});

describe('missedRowIsFinal', () => {
  it('ignores a failed branch of a call that was answered on another branch', () => {
    expect(missedRowIsFinal([{ method: 'INVITE' }, { method: 'BYE' }])).toBe(false);
    expect(missedRowIsFinal([{ method: 'INVITE' }])).toBe(false);
  });
  it('keeps a missed row when the call was never answered', () => {
    expect(missedRowIsFinal([])).toBe(true);
    expect(missedRowIsFinal([{ method: 'BYE' }])).toBe(true);
  });
});
