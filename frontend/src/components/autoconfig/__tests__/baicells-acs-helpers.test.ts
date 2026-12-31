import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  crossCheckGrant, mergeGrantRanges, validateMmePoolTable, nextFreeMmePoolIndex, formatLastInform,
} from '../baicells-acs-helpers';

type Radio = Parameters<typeof crossCheckGrant>[0];
type Grant = Parameters<typeof crossCheckGrant>[1][number];

const radio = (o: Record<string, unknown> = {}) =>
  ({ serial: 'SN1', sasFccId: '', sasEnableMode: '2', earfcn: '', ...o }) as unknown as Radio;
// low/high are Hz, as EasySASBench stores them.
const grant = (lowMhz: number, highMhz: number, o: Record<string, unknown> = {}) =>
  ({
    serial: 'SN1', fccId: 'FCC1', state: 'AUTHORIZED',
    low: lowMhz * 1e6, high: highMhz * 1e6, grantExpireTime: 1_900_000_000_000, ...o,
  }) as unknown as Grant;
// B48 EARFCN -> MHz: 3550 + 0.1 * (earfcn - 55240)
const earfcnFor = (mhz: number) => String(Math.round(55240 + (mhz - 3550) / 0.1));

describe('crossCheckGrant', () => {
  it('no grant record at all for this radio: nothing to say', () => {
    expect(crossCheckGrant(radio(), [])).toEqual({ status: 'ok', message: '' });
    expect(crossCheckGrant(radio(), [grant(3550, 3570, { serial: 'OTHER' })])).toEqual({ status: 'ok', message: '' });
  });

  it('SAS mode 2 with only a non-live grant (e.g. IDLE/TERMINATED) is a mismatch', () => {
    const r = crossCheckGrant(radio(), [grant(3550, 3570, { state: 'TERMINATED' })]);
    expect(r.status).toBe('mismatch');
    expect(r.message).toMatch(/no active grant/);
  });

  it('SAS mode off but a live grant exists: stale enableMode mismatch, shows MHz range', () => {
    const r = crossCheckGrant(radio({ sasEnableMode: '0' }), [grant(3550, 3570, { state: 'GRANTED' })]);
    expect(r.status).toBe('mismatch');
    expect(r.message).toMatch(/3550–3570 MHz/);
  });

  it('SAS mode off and no live grant: ok', () => {
    expect(crossCheckGrant(radio({ sasEnableMode: '0' }), [grant(3550, 3570, { state: 'IDLE' })]).status).toBe('ok');
  });

  it('agreement: live EARFCN centre equals grant centre', () => {
    // 3550-3570 -> centre 3560.
    expect(crossCheckGrant(radio({ earfcn: earfcnFor(3560) }), [grant(3550, 3570)]).status).toBe('ok');
  });

  it('disagreement: EARFCN in a different channel', () => {
    const r = crossCheckGrant(radio({ earfcn: earfcnFor(3680) }), [grant(3550, 3570)]);
    expect(r.status).toBe('mismatch');
    expect(r.message).toMatch(/not fully inside the authorised grant/);
  });

  it('containment, not centre tolerance: a 20 MHz cell exactly filling its grant is ok, 0.2 MHz off is not', () => {
    // Grant 3550-3570. EARFCN steps are 0.1 MHz: 55240+100 -> 3560.0, +102 -> 3560.2.
    const at = (e: number) => crossCheckGrant(radio({ earfcn: String(e), bandwidthMhz: '20' }), [grant(3550, 3570)]).status;
    expect(at(55240 + 100)).toBe('ok');
    expect(at(55240 + 102)).toBe('mismatch');
  });

  it('missing EARFCN (0/empty): the frequency check is skipped, so ok', () => {
    expect(crossCheckGrant(radio({ earfcn: '' }), [grant(3550, 3570)]).status).toBe('ok');
    expect(crossCheckGrant(radio({ earfcn: '0' }), [grant(3550, 3570)]).status).toBe('ok');
  });

  it('FCC ID filter: a grant under a different FCC ID is not this radio\'s live grant', () => {
    const r = crossCheckGrant(radio({ sasFccId: 'MINE' }), [grant(3550, 3570, { fccId: 'OTHER' })]);
    expect(r.status).toBe('mismatch');
  });

  it('INCIDENT SHAPE: 40 MHz grant at 3570 vs cell centred 3630 (100 MHz, 10 MHz overlap) is flagged', () => {
    // Grant 3550-3590 (centre 3570), cell centre 3630: 60 MHz apart.
    const r = crossCheckGrant(radio({ earfcn: earfcnFor(3630) }), [grant(3550, 3590)]);
    expect(r.status).toBe('mismatch');
  });

  it('PARTIAL OVERLAP: a 20 MHz cell centred 3 MHz off its grant sticks out of it and is flagged', () => {
    // Centre 3 MHz off: partially overlapping channel, still flagged.
    expect(crossCheckGrant(radio({ earfcn: earfcnFor(3563), bandwidthMhz: '20' }), [grant(3550, 3570)]).status).toBe('mismatch');
  });

  it('a cell WIDER than its grant at the same centre is a mismatch', () => {
    // Same centre (3560), 40 MHz cell inside a 20 MHz grant: occupies 3540-3580.
    const r = crossCheckGrant(radio({ earfcn: earfcnFor(3560), bandwidthMhz: '40' }), [grant(3550, 3570)]);
    expect(r.status).toBe('mismatch');
  });

  it('a cell that fits its grant exactly is ok', () => {
    const r = crossCheckGrant(radio({ earfcn: earfcnFor(3560), bandwidthMhz: '20' }), [grant(3550, 3570)]);
    expect(r.status).toBe('ok');
  });

  it('a cell fully inside a merged pair of ADJACENT grants is ok', () => {
    // 40 MHz cell centred 3570 spans 3550-3590: neither 20 MHz grant holds it alone.
    const r = crossCheckGrant(
      radio({ earfcn: earfcnFor(3570), bandwidthMhz: '40' }),
      [grant(3550, 3570), grant(3570, 3590)],
    );
    expect(r.status).toBe('ok');
  });
});

describe('mergeGrantRanges', () => {
  it('two overlapping grants merge into one run', () => {
    expect(mergeGrantRanges([grant(3550, 3580), grant(3570, 3600)])).toEqual([{ low: 3550, high: 3600 }]);
  });
  it('two exactly-abutting grants merge into one run', () => {
    expect(mergeGrantRanges([grant(3550, 3570), grant(3570, 3590)])).toEqual([{ low: 3550, high: 3590 }]);
  });
  it('two far-apart grants stay separate', () => {
    expect(mergeGrantRanges([grant(3550, 3570), grant(3650, 3670)])).toEqual([
      { low: 3550, high: 3570 }, { low: 3650, high: 3670 },
    ]);
  });
});

describe('nextFreeMmePoolIndex', () => {
  const row = (index: number) => ({ index, plmn: '00101', mmeIp: '10.0.0.1', mmeStatus: '' });
  it('empty table -> 1', () => expect(nextFreeMmePoolIndex([])).toBe(1));
  it('contiguous rows -> next number', () => expect(nextFreeMmePoolIndex([row(1), row(2)])).toBe(3));
  it('reuses the lowest gap in the middle', () => expect(nextFreeMmePoolIndex([row(1), row(3)])).toBe(2));
  it('reuses a freed slot 1 even when higher ones exist', () => expect(nextFreeMmePoolIndex([row(2), row(5)])).toBe(1));
  it('full table (1..16) -> null', () => {
    expect(nextFreeMmePoolIndex(Array.from({ length: 16 }, (_, i) => row(i + 1)))).toBeNull();
  });
  it('index 17 is outside the range and does not block slot 1', () => {
    expect(nextFreeMmePoolIndex([row(17)])).toBe(1);
  });
});

describe('validateMmePoolTable', () => {
  const row = (index: number, plmn: string, mmeIp: string) => ({ index, plmn, mmeIp, mmeStatus: '' });
  it('empty table has no errors', () => expect(validateMmePoolTable([])).toEqual([]));
  it('valid 5-digit (2-digit MNC) and 6-digit PLMNs pass', () => {
    expect(validateMmePoolTable([row(1, '00101', '10.0.0.1'), row(2, '001070', '10.0.0.2')])).toEqual([]);
  });
  it('rejects PLMN of 4 or 7 digits or non-digits', () => {
    for (const p of ['0010', '0010101', '001a1', '']) {
      expect(validateMmePoolTable([row(1, p, '10.0.0.1')])[0]).toMatch(/PLMN must be 5-6 digits/);
    }
  });
  it('rejects bad IPs: octet > 255, too few octets, text', () => {
    for (const ip of ['10.0.0.256', '10.0.0', 'abc', '']) {
      expect(validateMmePoolTable([row(1, '00101', ip)])[0]).toMatch(/valid IPv4/);
    }
  });
  it('accepts 255 octets (boundary)', () => {
    expect(validateMmePoolTable([row(1, '00101', '255.255.255.255')])).toEqual([]);
  });
  it('duplicate PLMN + MME IP is rejected and points at the first row', () => {
    const e = validateMmePoolTable([row(1, '00101', '10.0.0.1'), row(2, '00101', '10.0.0.1')]);
    expect(e).toHaveLength(1);
    expect(e[0]).toMatch(/Row #2.*already used in row #1/);
  });
  it('same PLMN with a different MME IP is a legitimate pool', () => {
    expect(validateMmePoolTable([row(1, '00101', '10.0.0.1'), row(2, '00101', '10.0.0.2')])).toEqual([]);
  });
  it('"00101" and "001010" are different PLMNs, so same IP is not a duplicate', () => {
    expect(validateMmePoolTable([row(1, '00101', '10.0.0.1'), row(2, '001010', '10.0.0.1')])).toEqual([]);
  });
  it('three identical rows report both later rows against row #1', () => {
    const e = validateMmePoolTable([row(1, '00101', '10.0.0.1'), row(2, '00101', '10.0.0.1'), row(3, '00101', '10.0.0.1')]);
    expect(e).toHaveLength(2);
    expect(e.every(m => m.includes('row #1'))).toBe(true);
  });
});

describe('formatLastInform (Baicells copy)', () => {
  afterEach(() => vi.useRealTimers());
  it('buckets by seconds/minutes/hours and handles null', () => {
    const now = new Date('2026-11-28T12:00:00Z');
    vi.useFakeTimers(); vi.setSystemTime(now);
    const ago = (s: number) => new Date(now.getTime() - s * 1000).toISOString();
    expect(formatLastInform(null)).toBe('Never');
    expect(formatLastInform(ago(5))).toBe('5s ago');
    expect(formatLastInform(ago(120))).toBe('2m ago');
    expect(formatLastInform(ago(7200))).toBe('2h ago');
    expect(formatLastInform(ago(172800))).toBe(new Date(ago(172800)).toLocaleDateString());
  });
});
