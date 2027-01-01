/**
 * Single-record edits INSIDE a BIND zone FILE.
 *
 * Distinct from named-conf-zones.ts, which manages the zone STANZA in
 * named.conf.local. This module edits the records within a zone's own file.
 *
 * The `epc.mnc<mnc>.mcc<mcc>.3gppnetwork.org` zone is shared: the DNS/FQDN
 * Migration Wizard regenerates it wholesale from its own fixed core-17-NF
 * list, which has no notion of optional add-on modules, while three modules
 * each merge a single record of their own into it -- VoWiFi's `aaa`, SecGW's
 * `secgw`, and IMS's `ocs`. A merge, never a rewrite, is what lets those lines
 * survive each other's Configure runs.
 *
 * All three carried their own copy of this function: vowifi-controller.ts and
 * secgw-controller.ts had byte-identical `upsertZoneRecordLine`s, and
 * ims-controller.ts had the same logic inlined with its record name
 * hardcoded. ims-controller.ts's own comment described the copy chain
 * ("itself copied..."), so the duplication was known. Consolidated here.
 *
 * Dependency-free on purpose: pure string functions, so three sibling
 * controllers can share them with no import between controllers (the
 * circular-dependency hazard in CLAUDE.md architectural pattern #16).
 */

/** Escapes a record name for literal use inside a RegExp. */
function escapeRecordName(name: string): string {
  return name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Matches an existing A record for `name`.
 *
 * Requires an explicit `IN` class, which is what every writer here emits and
 * what the live zone contains. `\s+` rather than a single space because the
 * generator's own header records are column-aligned (`ns1 IN A     127.0.0.8`).
 *
 * A class-less record (`aaa A 1.2.3.4`) is valid zone syntax that this would
 * NOT match, and the upsert would then append a second A record for the same
 * name rather than replacing it -- two A records means round-robin, so half
 * the lookups would return the stale address. No writer here emits that form,
 * which is why this is recorded as a known boundary rather than handled; a
 * test pins it so it is visible if a future writer starts emitting one.
 */
function aRecordRe(name: string): RegExp {
  return new RegExp(`^${escapeRecordName(name)}\\s+IN\\s+A\\s+\\S+\\s*$`, 'm');
}

/** The record line this project writes. */
export function zoneARecordLine(name: string, ip: string): string {
  return `${name} IN A ${ip}`;
}

/**
 * Replaces this module's own A record, or appends it when absent, leaving
 * every other module's records in the shared zone untouched.
 */
export function upsertZoneRecordLine(raw: string, name: string, ip: string): string {
  const re = aRecordRe(name);
  const line = zoneARecordLine(name, ip);
  return re.test(raw) ? raw.replace(re, line) : raw.trimEnd() + '\n' + line + '\n';
}

/**
 * Resource-record types a zone file may legitimately carry.
 *
 * NAPTR and SRV are on this list for a concrete reason: 3GPP service
 * discovery uses both, so they are the record types most likely to be added
 * to an EPC/5GC zone by hand.
 */
const RR_TYPES = [
  'A', 'AAAA', 'CNAME', 'TXT', 'SRV', 'MX', 'NS', 'PTR', 'NAPTR',
  'CAA', 'SSHFP', 'TLSA', 'DNAME', 'SPF',
] as const;

/**
 * One parsed record line, or null for anything that is not a record.
 *
 * The name may be multi-label and may contain underscores: `_sip._udp` is an
 * ordinary SRV owner name, and a character class without `.` cannot match it.
 */
function parseRecordLine(line: string): { name: string; type: string } | null {
  const trimmed = line.trim();
  // Comments, blank lines and $-directives ($TTL/$ORIGIN/$INCLUDE) are not
  // records; the generator re-emits its own header. Belt and braces: the owner
  // pattern below also admits neither ';' nor '$', so this is explicit intent
  // rather than the only thing excluding them.
  if (trimmed === '' || trimmed.startsWith(';') || trimmed.startsWith('$')) return null;
  // `@` is in the class deliberately, so an apex record PARSES and the caller
  // can decide about it. Leaving it out made the apex unmatchable, which
  // happened to drop the regenerated SOA/NS correctly but ALSO dropped a
  // legitimate `@ IN TXT` with no one deciding that.
  const m = /^([@A-Za-z0-9_.*-]+)\s+(?:\d+\s+)?(?:IN\s+)?([A-Z]+)\s+\S/.exec(trimmed);
  if (!m) return null;
  const type = m[2].toUpperCase();
  if (!(RR_TYPES as readonly string[]).includes(type)) return null;
  return { name: m[1], type };
}

/**
 * Lines of an existing zone file that a wholesale regeneration must carry
 * forward, given the record names the generator itself owns.
 *
 * The DNS/FQDN Migration Wizard rebuilds the 5gc and epc zones from its own
 * fixed core-NF list, which has no notion of optional add-on modules. Three
 * modules each merge one record of their own into those files -- VoWiFi's
 * `aaa`, OCS's `ocs`, SecGW's `secgw` -- and a Phase A re-run, which the UI
 * labels "DNS only. Zero risk.", used to delete all three. Losing `ocs`
 * breaks S-CSCF Ro charging outright, because cdp resolves its <Peer FQDN>
 * with a synchronous getaddrinfo() (CLAUDE.md pattern #18).
 *
 * The rule is narrower than "names we do not own": the generator emits an
 * **A record** for each name it owns, so that is the only thing it may
 * replace. An operator's `mme IN TXT "..."` or an `_sip._udp IN SRV` is not
 * in conflict with anything the generator writes and is kept, even when its
 * owner name is one the generator manages. Dropping those was silent, and a
 * zone file is a file an operator edits.
 *
 * At the apex, only the records the generator re-emits are dropped: its SOA
 * (absent from RR_TYPES, so it never parses as a carryable record) and its
 * NS. An apex TXT survives, and a NON-apex `NS` is a real delegation for a
 * child zone rather than this zone's own authority, so it survives too.
 * `ns1`'s A record is regenerated from the SOA block and is likewise dropped.
 *
 * Boundary, deliberately not handled: a record whose RDATA is wrapped across
 * lines in parentheses. Only the SOA is conventionally written that way here
 * and `@` is already excluded, so a multi-line record for another name would
 * be carried forward as its first line alone. No writer in this project emits
 * one; a test records the limitation.
 */
export function preservableZoneLines(existing: string, ownedNames: Iterable<string>): string[] {
  const owned = new Set([...ownedNames].map((n) => n.toLowerCase()));
  // ns1's A record is regenerated from the SOA block, never carried forward.
  owned.add('ns1');
  const kept: string[] = [];
  for (const line of existing.split('\n')) {
    const rec = parseRecordLine(line);
    if (!rec) continue;
    // DNS owner names are case-insensitive, so the ownership test must be too.
    const name = rec.name.toLowerCase();
    // The apex NS is regenerated alongside the SOA. A NON-apex NS is a real
    // delegation for a child zone and must survive; `SOA` is absent from
    // RR_TYPES, so the apex SOA never reaches here at all.
    if (name === '@' && rec.type === 'NS') continue;
    if (rec.type === 'A' && owned.has(name)) continue;
    kept.push(line.trimEnd());
  }
  return kept;
}

/**
 * Where an A record for `fqdn` belongs among the zones BIND serves: the
 * longest zone name that `fqdn` sits under, and the owner name relative to
 * it. Null when no served zone covers it (e.g. `ocs.localdomain`).
 */
export function zoneForFqdn(fqdn: string, zoneNames: string[]): { zone: string; label: string } | null {
  const name = fqdn.toLowerCase().replace(/\.$/, '');
  let best: { zone: string; label: string } | null = null;
  for (const z of zoneNames) {
    const zone = z.toLowerCase().replace(/\.$/, '');
    if (!zone || !name.endsWith(`.${zone}`)) continue;
    const label = name.slice(0, -(zone.length + 1));
    if (!best || zone.length > best.zone.length) best = { zone, label };
  }
  return best;
}

/**
 * Put exactly one `/etc/hosts` line carrying `marker` (as a trailing comment),
 * mapping `fqdn` to `ip`. A previous line with the same marker is replaced, so
 * a renamed FQDN does not leave the old name behind; other lines are untouched.
 */
export function upsertMarkedHostsLine(raw: string, ip: string, fqdn: string, marker: string): string {
  const tag = `# ${marker}`;
  const line = `${ip}  ${fqdn}  ${tag}`;
  const kept = raw.split('\n').filter(l => !l.trimEnd().endsWith(tag));
  while (kept.length && kept[kept.length - 1] === '') kept.pop();
  return `${kept.join('\n')}\n${line}\n`;
}

/**
 * The HSS line IMS Configure keeps in /etc/hosts for cdp (which resolves its
 * `<Peer FQDN>` with a synchronous getaddrinfo()).
 *
 * The old inline code appended a new line whenever the file did not already
 * contain the new FQDN, so an IMS domain change — the PLMN Migration Wizard,
 * say — left `127.0.1.3 hss.ims.mnc070.mcc999...` behind beside the new one.
 * This replaces any line that is exactly `<ip> hss.ims.mnc<3>.mcc<3>.3gppnetwork.org`
 * (the shape only this writer produces) with the new one, in place, and
 * appends only when there was none. A line with a different address or extra
 * aliases was written by someone else and is kept.
 */
export function upsertImsHssHostsLine(raw: string, ip: string, fqdn: string): string {
  const line = `${ip}  ${fqdn}`;
  const ipRe = ip.replace(/\./g, '\\.');
  const ours = new RegExp(`^\\s*${ipRe}\\s+hss\\.ims\\.mnc\\d{3}\\.mcc\\d{3}\\.3gppnetwork\\.org\\s*$`);
  const out: string[] = [];
  let placed = false;
  for (const l of raw.split('\n')) {
    if (ours.test(l)) {
      if (!placed) { out.push(line); placed = true; }
      continue;
    }
    out.push(l);
  }
  if (placed) return out.join('\n');
  while (out.length && out[out.length - 1] === '') out.pop();
  return `${out.join('\n')}\n${line}\n`;
}
