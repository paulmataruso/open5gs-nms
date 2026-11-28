import { describe, it, expect } from 'vitest';
import { buildSimlesslyJson, fromSubscriber, emptyForm, splitList } from '../EsimGeneratorModal';
import type { Subscriber } from '../../../types';

describe('splitList', () => {
  it('splits on commas and trims whitespace', () => {
    expect(splitList(' 00101 , 00102,00103 ')).toEqual(['00101', '00102', '00103']);
  });
  it('returns [] for empty and whitespace-only input', () => {
    expect(splitList('')).toEqual([]);
    expect(splitList('   ')).toEqual([]);
  });
  it('drops empty items from trailing/double separators', () => {
    expect(splitList('a,b,')).toEqual(['a', 'b']);
    expect(splitList(',a,,b')).toEqual(['a', 'b']);
  });
  it('handles a single item', () => {
    expect(splitList('00101')).toEqual(['00101']);
  });
});

describe('fromSubscriber', () => {
  it('maps subscriber identity and keys, first MSISDN only', () => {
    const sub = {
      imsi: '001010000000001', iccid: '8988211000000000001', msisdn: ['15550001', '15550002'],
      security: { k: 'K'.repeat(32), opc: 'O'.repeat(32) },
    } as unknown as Subscriber;
    const f = fromSubscriber(sub);
    expect(f).toMatchObject({
      imsi: '001010000000001', iccid: '8988211000000000001',
      ki: 'K'.repeat(32), opc: 'O'.repeat(32), msisdn: '15550001',
    });
    expect(f.configName).toBe('');
  });
  it('defaults missing optional fields to empty strings (controlled inputs)', () => {
    const f = fromSubscriber({ imsi: '1', security: { k: 'k' } } as unknown as Subscriber);
    expect(f.iccid).toBe('');
    expect(f.opc).toBe('');
    expect(f.msisdn).toBe('');
  });
});

describe('buildSimlesslyJson', () => {
  const base = () => ({
    ...emptyForm(),
    iccid: '8988211000000000001', imsi: '001010000000001',
    ki: 'K'.repeat(32), configName: 'cfg1',
  });

  it('empty form sends only the four required fields', () => {
    // Optional fields must be OMITTED, not sent as ''/[] (Simlessly schema semantics).
    expect(Object.keys(buildSimlesslyJson(base())).sort()).toEqual(['configName', 'iccid', 'imsi', 'ki']);
  });

  it('never sends encryptionMode', () => {
    const out = buildSimlesslyJson({ ...base(), opc: 'x', needAcLink: true });
    expect('encryptionMode' in out).toBe(false);
  });

  it('emits exact field names and shapes for a fully populated subscriber', () => {
    const out = buildSimlesslyJson({
      ...base(),
      opc: 'OPC', msisdn: '15550001',
      hplmnList: '00101, 00102', ehplmnList: '00103', oplmnList: '00104,00105', fplmnList: '00106',
      spn: 'NMS', pnn: 'Net', impi: 'a@ims', impu: 'sip:a@ims, tel:+1555',
      needAcLink: true, pin1: '1234', pin2: '2345', puk1: '11111111', puk2: '22222222',
      adm1: '33333333', smsp: '01',
    });
    expect(out).toEqual({
      iccid: '8988211000000000001', imsi: '001010000000001', ki: 'K'.repeat(32), configName: 'cfg1',
      opc: 'OPC', msisdn: '15550001',
      hplmnList: ['00101', '00102'], ehplmnList: ['00103'], oplmnList: ['00104', '00105'], fplmnList: ['00106'],
      spn: 'NMS', pnn: 'Net', impi: 'a@ims', impu: ['sip:a@ims', 'tel:+1555'],
      needAcLink: true, pin1: '1234', pin2: '2345', puk1: '11111111', puk2: '22222222',
      adm1: '33333333', smsp: '01',
    });
  });

  it('omits needAcLink when false and list fields that are only separators', () => {
    const out = buildSimlesslyJson({ ...base(), hplmnList: ' , ,', impu: ',' });
    expect('needAcLink' in out).toBe(false);
    expect('hplmnList' in out).toBe(false);
    expect('impu' in out).toBe(false);
  });

  it('keeps impi a string but impu an array', () => {
    const out = buildSimlesslyJson({ ...base(), impi: 'x', impu: 'y' });
    expect(out.impi).toBe('x');
    expect(out.impu).toEqual(['y']);
  });
});
