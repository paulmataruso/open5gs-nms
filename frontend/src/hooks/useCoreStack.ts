import { useEffect, useState } from 'react';
import { easycoreApi, type EasycoreStatus } from '../api/easycore';

// Which core this host runs. Fetched once per page load and shared — except
// while an automatic EasyCore migration is in flight. That migration runs
// after an NMS update with the NMS (and this page) staying up throughout, so a
// status fetched once would show "staging" until someone reloaded, and never
// the switch to EasyCore. While a migration is in flight the status is
// re-fetched every MIGRATION_POLL_MS; polling stops by itself once it ends.
export const MIGRATION_POLL_MS = 15_000;

let cached: Promise<EasycoreStatus | null> | null = null;
let cachedAt = 0;

function load(maxAgeMs: number): Promise<EasycoreStatus | null> {
  if (!cached || Date.now() - cachedAt > maxAgeMs) {
    cached = easycoreApi.status().catch(() => null);
    cachedAt = Date.now();
  }
  return cached;
}

const BUSY_PHASES = new Set(['staging', 'cutover', 'deploying', 'rolling-back', 'cleanup']);

/** True while the automatic migration is doing something worth watching. */
export function migrationInFlight(s: EasycoreStatus | null): boolean {
  const m = s?.migration;
  if (!m) return false;
  return m.running || m.unitActive || BUSY_PHASES.has(m.job?.phase ?? '');
}

/** For tests: forget the shared status. */
export function resetCoreStackCache(): void {
  cached = null;
  cachedAt = 0;
}

/** The host's core stack, or null until known (and if the request fails). */
export function useCoreStack(): EasycoreStatus | null {
  const [status, setStatus] = useState<EasycoreStatus | null>(null);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = (maxAgeMs: number): void => {
      void load(maxAgeMs).then((s) => {
        if (!live) return;
        setStatus(s);
        // Several mounted hooks share one fetch per poll: a cache entry
        // younger than the poll interval is reused.
        if (migrationInFlight(s)) timer = setTimeout(() => tick(MIGRATION_POLL_MS - 1_000), MIGRATION_POLL_MS);
      });
    };
    tick(Number.POSITIVE_INFINITY);
    return () => { live = false; if (timer) clearTimeout(timer); };
  }, []);
  return status;
}
