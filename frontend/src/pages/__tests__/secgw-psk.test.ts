import { describe, it, expect, vi, afterEach } from 'vitest';
import { generateNokiaPsk, nokiaPskError, generateRandomPsk, randChar, optionLabel } from '../secgw-psk';

afterEach(() => { vi.restoreAllMocks(); });

describe('nokiaPskError', () => {
  it('accepts a compliant PSK', () => {
    expect(nokiaPskError('Abcd12!x')).toBeNull();
  });
  it.each([
    ['too short', 'Ab1!2cd', /8-128/],
    ['too long', 'Ab1!' + 'cD2x'.repeat(40), /8-128/],
    ['space', 'Abc 12!x', /spaces/],
    ['quote', 'Abc"12!x', /quotation/],
    ['one digit', 'Abcdef1!x', /2 digits/],
    ['no upper', 'abcd12!x', /upper and lower/],
    ['no lower', 'ABCD12!X', /upper and lower/],
    ['no special', 'Abcd12xy', /non-alphanumeric/],
    ['repeat', 'Abcd12!!x', /twice in a row/],
  ])('rejects %s', (_n, psk, re) => {
    expect(nokiaPskError(psk)).toMatch(re);
  });
  it('boundary lengths 8 and 128 are accepted', () => {
    expect(nokiaPskError('Ab12!cde')).toBeNull();
    const long = 'Ab1!2c'.repeat(22).slice(0, 128);
    expect(long).toHaveLength(128);
    expect(nokiaPskError(long)).toBeNull();
  });
});

describe('generateNokiaPsk', () => {
  it('agrees with the validator over 200 unstubbed runs (20 chars, no ambiguous chars)', () => {
    // Generator and validator must never disagree: a PSK the radio rejects is useless.
    for (let i = 0; i < 200; i++) {
      const p = generateNokiaPsk();
      expect(nokiaPskError(p)).toBeNull();
      expect(p).toHaveLength(20);
      expect(p).not.toMatch(/[0O1lI\s"']/);
    }
  });

  it('retries rejected candidates (rejection sampling)', () => {
    // First 20 draws all 'a' (fails: no digits etc.), then a varied sequence.
    const spy = vi.spyOn(crypto, 'getRandomValues').mockImplementation(((arr: Uint32Array) => {
      const n = spy.mock.calls.length;
      arr[0] = n <= 20 ? 0 : (Math.imul(n, 2654435761) >>> 7); // scrambled, repeat-free enough
      return arr;
    }) as typeof crypto.getRandomValues);
    const p = generateNokiaPsk();
    expect(nokiaPskError(p)).toBeNull();
    expect(spy.mock.calls.length).toBeGreaterThan(20);
  });

  it('throws rather than return an unvalidated PSK if sampling never succeeds', () => {
    vi.spyOn(crypto, 'getRandomValues').mockImplementation(((arr: Uint32Array) => {
      arr[0] = 0; return arr;
    }) as typeof crypto.getRandomValues);
    expect(() => generateNokiaPsk()).toThrow(/complexity/);
  });
});

describe('generateRandomPsk', () => {
  it('is 64 lowercase hex chars (32 bytes) and varies', () => {
    const a = generateRandomPsk();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(generateRandomPsk()).not.toBe(a);
  });
  it('zero-pads single-digit bytes', () => {
    vi.spyOn(crypto, 'getRandomValues').mockImplementation(((arr: Uint8Array) => {
      arr.fill(1); return arr;
    }) as typeof crypto.getRandomValues);
    expect(generateRandomPsk()).toBe('01'.repeat(32));
  });
});

describe('randChar', () => {
  it('indexes the set by random value modulo its length', () => {
    vi.spyOn(crypto, 'getRandomValues').mockImplementation(((arr: Uint32Array) => {
      arr[0] = 7; return arr;
    }) as typeof crypto.getRandomValues);
    expect(randChar('abc')).toBe('b'); // 7 % 3 = 1
  });
  it('always returns a member of the set', () => {
    for (let i = 0; i < 100; i++) expect('xyz').toContain(randChar('xyz'));
  });
});

describe('optionLabel', () => {
  const opts = [{ label: 'AES-256', value: 'aes256' }, { label: 'AES-128', value: 'aes128' }];
  it('returns the label for a known value', () => {
    expect(optionLabel(opts, 'aes128')).toBe('AES-128');
  });
  it('falls back to the raw value when unknown', () => {
    expect(optionLabel(opts, 'des')).toBe('des');
  });
});
