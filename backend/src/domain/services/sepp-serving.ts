import type { YamlSepp } from '../entities/open5gs-yaml';

/**
 * Give a SEPP that has a roaming peer but no `serving` list its home PLMN.
 *
 * Open5GS drops every inbound N32 request whose target PLMN is not in
 * `sepp.serving`, and the stock sepp1.yaml ships a sample peer with no
 * `serving` at all -- so a freshly installed SEPP rejects everything its peer
 * sends. A list that already has entries is the operator's choice of home
 * PLMNs and is never touched; a SEPP with no peer has nothing to serve.
 *
 * Mutates `sepp` in place and returns true when it added the entry.
 */
export function ensureSeppServesHomePlmn(sepp: YamlSepp | undefined, mcc: string, mnc: string): boolean {
  if (!sepp) return false;
  const peers = sepp.n32?.client?.sepp ?? [];
  if (peers.length === 0) return false;
  if ((sepp.serving ?? []).length > 0) return false;
  sepp.serving = [{ plmn_id: { mcc, mnc } }];
  return true;
}
