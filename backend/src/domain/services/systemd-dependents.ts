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
  const candidates = new Set<string>();
  for (const u of own) {
    const out = await run(['list-dependencies', '--reverse', '--plain', '--no-legend', '--no-pager', u]).catch(() => ({ stdout: '' }));
    for (const dep of parseReverseDependencies(out.stdout)) if (!own.has(dep)) candidates.add(dep);
  }
  const started: string[] = [];
  for (const dep of candidates) {
    const enabled = (await run(['is-enabled', dep]).catch(() => ({ stdout: '' }))).stdout.trim();
    if (enabled !== 'enabled') continue;
    const active = (await run(['is-active', dep]).catch(() => ({ stdout: '' }))).stdout.trim();
    if (active === 'active') continue;
    try { await run(['start', dep]); started.push(dep); } catch { /* reported by the unit's own page */ }
  }
  return started;
}
