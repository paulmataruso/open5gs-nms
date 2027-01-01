/**
 * Restart the units a module's Stop took down with it.
 *
 * Stopping a unit also stops every unit that `Requires=` it, and starting it
 * again does not bring them back. Measured on a fully configured host: SMS
 * Stop (osmo-stp/hlr/msc) also stopped osmo-hnbgw (Requires=osmo-stp) and
 * osmo-sip-connector (Requires=osmo-msc), HNBGW Stop took osmo-hnodeb with it,
 * and the matching Start left all three down -- 3G and 2G voice gone until
 * someone noticed. This starts every ENABLED dependent that is not active, so
 * a unit an operator disabled on purpose stays down.
 */
export type SystemctlRunner = (args: string[]) => Promise<{ stdout: string }>;

/** Unit names out of `systemctl list-dependencies --reverse --plain`, tree glyphs removed. */
export function parseReverseDependencies(stdout: string): string[] {
  return stdout.split('\n')
    .map(l => l.replace(/^[\s\u2500-\u257F\u25CF\u25CB*|`\\-]+/u, '').trim())
    .filter(l => /^[\w@.:-]+\.service$/.test(l));
}

export async function startStoppedDependents(units: string[], run: SystemctlRunner): Promise<string[]> {
  const own = new Set(units.map(u => (u.endsWith('.service') ? u : `${u}.service`)));
  // `list-dependencies --reverse` without --all lists only DIRECT dependents,
  // and a stop propagates through the whole chain: SMS Stop takes osmo-stp ->
  // osmo-hnbgw (Requires=osmo-stp) -> osmo-hnodeb (Requires=osmo-hnbgw). So
  // walk breadth-first, parents before children, and descend only through an
  // ENABLED dependent -- starting a child of a disabled unit would start that
  // unit too through its own Requires=.
  const seen = new Set<string>(own);
  const queue = [...own];
  const started: string[] = [];
  while (queue.length > 0) {
    const u = queue.shift() as string;
    const out = await run(['list-dependencies', '--reverse', '--plain', '--no-legend', '--no-pager', u]).catch(() => ({ stdout: '' }));
    for (const dep of parseReverseDependencies(out.stdout)) {
      if (seen.has(dep)) continue;
      seen.add(dep);
      const enabled = (await run(['is-enabled', dep]).catch(() => ({ stdout: '' }))).stdout.trim();
      if (enabled !== 'enabled') continue;
      queue.push(dep);
      const active = (await run(['is-active', dep]).catch(() => ({ stdout: '' }))).stdout.trim();
      if (active === 'active') continue;
      try { await run(['start', dep]); started.push(dep); } catch { /* reported by the unit's own page */ }
    }
  }
  return started;
}

export interface UnitsUpResult {
  /** Units that were not `active` afterwards, each with what systemd said. */
  failed: Array<{ unit: string; state: string; error?: string }>;
  /** Enabled dependents that were down and got started (see above). */
  dependentsStarted: string[];
}

/**
 * Enable, (re)start and then CHECK a module's units, in order.
 *
 * For a module's Configure: the config files it just wrote only take effect
 * on a restart, and a unit that was never started comes up too. `restart`
 * returning is not taken as proof -- a unit can exit right after starting on
 * a config it rejects -- so every unit's `is-active` is read afterwards and
 * anything not `active` is reported, never assumed.
 */
export async function restartUnitsAndVerify(units: string[], run: SystemctlRunner): Promise<UnitsUpResult> {
  const errors = new Map<string, string>();
  const message = (err: unknown): string => {
    const e = err as { stderr?: string; message?: string };
    return (e?.stderr || e?.message || String(err)).trim();
  };
  for (const unit of units) {
    try {
      await run(['enable', unit]);
      await run(['restart', unit]);
    } catch (err) {
      errors.set(unit, message(err));
    }
  }
  const dependentsStarted = await startStoppedDependents(units, run);
  const failed: UnitsUpResult['failed'] = [];
  for (const unit of units) {
    // is-active exits non-zero for anything but `active`, which rejects.
    const state = (await run(['is-active', unit])
      .catch((err: { stdout?: string }) => ({ stdout: err?.stdout ?? '' }))).stdout.trim() || 'unknown';
    if (state !== 'active') failed.push({ unit, state, ...(errors.has(unit) ? { error: errors.get(unit) } : {}) });
  }
  return { failed, dependentsStarted };
}

/** One line naming every unit that is not running, for an API error. */
export function describeFailedUnits(failed: UnitsUpResult['failed']): string {
  return failed
    .map(f => `${f.unit} is ${f.state}${f.error ? ` (${f.error})` : ''}; see journalctl -u ${f.unit}`)
    .join('; ');
}
