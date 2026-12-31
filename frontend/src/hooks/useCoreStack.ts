import { useEffect, useState } from 'react';
import { easycoreApi, type EasycoreStatus } from '../api/easycore';

// Which core this host runs. Fetched once per page load and shared: it only
// changes when the host is migrated, which restarts everything anyway.
let cached: Promise<EasycoreStatus | null> | null = null;

/** The host's core stack, or null until known (and if the request fails). */
export function useCoreStack(): EasycoreStatus | null {
  const [status, setStatus] = useState<EasycoreStatus | null>(null);
  useEffect(() => {
    let live = true;
    cached ??= easycoreApi.status().catch(() => null);
    void cached.then((s) => { if (live) setStatus(s); });
    return () => { live = false; };
  }, []);
  return status;
}
