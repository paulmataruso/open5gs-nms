import * as fs from 'fs';
import * as path from 'path';
import {
  BIND_NAMESERVER,
  HOST_RESOLV_CONF,
  HOST_RESOLVED_CONF,
  RESOLV_CONF_USING_BIND,
  firstNameserver,
  resolverUsesBind,
  withStubListenerDisabled,
} from '../resolver-conf';

/**
 * Two places fix the system resolver so NF FQDN lookups reach the local BIND
 * rather than systemd-resolved's stub: the POST /api/bind/fix-resolver route
 * and the DNS/FQDN Migration Wizard's Phase A. They carried byte-identical
 * copies of the resolved.conf edit and the same literals, and neither was
 * tested -- while getting this wrong is the difference between a migrated
 * core and every NF crash-looping at once (CLAUDE.md pattern #6).
 */

const SRC = path.resolve(__dirname, '../../..');

describe('disabling systemd-resolved\'s stub listener', () => {
  it('uncomments the stock Ubuntu default', () => {
    // This is the case that actually occurs on a fresh host.
    const stock = [
      '#  This file is part of systemd.',
      '[Resolve]',
      '#DNS=',
      '#DNSStubListener=yes',
      '#ReadEtcHosts=yes',
    ].join('\n');
    const out = withStubListenerDisabled(stock);
    expect(out).toContain('DNSStubListener=no');
    expect(out).not.toContain('#DNSStubListener=yes');
    // Everything else is left alone.
    expect(out).toContain('[Resolve]');
    expect(out).toContain('#DNS=');
    expect(out).toContain('#ReadEtcHosts=yes');
  });

  it('rewrites an already-uncommented directive in place', () => {
    const out = withStubListenerDisabled('[Resolve]\nDNSStubListener=yes\n');
    expect(out).toBe('[Resolve]\nDNSStubListener=no\n');
  });

  it('is idempotent', () => {
    const once = withStubListenerDisabled('[Resolve]\n#DNSStubListener=yes\n');
    expect(withStubListenerDisabled(once)).toBe(once);
  });

  it('appends the directive when the file does not mention it', () => {
    const out = withStubListenerDisabled('[Resolve]\nDNS=1.1.1.1\n');
    expect(out).toBe('[Resolve]\nDNS=1.1.1.1\nDNSStubListener=no\n');
  });

  it('appends exactly one newline, whatever the file ended with', () => {
    for (const tail of ['', '\n', '\n\n\n']) {
      const out = withStubListenerDisabled(`[Resolve]${tail}`);
      expect(out).toBe('[Resolve]\nDNSStubListener=no\n');
    }
  });

  it('edits only the first matching line, leaving a stray duplicate visible', () => {
    // A hand-edited file with two directives is already broken; silently
    // rewriting both would hide that rather than leaving it to be noticed.
    const out = withStubListenerDisabled('DNSStubListener=yes\nDNSStubListener=yes\n');
    expect(out).toBe('DNSStubListener=no\nDNSStubListener=yes\n');
  });
});

describe('deciding whether the resolver already points at BIND', () => {
  it('reads the first nameserver', () => {
    expect(firstNameserver('nameserver 127.0.0.1\n')).toBe('127.0.0.1');
    expect(firstNameserver('# comment\nnameserver 8.8.8.8\n')).toBe('8.8.8.8');
  });

  it('tolerates the tab/multi-space forms resolv.conf allows', () => {
    expect(firstNameserver('nameserver\t127.0.0.1\n')).toBe('127.0.0.1');
    expect(firstNameserver('nameserver    127.0.0.1\n')).toBe('127.0.0.1');
  });

  it('returns undefined when no nameserver is named', () => {
    expect(firstNameserver('search example.net\n')).toBeUndefined();
    expect(firstNameserver('')).toBeUndefined();
  });

  it('recognises the stock Ubuntu stub as NOT fixed', () => {
    // 127.0.0.53 is systemd-resolved's own stub -- the whole problem.
    expect(resolverUsesBind('nameserver 127.0.0.53\noptions edns0\n')).toBe(false);
  });

  it('keys on the FIRST nameserver, not merely mentioning the right one', () => {
    // glibc tries them in order, so a stub listed first still wins. A check
    // that searched the whole file would call this fixed when it is not.
    expect(resolverUsesBind('nameserver 127.0.0.53\nnameserver 127.0.0.1\n')).toBe(false);
    expect(resolverUsesBind('nameserver 127.0.0.1\nnameserver 127.0.0.53\n')).toBe(true);
  });

  it('accepts what this project itself writes', () => {
    // Closes the loop: the content we write must satisfy our own check, or
    // every run would report the fix as still needed.
    expect(resolverUsesBind(RESOLV_CONF_USING_BIND)).toBe(true);
    expect(firstNameserver(RESOLV_CONF_USING_BIND)).toBe(BIND_NAMESERVER);
  });
});

describe('both writers use the shared text, not their own copy', () => {
  const read = (p: string): string => fs.readFileSync(path.join(SRC, p), 'utf-8');
  const BIND = 'interfaces/rest/bind-controller.ts';
  const MIGRATION = 'application/use-cases/dns-migration-usecase.ts';

  it('neither re-implements the DNSStubListener edit', () => {
    for (const f of [BIND, MIGRATION]) {
      expect(read(f)).not.toContain('DNSStubListener=no');
    }
  });

  it('neither hardcodes the resolver paths or the nameserver line', () => {
    for (const f of [BIND, MIGRATION]) {
      const src = read(f);
      expect(src).not.toContain("'/proc/1/root/etc/resolv.conf'");
      expect(src).not.toContain("'/proc/1/root/etc/systemd/resolved.conf'");
      expect(src).not.toContain("'nameserver 127.0.0.1\\n'");
    }
  });

  it('both import from the shared module', () => {
    for (const f of [BIND, MIGRATION]) {
      expect(read(f)).toContain("domain/services/resolver-conf");
    }
  });

  it('keeps the status reader\'s absence-vs-wrong distinction', () => {
    // bind-controller's resolvConfBypassesBind deliberately reports FALSE for a
    // resolv.conf naming no nameserver at all: that is a different problem, and
    // flagging it here would put a "repair resolver" prompt on a host this fix
    // would not help. The obvious simplification to `!resolverUsesBind(real)`
    // inverts exactly that case, so the guard is pinned.
    const src = read(BIND);
    // lastIndexOf, not indexOf: the first occurrence is the \`let ... = false\`
    // initialiser, and asserting against that passes while checking nothing.
    const i = src.lastIndexOf('resolvConfBypassesBind = ');
    expect(i).toBeGreaterThan(-1);
    const assignment = src.slice(i, src.indexOf(';', i));
    expect(assignment).toContain('!== undefined');
    expect(assignment).not.toContain('!resolverUsesBind');
  });

  it('the paths still address the host root through /proc/1/root', () => {
    // The backend container reaches host files this way; a path missing the
    // prefix would silently edit the CONTAINER's own resolver instead, which
    // changes nothing on the host and looks like success.
    expect(HOST_RESOLV_CONF).toBe('/proc/1/root/etc/resolv.conf');
    expect(HOST_RESOLVED_CONF).toBe('/proc/1/root/etc/systemd/resolved.conf');
  });
});
