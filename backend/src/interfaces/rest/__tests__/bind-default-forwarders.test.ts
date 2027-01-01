import * as fs from 'fs';
import * as path from 'path';
import { parseUpstreamResolvers, FALLBACK_RESOLVERS } from '../../../infrastructure/network/host-resolvers';
import { defaultForwarders } from '../bind-controller';

// BIND used to be seeded with forwarders 8.8.8.8/8.8.4.4 whenever it had none
// (Install's seeding and /repair both). That sends every external lookup
// off-site even on a network with its own DNS, and breaks resolution outright
// where outbound DNS is blocked or internal zones exist. The default is now
// the host's own upstream resolvers, with a public fallback only when none can
// be found.

// named.conf.options "absent" so readListenOn() returns its loopback default,
// and a fixed set of host interfaces -- nothing here depends on the machine
// running the tests.
const OWN_NAMED_OPTIONS = '/proc/1/root/etc/bind/named.conf.options';
jest.mock('fs', (): typeof import('fs') => {
  const real = jest.requireActual<typeof import('fs')>('fs');
  return { ...real, existsSync: (p: fs.PathLike): boolean => (p === OWN_NAMED_OPTIONS ? false : real.existsSync(p)) };
});
jest.mock('os', () => ({
  ...jest.requireActual<typeof import('os')>('os'),
  networkInterfaces: (): Record<string, Array<{ family: string; address: string }>> => ({
    lo: [{ family: 'IPv4', address: '127.0.0.1' }],
    ens18: [{ family: 'IPv4', address: '172.16.0.60' }, { family: 'IPv6', address: 'fe80::1' }],
  }),
}));

// systemd-resolved's upstream list on a host whose DHCP hands out the LAN's
// DNS and, by misconfiguration, this host itself.
const RESOLVED = 'nameserver 127.0.0.53\nnameserver 172.16.0.50\nnameserver 172.16.0.60\nnameserver 172.16.0.38\n';

function discoverFrom(text: string) {
  const seen: string[][] = [];
  const discover = (exclude: string[] = []) => {
    seen.push(exclude);
    const found = parseUpstreamResolvers([text], exclude);
    return found.length > 0
      ? { resolvers: found, source: 'host' as const }
      : { resolvers: [...FALLBACK_RESOLVERS], source: 'fallback' as const };
  };
  return { discover, seen };
}

describe('defaultForwarders', () => {
  it("uses the host's own upstream resolvers", () => {
    const { discover } = discoverFrom(RESOLVED);
    expect(defaultForwarders(discover)).toEqual({ resolvers: ['172.16.0.50', '172.16.0.38'], source: 'host' });
  });

  it("excludes loopback, BIND's listen-on and this host's own addresses", () => {
    const { discover, seen } = discoverFrom(RESOLVED);
    const { resolvers } = defaultForwarders(discover);
    expect(resolvers).not.toContain('127.0.0.53');
    expect(resolvers).not.toContain('172.16.0.60');
    expect(seen[0]).toEqual(expect.arrayContaining(['127.0.0.1', '172.16.0.60']));
  });

  it('falls back to public resolvers only when the host has none', () => {
    const { discover } = discoverFrom('nameserver 127.0.0.53\n');
    expect(defaultForwarders(discover)).toEqual({ resolvers: [...FALLBACK_RESOLVERS], source: 'fallback' });
  });
});

describe('no hardcoded forwarders default is left', () => {
  const src = (rel: string): string => fs.readFileSync(path.resolve(__dirname, rel), 'utf-8')
    // comments may mention the old value; code may not
    .split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');

  it('bind-controller seeds and repairs through defaultForwarders()', () => {
    const bind = src('../bind-controller.ts');
    expect(bind).not.toMatch(/8\.8\.8\.8|8\.8\.4\.4/);
    const repair = bind.slice(bind.indexOf('function repairZonesAndOptions('));
    expect(repair.slice(0, repair.indexOf('\n}\n'))).toMatch(/defaultForwarders\(\)/);
  });

  it("VoWiFi's fallback named.conf.options uses the same default", () => {
    const vowifi = src('../vowifi-controller.ts');
    expect(vowifi).not.toMatch(/forwarders \{ 8\.8\.8\.8/);
    expect(vowifi).toMatch(/forwarders \{ \$\{defaultForwarders\(\)\.resolvers/);
  });
});
