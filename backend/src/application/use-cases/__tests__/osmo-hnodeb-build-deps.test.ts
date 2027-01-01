import { buildOsmoHnodebScript } from '../osmo-hnodeb-build';

// Every pkg-config module osmo-hnodeb 0.1.0's configure.ac checks for, mapped to
// the Ubuntu -dev package that ships its .pc file. The build once omitted
// libosmo-abis-dev and failed on a stock host with
// "Package requirements (libosmoabis >= 1.3.0) were not met".
const REQUIRED_DEV_PACKAGES: Record<string, string> = {
  libasn1c: 'osmo-libasn1c-dev',
  libosmocore: 'libosmocore-dev',
  libosmoabis: 'libosmo-abis-dev',
  libosmotrau: 'libosmo-abis-dev',
  'libosmo-netif': 'libosmo-netif-dev',
  'libosmo-sigtran': 'libosmo-sigtran-dev',
  'libosmo-rua': 'libosmo-rua-dev',
  'libosmo-ranap': 'libosmo-ranap-dev',
  'libosmo-hnbap': 'libosmo-hnbap-dev',
};

describe('osmo-hnodeb build installs every -dev package configure.ac needs', () => {
  const script = buildOsmoHnodebScript();
  const aptLine = script.slice(script.indexOf('apt-get install -y'), script.indexOf('stop_heartbeat', script.indexOf('apt-get install -y')));
  const pkgs = new Set(aptLine.replace(/\\\n/g, ' ').split(/\s+/));

  it.each(Object.entries(REQUIRED_DEV_PACKAGES))('%s comes from %s', (_pc, pkg) => {
    expect(pkgs.has(pkg)).toBe(true);
  });
});
