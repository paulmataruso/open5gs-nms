import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { generateICCID, decodeICCID, randomHex, generateIMSI } from '../SubscriberPage';

// Independent reference Luhn validator (the real rule: from the rightmost digit
// of the FULL number, which is the check digit, double every second digit).
function luhnValid(num: string): boolean {
  let sum = 0;
  for (let i = num.length - 1, pos = 0; i >= 0; i--, pos++) {
    let d = Number(num[i]);
    if (pos % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

// Real Luhn check digit for a payload: the payload's rightmost digit IS doubled.
function luhnCheckDigit(payload: string): number {
  let sum = 0;
  for (let i = payload.length - 1, pos = 0; i >= 0; i--, pos++) {
    let d = Number(payload[i]);
    if (pos % 2 === 0) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return (10 - (sum % 10)) % 10;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('reference Luhn sanity', () => {
  it('matches the well-known Wikipedia example 7992739871 -> 3', () => {
    // Guards the reference implementation itself so the tests below mean something.
    expect(luhnCheckDigit('7992739871')).toBe(3);
    expect(luhnValid('79927398713')).toBe(true);
  });
});

describe('generateICCID', () => {
  beforeEach(() => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5); // every random digit -> 5
  });

  it('is 20 digits for a 3-digit MCC + 2-digit issuer (19 payload + 1 check)', () => {
    const iccid = generateICCID('001', '01');
    expect(iccid).toMatch(/^\d{20}$/);
  });

  it('stays 20 digits when the issuer is 3 digits (account shrinks to compensate)', () => {
    expect(generateICCID('310', '260')).toMatch(/^\d{20}$/);
  });

  it('starts with MII 89, then the MCC, then the issuer', () => {
    expect(generateICCID('001', '01').startsWith('8900101')).toBe(true);
  });

  it('uses a caller-supplied account number verbatim instead of random digits', () => {
    const iccid = generateICCID('001', '01', '1234567890123');
    // The supplied account is NOT length-adjusted: 7 prefix + 13 account + 1 check = 21 here.
    expect(iccid.slice(0, -1)).toBe('89' + '001' + '01' + '1234567890123');
    expect(iccid).toHaveLength(21);
  });

  it('is deterministic once Math.random is stubbed', () => {
    expect(generateICCID('001', '01')).toBe(generateICCID('001', '01'));
  });

  it('left-pads a 1-digit MCC to a 2-digit country code', () => {
    const iccid = generateICCID('1', '01');
    expect(iccid.startsWith('890101')).toBe(true);
  });

  it('check digit is the single trailing digit 0-9', () => {
    const iccid = generateICCID('001', '01');
    expect(Number(iccid[iccid.length - 1])).toBeGreaterThanOrEqual(0);
    expect(Number(iccid[iccid.length - 1])).toBeLessThanOrEqual(9);
  });

  it('produces an ICCID that passes a real Luhn check', () => {
    // ICCIDs are Luhn-validated per ITU-T E.118, so an SIM/eSIM tool that
    // verifies the check digit must accept what this generator emits. This
    // failed before the parity fix: the generator used the parity for
    // VALIDATING a number that already carries its check digit, so it never
    // doubled the rightmost payload digit.
    for (const acct of ['1234567890123', '0000000000000', '9999999999999', '5555555555555']) {
      expect(luhnValid(generateICCID('001', '01', acct))).toBe(true);
    }
  });

  it('agrees with an independent reference check-digit implementation', () => {
    // luhnCheckDigit is written from the published rule, independently of the
    // product code, so this catches a parity flip rather than restating it.
    const iccid = generateICCID('001', '01', '1234567890123');
    expect(Number(iccid.slice(-1))).toBe(luhnCheckDigit(iccid.slice(0, -1)));
  });

  it('matches the published worked example', () => {
    // Wikipedia's canonical Luhn example: payload 7992739871 -> check digit 3.
    // Anchors the reference implementation itself to a third-party figure so
    // both sides of the comparison above cannot drift together.
    expect(luhnCheckDigit('7992739871')).toBe(3);
    expect(luhnValid('79927398713')).toBe(true);
  });
});

describe('decodeICCID', () => {
  it('splits a 20-digit ICCID into its five display fields', () => {
    expect(decodeICCID('89' + '001' + '01' + '123456789012' + '7')).toBe(
      'MII:89 | Country:001 | Issuer:01 | Account:123456789012 | Check:7',
    );
  });

  it('round-trips the prefix, account and check digit of a generated ICCID', () => {
    // The default 2-digit-issuer case is the only one that round-trips, which is
    // what the generator produces for this deployment (MCC 001, issuer 01).
    const iccid = generateICCID('001', '01', '123456789012');
    expect(decodeICCID(iccid)).toBe(
      `MII:89 | Country:001 | Issuer:01 | Account:123456789012 | Check:${iccid.slice(-1)}`,
    );
  });

  it('rejects anything shorter than 10 characters', () => {
    expect(decodeICCID('')).toBe('Invalid ICCID');
    expect(decodeICCID('890010112')).toBe('Invalid ICCID');       // 9 chars
    expect(decodeICCID('8900101123')).not.toBe('Invalid ICCID');  // 10 chars
  });

  it('does no digit validation at all, so it decodes non-numeric input', () => {
    // Pins a real limitation: this is a display aid, NOT a validator. Anything
    // treating a successful decode as "this ICCID is valid" is wrong.
    expect(decodeICCID('ABCDEFGHIJKL')).toBe(
      'MII:AB | Country:CDE | Issuer:FG | Account:HIJK | Check:L',
    );
  });

  it('MISATTRIBUTES fields for a 3-digit issuer (fixed offsets, known limitation)', () => {
    // The offsets are hardcoded for a 2-digit issuer, so a 3-digit-issuer ICCID
    // shows the issuer's last digit as the first account digit. generateICCID
    // CAN emit such an ICCID, so the two are inconsistent by construction.
    const iccid = generateICCID('001', '070', '12345678901');
    expect(decodeICCID(iccid)).toContain('Issuer:07');
    expect(decodeICCID(iccid)).toContain('Account:012345678901');
  });
});

describe('randomHex', () => {
  it('returns `length` uppercase hex characters', () => {
    for (const n of [8, 16, 32]) {
      const out = randomHex(n);
      expect(out).toHaveLength(n);
      expect(out).toMatch(/^[0-9A-F]+$/);
    }
  });

  it('uses crypto.getRandomValues, not Math.random', () => {
    // Ki/OPc are real SIM secrets, so the source of randomness is the point:
    // Math.random is not cryptographically secure and must never back these.
    const spy = vi.spyOn(crypto, 'getRandomValues');
    const mathSpy = vi.spyOn(Math, 'random');
    randomHex(32);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(mathSpy).not.toHaveBeenCalled();
  });

  it('zero-pads each byte, so a low byte never shortens the output', () => {
    vi.spyOn(crypto, 'getRandomValues').mockImplementation((buf) => {
      (buf as Uint8Array).fill(0x05);
      return buf;
    });
    expect(randomHex(8)).toBe('05050505');
  });

  it('returns length-1 characters for an odd length (pinned quirk)', () => {
    // length/2 truncates, so an odd request is silently one character short.
    // Harmless today -- every caller passes 32 or 16 -- but a new caller
    // passing an odd length would get a shorter secret than it asked for.
    expect(randomHex(7)).toHaveLength(6);
  });
});

describe('generateIMSI', () => {
  it('is always 15 digits and starts with MCC then MNC', () => {
    const imsi = generateIMSI('001', '01');
    expect(imsi).toHaveLength(15);
    expect(imsi.startsWith('00101')).toBe(true);
    expect(imsi).toMatch(/^\d{15}$/);
  });

  it('preserves a 2-digit MNC instead of padding it to 3', () => {
    // THE LOAD-BEARING CASE. An IMSI carries the MNC at its REAL width; only an
    // FQDN pads to 3. This deployment is MCC 001 / MNC 01, so a padded MNC
    // would put every subscriber in PLMN 001-001 -- a real bug this project has
    // already been bitten by. 10-digit MSIN = 15 - 3 - 2.
    const imsi = generateIMSI('001', '01');
    expect(imsi.slice(0, 5)).toBe('00101');
    expect(imsi.slice(0, 6)).not.toBe('001001');
    expect(imsi.slice(5)).toHaveLength(10);
  });

  it('keeps a 3-digit MNC distinct from its 2-digit lookalike', () => {
    // '70' and '070' are DIFFERENT networks. Both must stay 15 digits, with the
    // MSIN absorbing the width difference.
    const two = generateIMSI('001', '70');
    const three = generateIMSI('001', '070');
    expect(two.slice(0, 5)).toBe('00170');
    expect(three.slice(0, 6)).toBe('001070');
    expect(two).toHaveLength(15);
    expect(three).toHaveLength(15);
    expect(three.slice(6)).toHaveLength(9);
  });

  it('fills the MSIN with digits only', () => {
    expect(generateIMSI('001', '01').slice(5)).toMatch(/^\d{10}$/);
  });
});
