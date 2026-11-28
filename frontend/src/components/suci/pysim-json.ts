// Builds the pySim eUICC/USIM SUCI JSON from the configured home-network keys.
// Kept out of PysimJsonModal.tsx so that file exports only components and Vite
// Fast Refresh keeps working.
import type { HnetKey } from '../../types/suci';

export function buildPysimJson(keys: HnetKey[]) {
  // Only include keys that have a valid extracted public key
  const validKeys = keys.filter(k => k.publicKeyHex && k.fileExists);

  // prot_scheme_id_list — ordered by priority:
  //   Profile B (scheme 2, identifier 2) first — most secure
  //   Profile A (scheme 1, identifier 1) second
  //   Null (identifier 0) last — always present as fallback
  //
  // key_index is the 1-based index into hnet_pubkey_list below.
  // Null scheme always uses key_index 0 (no key).

  const schemeB = validKeys.filter(k => k.scheme === 2);
  const schemeA = validKeys.filter(k => k.scheme === 1);

  const hnetPubkeyList = [
    ...schemeB.map(k => ({
      hnet_pubkey_identifier: k.id,
      hnet_pubkey: k.publicKeyHex!.toUpperCase(),
    })),
    ...schemeA.map(k => ({
      hnet_pubkey_identifier: k.id,
      hnet_pubkey: k.publicKeyHex!.toUpperCase(),
    })),
  ];

  // Build priority list — Profile B entries first, then A, then null
  const protSchemeIdList: Array<{ priority: number; identifier: number; key_index: number }> = [];
  let priority = 0;
  let keyIndex = 1; // 1-based into hnetPubkeyList

  for (const key of schemeB) {
    if (key.publicKeyHex) {
      protSchemeIdList.push({ priority: priority++, identifier: 2, key_index: keyIndex++ });
    }
  }
  for (const key of schemeA) {
    if (key.publicKeyHex) {
      protSchemeIdList.push({ priority: priority++, identifier: 1, key_index: keyIndex++ });
    }
  }
  // Null scheme always last
  protSchemeIdList.push({ priority: priority, identifier: 0, key_index: 0 });

  return {
    prot_scheme_id_list: protSchemeIdList,
    hnet_pubkey_list: hnetPubkeyList,
  };
}
