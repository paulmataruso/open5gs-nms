/**
 * Waits until a service has been continuously active for a settle window.
 *
 * A single `systemctl is-active` a fixed few seconds after a restart answers
 * the wrong question twice over. Too early, it catches a unit that is still
 * `activating`, or one systemd is auto-restarting after a startup failure it
 * recovers from on its own, and reports a transient as a hard failure —
 * which is exactly how SigScale OCS's re-align reported "open5gs-smfd failed
 * to stay active" during a PLMN migration while SMF was, seconds later,
 * connected to the new OCS identity. And a single `active` can also be a
 * crash-looping unit caught between two crashes.
 *
 * So this polls until the probe has said `true` for every check across
 * `stableMs`, and fails only when that never happens inside `timeoutMs`.
 * A `false` in between resets the window.
 *
 * Pure apart from the injected probe, clock and sleep, so it is testable
 * without a host.
 */
export interface StableActiveOptions {
  /** Give up after this long. */
  timeoutMs: number;
  /** Must read active continuously for at least this long. */
  stableMs: number;
  /** Delay between probes. */
  intervalMs: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export async function waitForStableActive(
  probe: () => Promise<boolean>,
  opts: StableActiveOptions,
): Promise<boolean> {
  const sleep = opts.sleep ?? ((ms: number): Promise<void> => new Promise<void>(r => setTimeout(r, ms)));
  const now = opts.now ?? ((): number => Date.now());
  const deadline = now() + opts.timeoutMs;
  let activeSince: number | null = null;

  for (;;) {
    let active = false;
    try { active = await probe(); } catch { active = false; }
    const t = now();
    if (active) {
      if (activeSince === null) activeSince = t;
      if (t - activeSince >= opts.stableMs) return true;
    } else {
      activeSince = null;
    }
    if (t >= deadline) return false;
    await sleep(opts.intervalMs);
  }
}
