import { waitForStableActive } from '../wait-stable-active';

/** A fake clock: sleep advances it, so the loop runs instantly. */
function harness(states: boolean[]): { probe: () => Promise<boolean>; sleep: (ms: number) => Promise<void>; now: () => number; calls: () => number } {
  let t = 0;
  let i = 0;
  return {
    probe: () => Promise.resolve(states[Math.min(i++, states.length - 1)]),
    sleep: (ms: number): Promise<void> => { t += ms; return Promise.resolve(); },
    now: () => t,
    calls: () => i,
  };
}

const OPTS = { timeoutMs: 30_000, stableMs: 3_000, intervalMs: 1_000 };

describe('waitForStableActive', () => {
  it('rides out a unit that is briefly activating/auto-restarting after a restart', async () => {
    // The PLMN-migration case: smfd reads inactive for a few seconds, then
    // settles. A one-shot check at ~3s reported this as a hard failure.
    const h = harness([false, false, false, false, true, true, true, true, true]);
    await expect(waitForStableActive(h.probe, { ...OPTS, sleep: h.sleep, now: h.now })).resolves.toBe(true);
  });

  it('does not accept a single active reading — it must hold for the whole window', async () => {
    const h = harness([true, true, false, true, true, true, true]);
    await expect(waitForStableActive(h.probe, { ...OPTS, sleep: h.sleep, now: h.now })).resolves.toBe(true);
    // 3 readings before the reset, then 4 to cover 3s of continuous active.
    expect(h.calls()).toBe(7);
  });

  it('fails a crash-looping unit that is only ever active between crashes', async () => {
    const flapping = Array.from({ length: 100 }, (_, n) => n % 2 === 0);
    const h = harness(flapping);
    await expect(waitForStableActive(h.probe, { ...OPTS, sleep: h.sleep, now: h.now })).resolves.toBe(false);
  });

  it('fails a unit that never comes up, within the timeout', async () => {
    const h = harness([false]);
    await expect(waitForStableActive(h.probe, { ...OPTS, sleep: h.sleep, now: h.now })).resolves.toBe(false);
    expect(h.now()).toBeGreaterThanOrEqual(OPTS.timeoutMs);
    expect(h.now()).toBeLessThan(OPTS.timeoutMs + OPTS.intervalMs * 2);
  });

  it('treats a probe that throws as not active, never as active', async () => {
    let t = 0;
    const probe = (): Promise<boolean> => Promise.reject(new Error('nsenter failed'));
    const ok = await waitForStableActive(probe, { ...OPTS, sleep: (ms) => { t += ms; return Promise.resolve(); }, now: () => t });
    expect(ok).toBe(false);
  });
});
