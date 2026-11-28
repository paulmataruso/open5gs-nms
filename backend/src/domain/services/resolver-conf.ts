/**
 * The system resolver fix, as pure text operations.
 *
 * Every 5GC NF resolves its own advertise FQDN synchronously at startup and
 * aborts fatally if it cannot (CLAUDE.md pattern #6), and that lookup goes
 * through /etc/resolv.conf. If resolv.conf still points at systemd-resolved's
 * stub (127.0.0.53, the stock Ubuntu default) then BIND being perfectly
 * healthy is irrelevant, because it is never consulted.
 *
 * Two places perform this fix: bind-controller.ts's `fixResolver()` (the
 * POST /api/bind/fix-resolver route) and dns-migration-usecase.ts's
 * `ensureSystemResolverUsesBind()` (folded into Phase A so it cannot be
 * forgotten). They carried byte-identical copies of the resolved.conf edit,
 * the same three literals and the same nameserver detection.
 *
 * Only the TEXT is shared here, deliberately. The two callers write the host
 * through different mechanisms -- direct fs on /proc/1/root versus the
 * injected IHostExecutor -- and that difference is correct for their layers,
 * so folding the IO together would mean the application layer importing from
 * interfaces/rest. Both import this instead, and neither imports the other.
 */

/** systemd-resolved's own config; its stub listener owns :53 by default. */
export const HOST_RESOLVED_CONF = '/proc/1/root/etc/systemd/resolved.conf';

/** The file every NF's getaddrinfo() actually reads. */
export const HOST_RESOLV_CONF = '/proc/1/root/etc/resolv.conf';

/** What resolv.conf must contain for NF lookups to reach the local BIND. */
export const RESOLV_CONF_USING_BIND = 'nameserver 127.0.0.1\n';

/** The address a resolv.conf pointing at BIND names. */
export const BIND_NAMESERVER = '127.0.0.1';

/**
 * Turn systemd-resolved's stub listener off, whether the directive is
 * present, commented out, or absent entirely.
 *
 * The commented form is the one that matters in practice: stock Ubuntu ships
 * `#DNSStubListener=yes`, and a pattern anchored on an uncommented directive
 * would append a second line while leaving the comment in place -- which
 * still works, but makes the file confusing to read and diff.
 */
export function withStubListenerDisabled(raw: string): string {
  return /^#?DNSStubListener=/m.test(raw)
    ? raw.replace(/^#?DNSStubListener=.*/m, 'DNSStubListener=no')
    : raw.trimEnd() + '\nDNSStubListener=no\n';
}

/** The first nameserver resolv.conf names, if it names one. */
export function firstNameserver(raw: string): string | undefined {
  return raw.match(/^nameserver\s+(\S+)/m)?.[1];
}

/**
 * Whether NF lookups already reach the local BIND.
 *
 * Keyed on the FIRST nameserver because that is the one glibc tries first; a
 * resolv.conf listing 127.0.0.53 ahead of 127.0.0.1 is NOT fixed, even though
 * it mentions the right address.
 */
export function resolverUsesBind(raw: string): boolean {
  return firstNameserver(raw) === BIND_NAMESERVER;
}
