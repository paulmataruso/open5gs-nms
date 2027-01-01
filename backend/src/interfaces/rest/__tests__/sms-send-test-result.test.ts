import { vtySendSmsResult } from '../sms-controller';

// Captured from osmo-msc 2027-01-01: the API answered success:true to this.
const NOT_ATTACHED = 'subscriber msisdn 15550099902 sms sender msisdn 15550099901 send baseline test\r\n'
  + '% No subscriber found for msisdn 15550099902\r\nOsmoMSC# \r\nOsmoMSC#';

describe('vtySendSmsResult', () => {
  it('reports the VTY refusal for a subscriber that is not attached', () => {
    expect(vtySendSmsResult(NOT_ATTACHED)).toEqual({ ok: false, error: 'No subscriber found for msisdn 15550099902' });
  });
  it('still reports the refusals it always caught', () => {
    expect(vtySendSmsResult('x\r\n% Unknown command.\r\nOsmoMSC#').ok).toBe(false);
    expect(vtySendSmsResult('Traceback (most recent call last):').ok).toBe(false);
  });
  it('accepts a command the VTY took without complaint', () => {
    expect(vtySendSmsResult('subscriber msisdn 1 sms sender msisdn 2 send hi\r\nOsmoMSC# ')).toEqual({ ok: true });
  });
});
