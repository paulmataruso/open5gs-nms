/**
 * Re-aligns SigScale OCS (and the S-CSCF's Ro peer that names it) after
 * something changed SMF's freeDiameter realm -- the DNS/FQDN Migration
 * Wizard's Phase B and its rollback both do.
 *
 * Without this the OCS keeps presenting the old realm: SMF addresses its Gy
 * CCR-Initial to its new realm, gets 3002, and tears down every 4G PDN session
 * (confirmed live 2026-12: attach succeeded, no session ever came up), while
 * the S-CSCF's <Peer FQDN> keeps naming an Origin-Host that no longer exists.
 * Best-effort: it reports what it did and never throws, because the caller's
 * own change has already been applied.
 */
export async function realignOcsAfterRealmChange(): Promise<string[]> {
  const notes: string[] = [];
  try {
    const ocs = await import('../../../interfaces/rest/ocs-controller');
    const drift = ocs.ocsIdentityDrift();
    if (!drift) return notes;
    const result = await ocs.configureOcs({});
    notes.push(result.success
      ? `SigScale OCS re-aligned to SMF's realm: ${drift.from} -> ${drift.to}`
      : `SigScale OCS re-align FAILED (${result.error ?? 'unknown error'}) -- re-run Configure on the SigScale OCS page`);
    if (!result.success) return notes;
    const ims = await import('../../../interfaces/rest/ims-controller');
    if (ims.isVoiceChargingEnabled()) {
      await ims.setVoiceChargingEnabled(true);
      notes.push('S-CSCF Ro peer re-pointed at the new OCS Origin-Host');
    }
  } catch (err) {
    notes.push(`SigScale OCS re-align FAILED: ${String(err)}`);
  }
  return notes;
}
