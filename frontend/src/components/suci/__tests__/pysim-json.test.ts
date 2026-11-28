import { describe, it, expect } from 'vitest';
import { buildPysimJson } from '../PysimJsonModal';
import type { HnetKey } from '../../../types/suci';

// Minimal HnetKey factory; only the fields buildPysimJson reads matter.
const key = (over: Partial<HnetKey>): HnetKey =>
  ({
    id: 1, scheme: 1, keyFile: 'k.key', fileExists: true,
    publicKeyHex: 'aabbcc', publicKeyUncompressed: null,
    profile: 'A', schemeLabel: 'A', algorithm: 'x25519',
    ...over,
  }) as HnetKey;

describe('buildPysimJson', () => {
  it('emits exact field names: prot_scheme_id_list and hnet_pubkey_list', () => {
    // pySIM reads these keys verbatim; a rename silently breaks SIM programming.
    const out = buildPysimJson([key({ id: 1, scheme: 1 })]);
    expect(Object.keys(out).sort()).toEqual(['hnet_pubkey_list', 'prot_scheme_id_list']);
    expect(out.hnet_pubkey_list[0]).toEqual({ hnet_pubkey_identifier: 1, hnet_pubkey: 'AABBCC' });
  });

  it('orders Profile B, then A, then null, with 1-based key_index', () => {
    const out = buildPysimJson([
      key({ id: 1, scheme: 1, publicKeyHex: 'aa' }),
      key({ id: 2, scheme: 2, publicKeyHex: '02bb' }),
    ]);
    expect(out.prot_scheme_id_list).toEqual([
      { priority: 0, identifier: 2, key_index: 1 },
      { priority: 1, identifier: 1, key_index: 2 },
      { priority: 2, identifier: 0, key_index: 0 },
    ]);
    // pubkey list order must match key_index numbering
    expect(out.hnet_pubkey_list.map(k => k.hnet_pubkey)).toEqual(['02BB', 'AA']);
  });

  it('with no usable keys still emits the null scheme only', () => {
    const out = buildPysimJson([]);
    expect(out.hnet_pubkey_list).toEqual([]);
    expect(out.prot_scheme_id_list).toEqual([{ priority: 0, identifier: 0, key_index: 0 }]);
  });

  it('skips keys with null/empty public key or missing file', () => {
    const out = buildPysimJson([
      key({ id: 1, publicKeyHex: null }),
      key({ id: 2, publicKeyHex: '' }),
      key({ id: 3, fileExists: false }),
    ]);
    expect(out.hnet_pubkey_list).toEqual([]);
    expect(out.prot_scheme_id_list).toHaveLength(1);
  });

  it('uppercases hex and uses publicKeyHex, not the uncompressed form', () => {
    // Pin current behaviour: Profile B uses the compressed UDM form here.
    const out = buildPysimJson([
      key({ id: 5, scheme: 2, publicKeyHex: '03ab', publicKeyUncompressed: '04ffff' }),
    ]);
    expect(out.hnet_pubkey_list[0].hnet_pubkey).toBe('03AB');
  });
});
