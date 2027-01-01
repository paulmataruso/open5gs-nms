/**
 * Default PCC rules for a subscriber's `ims` session.
 *
 * A VoLTE call needs a dedicated GBR bearer for the voice (QCI 1) and one for
 * video (QCI 2); PCRF builds them from the subscriber's `pcc_rule` list on the
 * ims session. The Subscribers page has always pre-filled these two rules when
 * an operator adds an ims session, but a subscriber created through the REST
 * API got whatever the caller sent -- usually nothing -- so its ims session
 * registered fine and then could not set up a voice bearer.
 *
 * This is the one backend definition; create, update and Bulk Add APN all
 * apply it through withImsDefaultPccRules(). The frontend's ims template
 * (frontend/src/components/subscribers/ims-session-template.ts) pre-fills the
 * same two rules so the operator sees them before saving; the frontend is a
 * separate build context and cannot import this file, so
 * ims-pcc-defaults.test.ts fails if the two ever disagree.
 */

export interface PccRuleBitrate {
  value: number;
  unit: number;
}

export interface DefaultPccRule {
  qos: {
    index: number;
    arp: { priority_level: number; pre_emption_capability: number; pre_emption_vulnerability: number };
    mbr: { downlink: PccRuleBitrate; uplink: PccRuleBitrate };
    gbr: { downlink: PccRuleBitrate; uplink: PccRuleBitrate };
  };
}

// unit 1 = Kbps. The values are the ones the Subscribers page has always sent.
const kbps128 = (): { downlink: PccRuleBitrate; uplink: PccRuleBitrate } => ({
  downlink: { value: 128, unit: 1 },
  uplink: { value: 128, unit: 1 },
});

function rule(qci: number, priority: number): DefaultPccRule {
  return {
    qos: {
      index: qci,
      arp: { priority_level: priority, pre_emption_capability: 2, pre_emption_vulnerability: 2 },
      mbr: kbps128(),
      gbr: kbps128(),
    },
  };
}

/** A fresh copy every call, so no subscriber document shares objects with another. */
export function imsDefaultPccRules(): DefaultPccRule[] {
  return [rule(1, 2), rule(2, 4)];
}

/** The APN/DNN this project provisions IMS on. */
export function isImsSessionName(name: unknown): boolean {
  return typeof name === 'string' && name.trim().toLowerCase() === 'ims';
}

interface SessionLike {
  name?: string;
  pcc_rule?: unknown[];
}

interface SliceLike<S extends SessionLike> {
  sst?: number;
  sd?: string;
  session?: S[];
}

const sliceKey = (sl: { sst?: number; sd?: string }): string => `${sl.sst ?? ''}/${sl.sd ?? ''}`;

/**
 * Returns `slices` with the default PCC rules filled in on every ims session
 * that has none.
 *
 * Two rules keep it from overriding a choice:
 *  - a session that carries any pcc_rule entry is left exactly as sent;
 *  - when `previous` is given (an update), only an ims session that is NEW to
 *    its slice is filled. An ims session the subscriber already had with no
 *    rules is one the operator emptied on purpose, or chose to keep empty, and
 *    re-adding the rules on every save would make that impossible.
 *
 * Pure: the input is not mutated.
 */
export function withImsDefaultPccRules<S extends SessionLike, T extends SliceLike<S>>(
  slices: T[],
  previous?: Array<SliceLike<SessionLike>>,
): T[] {
  const existing = new Set<string>();
  for (const sl of previous ?? []) {
    for (const s of sl.session ?? []) {
      if (isImsSessionName(s.name)) existing.add(sliceKey(sl));
    }
  }
  return slices.map((sl) => {
    if (!Array.isArray(sl.session)) return sl;
    let changed = false;
    const session = sl.session.map((s) => {
      if (!isImsSessionName(s.name)) return s;
      if (Array.isArray(s.pcc_rule) && s.pcc_rule.length > 0) return s;
      if (previous && existing.has(sliceKey(sl))) return s;
      changed = true;
      return { ...s, pcc_rule: imsDefaultPccRules() };
    });
    return changed ? { ...sl, session } : sl;
  });
}
