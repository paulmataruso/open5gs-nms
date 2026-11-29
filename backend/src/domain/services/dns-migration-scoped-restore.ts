/**
 * Scoped restore for the two SHARED host files the DNS/FQDN Migration Wizard
 * rolls back.
 *
 * Its rollback used to copy the whole backed-up file over the live one, which
 * is only correct if nothing else has touched that file since the backup was
 * taken. Both of these files have several owners by design:
 *
 *   named.conf.local   IMS, VoWiFi and this wizard each keep their own zones
 *                      in the one file (CLAUDE.md architectural pattern #4)
 *   <svc>.conf         smf.conf holds THREE independently-owned ConnectPeer
 *                      lines -- Gx (core), S6b (VoWiFi's `aaa.*`) and Gy
 *                      (OCS's `ocs.*`) -- each module owning only its own
 *                      naming slot (CLAUDE.md architectural pattern #17)
 *
 * So a rollback run after another module had configured itself silently
 * deleted that module's work: an IMS or VoWiFi zone stanza, or OCS's Gy peer,
 * which takes prepaid charging down. Backups are addressed by id and listed in
 * the UI, so the window between taking one and rolling back to it is not
 * necessarily short.
 *
 * These functions restore only what the wizard itself changes, element by
 * element, and leave every other byte as the live file has it. The owned sets
 * below are read off the wizard's own apply path, not guessed -- keep them in
 * step with it.
 *
 * Pure string functions with no imports, like named-conf-zones.ts beside it,
 * so they are directly testable and add no dependency between controllers
 * (CLAUDE.md architectural pattern #16).
 */

/**
 * Zones the wizard owns: `5gc.mnc<mnc>.mcc<mcc>.3gppnetwork.org` and the
 * `epc.` sibling (see sgcDomain()/epcDomain() in dns-migration-usecase.ts).
 *
 * Pattern-scoped rather than derived from the migration state on purpose: it
 * is correct with no state file to read, and it cannot reach an `ims.*` or a
 * VoWiFi zone however stale that state is.
 */
export const WIZARD_ZONE_RE = /^(?:5gc|epc)\.mnc\d+\.mcc\d+\.3gppnetwork\.org$/;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Every zone name that has a stanza in `raw`, in file order. */
export function zoneNamesIn(raw: string): string[] {
  return [...raw.matchAll(/zone\s+"([^"]+)"\s*\{/g)].map(m => m[1]);
}

/**
 * One zone stanza by exact name.
 *
 * `[^}]*` stops at the first closing brace, matching a FLAT stanza -- which is
 * all any module here emits (`type` and `file` only), the same assumption
 * named-conf-zones.ts documents.
 */
function zoneStanzaRe(zoneName: string): RegExp {
  return new RegExp(`zone\\s+"${escapeRe(zoneName)}"\\s*\\{[^}]*\\};?\\s*`, 'g');
}

function extractZoneStanza(raw: string, zoneName: string): string | null {
  return zoneStanzaRe(zoneName).exec(raw)?.[0] ?? null;
}

/**
 * Put the wizard's own zone stanzas back as `backup` had them, leaving every
 * other module's zones exactly as `live` has them.
 *
 * A wizard zone in the backup is restored to the backup's version; one only in
 * the live file is removed, since the wizard created it after the backup was
 * taken and rolling back should undo that.
 */
export function restoreWizardZones(
  backup: string,
  live: string,
  ownedRe: RegExp = WIZARD_ZONE_RE,
): string {
  const owned = [...new Set([...zoneNamesIn(backup), ...zoneNamesIn(live)])]
    .filter(z => ownedRe.test(z));
  let out = live;
  for (const zone of owned) {
    const fromBackup = extractZoneStanza(backup, zone);
    if (fromBackup === null) {
      out = out.replace(zoneStanzaRe(zone), '');
    } else if (extractZoneStanza(out, zone) !== null) {
      out = out.replace(zoneStanzaRe(zone), fromBackup);
    } else {
      out = `${out.trimEnd()}\n\n${fromBackup}`;
    }
  }
  return out;
}

// ── freeDiameter <svc>.conf ──────────────────────────────────────────────────

/**
 * The single-line directives the wizard rewrites, comments out or inserts.
 *
 * Identity and Realm it rewrites; TLS_Cred and TLS_CA it comments out (both
 * are needed together -- see the long comment on its own apply path for the
 * three live crashes that established that); SecPort = 0 it INSERTS after
 * Realm, so a restore has to REMOVE that line when the backup has none.
 */
const OWNED_DIRECTIVES = ['Identity', 'Realm', 'TLS_Cred', 'TLS_CA', 'SecPort'] as const;

/** One directive line, commented or not, with its trailing newline. */
function directiveRe(name: string): RegExp {
  return new RegExp(`^[ \\t]*#?[ \\t]*${escapeRe(name)}[ \\t]*=.*$\\n?`, 'm');
}

/**
 * One ConnectPeer block, keyed on the PEER NAME rather than the full identity,
 * because the whole point of the migration is that the domain half differs
 * between the backup (`mme.localdomain`) and the live file
 * (`mme.epc.mnc001.mcc001.3gppnetwork.org`).
 */
function peerBlockRe(peer: string): RegExp {
  return new RegExp(
    `^[ \\t]*ConnectPeer[ \\t]*=[ \\t]*"${escapeRe(peer)}\\.[^"]*"[^{]*\\{[^}]*\\}[ \\t]*;?[ \\t]*\\n?`,
    'm',
  );
}

function extractPeerBlock(raw: string, peer: string): string | null {
  return peerBlockRe(peer).exec(raw)?.[0] ?? null;
}

/**
 * Put the wizard-owned parts of one freeDiameter `<svc>.conf` back as `backup`
 * had them, leaving every other byte as `live` has it.
 *
 * `ownedPeers` is the wizard's own EPC_CONF_SERVICES list. Its apply path
 * explicitly skips any ConnectPeer whose name is not in that list, so passing
 * the same list here is what keeps OCS's `ocs.*` Gy line and VoWiFi's `aaa.*`
 * S6b line out of the restore.
 */
export function restoreWizardFreeDiameter(
  backup: string,
  live: string,
  ownedPeers: readonly string[],
): string {
  let out = live;

  for (const name of OWNED_DIRECTIVES) {
    const fromBackup = directiveRe(name).exec(backup)?.[0];
    const inLive = directiveRe(name).exec(out)?.[0];
    if (fromBackup === undefined && inLive !== undefined) {
      out = out.replace(directiveRe(name), '');
    } else if (fromBackup !== undefined && inLive !== undefined) {
      out = out.replace(directiveRe(name), fromBackup);
    } else if (fromBackup !== undefined) {
      out = `${out.trimEnd()}\n${fromBackup}`;
    }
  }

  for (const peer of ownedPeers) {
    const fromBackup = extractPeerBlock(backup, peer);
    const inLive = extractPeerBlock(out, peer);
    if (fromBackup === null && inLive !== null) {
      out = out.replace(peerBlockRe(peer), '');
    } else if (fromBackup !== null && inLive !== null) {
      out = out.replace(peerBlockRe(peer), fromBackup);
    } else if (fromBackup !== null) {
      out = `${out.trimEnd()}\n${fromBackup}`;
    }
  }

  return out;
}
