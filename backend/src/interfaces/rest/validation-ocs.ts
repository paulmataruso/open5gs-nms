// UE Validation test subscribers and the OCS (Diameter Gy) module.
//
// With SigScale OCS configured, SMF sends a Gy CCR-Initial for every 4G PDN
// session, and OCS answers 5030 DIAMETER_USER_UNKNOWN for an IMSI it holds no
// service for. SMF treats that as an authentication failure and deletes the
// session, so the UE attaches but never gets a PDN. Real subscribers reach OCS
// through Configure or "Sync Subscribers"; a validation session creates its
// subscribers seconds before its UEs attach, so nothing had ever provisioned
// them, and every 4G validation UE on an OCS host failed. (5G is unaffected:
// SMF charges only EPC sessions over Gy.)
//
// So a session links its subscribers to the operator's default offer as it
// creates them, and removes them from OCS when it deletes them. Both halves are
// no-ops when OCS is not configured, and neither ever fails a session: a
// validation run on a host without OCS must behave exactly as before.

export interface ValidationOcsDeps {
  /** OCS's saved state, null when OCS was never configured. */
  readState: () => { defaultOfferId?: string } | null;
  assign: (offerId: string, subs: Array<{ imsi: string }>) =>
    Promise<{ ok: boolean; assigned: number; failed: number; error?: string }>;
  remove: (identities: string[]) => Promise<{ ok: boolean; error?: string }>;
}

async function defaultDeps(): Promise<ValidationOcsDeps> {
  // Lazy: ocs-controller and charging-plans-controller are sibling REST
  // modules (see CLAUDE.md pattern #16 on sibling imports).
  const ocs = await import('./ocs-controller');
  const plans = await import('./charging-plans-controller');
  return {
    readState: ocs.readState,
    assign: plans.assignSubscribersToPlan,
    remove: plans.removeSubscriberFromOcs,
  };
}

/** Returns a log line describing what happened, or null when OCS is not in use. */
export async function linkValidationSubsToOcs(
  imsis: string[],
  deps?: ValidationOcsDeps,
): Promise<string | null> {
  if (imsis.length === 0) return null;
  try {
    const d = deps ?? await defaultDeps();
    const state = d.readState();
    if (!state) return null;
    if (!state.defaultOfferId) {
      return 'WARN: OCS is configured with no default offer — 4G test UEs will be refused a PDN (Gy 5030) unless their IMSIs are put on a charging plan';
    }
    const r = await d.assign(state.defaultOfferId, imsis.map(imsi => ({ imsi })));
    if (!r.ok || r.failed > 0) {
      return `WARN: linking ${imsis.length} test subscriber(s) to OCS failed (${r.error ?? `${r.failed} failed`}) — 4G test UEs may be refused a PDN (Gy 5030)`;
    }
    return `Linked ${r.assigned} test subscriber(s) to OCS offer ${state.defaultOfferId} (Gy charging)`;
  } catch (e) {
    return `WARN: linking test subscribers to OCS failed (${e instanceof Error ? e.message : String(e)})`;
  }
}

/** Best-effort removal of a deleted test subscriber's OCS service. Never throws. */
export async function unlinkValidationSubFromOcs(imsi: string, deps?: ValidationOcsDeps): Promise<void> {
  try {
    const d = deps ?? await defaultDeps();
    if (!d.readState()) return;
    await d.remove([imsi]);
  } catch { /* best effort: the next Sync Subscribers reconciles it anyway */ }
}
