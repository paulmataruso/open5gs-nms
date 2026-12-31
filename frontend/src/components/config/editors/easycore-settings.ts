// Rules for the settings only the EasyCore core understands (SMF S2b, the
// GTP-C restart counter, PCF reservation priorities, MME combined attach,
// AMF NAS timers). Pure, so each rule is testable without React.
//
// One rule is shared by every section: the backend save MERGES the edited
// document over the file on disk, so leaving a key out never deletes it. An
// explicit null does (the merge lets null replace the key and the save then
// drops it). removalValue() therefore returns null only when the file as
// loaded had the key; otherwise the key is simply left out, so the YAML
// preview never shows a `key: null` that would delete nothing.

/** What to write for a key being cleared, given its value in the file as loaded. */
export function removalValue(loaded: unknown): null | undefined {
  return loaded === undefined ? undefined : null;
}

/** A whole-number text field: '' clears it; anything outside [min, max] is refused (null). */
export function parseWholeNumber(text: string, min: number, max: number): number | 'unset' | null {
  const t = text.trim();
  if (t === '') return 'unset';
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return n >= min && n <= max ? n : null;
}

// ── SMF S2b (EasyCore src/smf/s2b-peer.c) ──────────────────────────────────

export interface S2bBlock {
  replace_cross_peer?: boolean;
  peer_restart_cleanup?: boolean;
  path_failure_hold?: number;
  echo_interval?: number;
  [k: string]: unknown;
}

export const S2B_NUMBER_FIELDS = [
  { key: 'path_failure_hold', label: 'Path failure hold (seconds)', min: 0, max: 86400, placeholder: '0 (off)',
    help: 'Echo the ePDGs and release a peer\'s sessions once it has been unreachable this long. 0 turns the Echo off.' },
  { key: 'echo_interval', label: 'Echo interval (seconds)', min: 1, max: 86400, placeholder: '60',
    help: 'Seconds between Echo Requests to each ePDG. TS 23.007 advises not going below 60.' },
] as const;

/**
 * The s2b block after one change. An empty `s2b:` keeps the defaults, so a
 * block with nothing left in it is removed (removalValue decides how).
 */
export function setS2b(
  current: S2bBlock | null | undefined,
  key: keyof S2bBlock,
  value: boolean | number | 'unset',
  loaded: unknown,
): S2bBlock | null | undefined {
  const next: S2bBlock = { ...(current ?? {}) };
  if (value === 'unset' || value === false) delete next[key];
  else next[key] = value;
  return Object.keys(next).length === 0 ? removalValue(loaded) : next;
}

// ── GTP-C restart counter (EasyCore lib/gtp/context.c) ─────────────────────

/** On unless the file says `restart_counter: false` (EasyCore's default is on). */
export function restartCounterOn(gtpc: { restart_counter?: unknown } | null | undefined): boolean {
  return gtpc?.restart_counter !== false;
}

/** The restart_counter value for a toggle: off writes false; on removes the key. */
export function restartCounterValue(on: boolean, loaded: unknown): false | null | undefined {
  return on ? removalValue(loaded) : false;
}

// ── PCF reservation priorities (EasyCore src/pcf/context.c) ────────────────

export interface ReservationPriority { res_prio?: string; priority_level?: number }

export const RES_PRIO_OPTIONS = Array.from({ length: 16 }, (_, i) => `PRIO_${i + 1}`);

/** Problems with the table as entered, one per offending row (empty = fine). */
export function reservationPriorityProblems(rows: ReservationPriority[]): string[] {
  const seen = new Set<string>();
  const problems: string[] = [];
  rows.forEach((r, i) => {
    const n = i + 1;
    if (!r.res_prio || !RES_PRIO_OPTIONS.includes(r.res_prio)) problems.push(`Row ${n}: choose a reservation priority`);
    else if (seen.has(r.res_prio)) problems.push(`Row ${n}: ${r.res_prio} is mapped twice`);
    else seen.add(r.res_prio);
    if (!Number.isInteger(r.priority_level) || (r.priority_level as number) < 1 || (r.priority_level as number) > 15) {
      problems.push(`Row ${n}: ARP priority level must be 1-15`);
    }
  });
  return problems;
}

// ── MME combined attach without SGsAP ──────────────────────────────────────

/** The only two values EasyCore accepts; anything else stops the MME starting. */
export const COMBINED_ATTACH_OPTIONS = ['combined', 'eps_only'] as const;

// ── AMF NAS timers (EasyCore src/amf/context.c) ────────────────────────────

export const AMF_NAS_TIMERS = [
  { key: 't3502', label: 'T3502', min: 0, defaultSeconds: 720, help: 'Retry after registration attempts fail.' },
  { key: 't3512', label: 'T3512', min: 1, defaultSeconds: 3240, help: 'Periodic registration update.' },
  { key: 't3513', label: 'T3513', min: 1, defaultSeconds: 2, help: 'Paging retransmission (x2).' },
  { key: 't3522', label: 'T3522', min: 1, defaultSeconds: 6, help: 'Network deregistration retransmission (x4).' },
  { key: 't3550', label: 'T3550', min: 1, defaultSeconds: 6, help: 'Registration Accept retransmission (x4).' },
  { key: 't3555', label: 'T3555', min: 1, defaultSeconds: 6, help: 'Configuration Update retransmission (x4).' },
  { key: 't3560', label: 'T3560', min: 1, defaultSeconds: 6, help: 'Authentication / Security Mode retransmission (x4).' },
  { key: 't3570', label: 'T3570', min: 1, defaultSeconds: 6, help: 'Identity Request retransmission (x4).' },
] as const;

/** Largest value EasyCore's timer parser accepts, in seconds. */
export const TIMER_MAX_SECONDS = 2147483;

export type TimeBlock = Record<string, { value?: number } | null | undefined>;

/**
 * The `time:` block after setting one timer. Clearing a timer removes it
 * (null only when the loaded file had it), and the block itself goes when
 * nothing is left in it.
 */
export function setTimer(
  current: TimeBlock | null | undefined,
  key: string,
  value: number | 'unset',
  loadedTime: TimeBlock | null | undefined,
): TimeBlock | null | undefined {
  const next: TimeBlock = { ...(current ?? {}) };
  if (value === 'unset') {
    const r = removalValue(loadedTime?.[key]);
    if (r === undefined) delete next[key];
    else next[key] = r;
  } else {
    next[key] = { ...(current?.[key] ?? {}), value };
  }
  const live = Object.values(next).some((v) => v !== null && v !== undefined);
  if (live) return next;
  if (Object.keys(next).length > 0) return next;
  // Emptied. A block the file already had empty stays as it is.
  const loadedEmpty = loadedTime != null && Object.keys(loadedTime).length === 0;
  return loadedEmpty ? {} : removalValue(loadedTime);
}
