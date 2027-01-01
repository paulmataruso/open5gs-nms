// A fresh SEPP (stock sepp1.yaml: a sample peer, no serving list) drops every
// inbound N32 request, so it must get the home PLMN -- without ever touching a
// list the operator already filled in.
import { ensureSeppServesHomePlmn } from '../sepp-serving';
import type { YamlSepp } from '../../entities/open5gs-yaml';

const withPeer = (): YamlSepp => ({ n32: { client: { sepp: [{ receiver: 'sepp2.localdomain' }] } } });

describe('ensureSeppServesHomePlmn', () => {
  it('adds the home PLMN when there is a peer and no serving list', () => {
    const s = withPeer();
    expect(ensureSeppServesHomePlmn(s, '001', '01')).toBe(true);
    expect(s.serving).toEqual([{ plmn_id: { mcc: '001', mnc: '01' } }]);
  });

  it('treats an empty list like a missing one', () => {
    const s = { ...withPeer(), serving: [] };
    expect(ensureSeppServesHomePlmn(s, '001', '01')).toBe(true);
  });

  it('never touches a list the operator filled in', () => {
    const s = { ...withPeer(), serving: [{ plmn_id: { mcc: '310', mnc: '410' } }] };
    expect(ensureSeppServesHomePlmn(s, '001', '01')).toBe(false);
    expect(s.serving).toEqual([{ plmn_id: { mcc: '310', mnc: '410' } }]);
  });

  it('leaves a SEPP with no peer alone', () => {
    const s: YamlSepp = {};
    expect(ensureSeppServesHomePlmn(s, '001', '01')).toBe(false);
    expect(s.serving).toBeUndefined();
    expect(ensureSeppServesHomePlmn(undefined, '001', '01')).toBe(false);
  });
});
