/**
 * Fresh-host fixes whose substance is WHERE something is called, pinned at
 * the source level (anchored on code, not comments).
 */
import * as fs from 'fs';
import * as path from 'path';
import { firstAnswer } from '../bind-controller';

const read = (p: string): string => fs.readFileSync(path.resolve(__dirname, p), 'utf-8');
const ims = read('../ims-controller.ts');
const vowifi = read('../vowifi-controller.ts');
const bind = read('../bind-controller.ts');
const index = read('../../../index.ts');

describe('legacy PyHSS build deps (pysctp needs <netinet/sctp.h>)', () => {
  it('installs libsctp-dev with the other PyHSS build deps', () => {
    expect(ims).toMatch(/'DEBIAN_FRONTEND=noninteractive apt-get install -y libmariadb-dev pkg-config build-essential libsctp-dev 2>&1'/);
  });
});

describe('host resolver goes through BIND after IMS/VoWiFi Configure', () => {
  it('IMS Configure switches it once bind9 is active and BEFORE any CSCF starts', () => {
    const loop = ims.indexOf("const svcs = ['bind9', 'mariadb'");
    const call = ims.indexOf('await ensureHostResolverUsesBind(`pcscf.${imsDomain}`)', loop);
    expect(loop).toBeGreaterThan(0);
    expect(call).toBeGreaterThan(loop);
    expect(ims.slice(loop, call)).toMatch(/else if \(svc === 'bind9'\)/);
  });
  it('VoWiFi Configure does the same after writing its zone', () => {
    const restart = vowifi.indexOf("await nsenter('systemctl', ['restart', 'bind9']);");
    const call = vowifi.indexOf('await ensureHostResolverUsesBind(`epdg.epc.${pubDomain}`)');
    expect(restart).toBeGreaterThan(0);
    expect(call).toBeGreaterThan(restart);
  });
  it('only switches after BIND answers both the local zone and an external name', () => {
    const fn = bind.slice(bind.indexOf('export async function ensureHostResolverUsesBind'));
    const local = fn.indexOf('if (!(await ask(localProbe)))');
    const ext = fn.indexOf('if (!(await ask(externalProbe)))');
    const fix = fn.indexOf('await fixResolver();');
    expect(local).toBeGreaterThan(0);
    expect(ext).toBeGreaterThan(local);
    expect(fix).toBeGreaterThan(ext);
  });
  it('firstAnswer reads an A record out of dig +short', () => {
    expect(firstAnswer('pcscf.example.\n192.0.2.7\n')).toBe('192.0.2.7');
    expect(firstAnswer(';; connection timed out\n')).toBeNull();
    expect(firstAnswer('')).toBeNull();
  });
});

describe('UE pools always get a return path', () => {
  it('runs at backend start and after IMS adds its pool', () => {
    expect(index).toMatch(/\n\s+ensureUePoolReturnPath\(hostExecutor, logger\)/);
    const upfWrite = ims.indexOf("writeYamlGuarded(HOST_UPF_YAML, updateUpfImsSession");
    const rp = ims.indexOf('await ensureUePoolReturnPath(new LocalHostExecutor(imsLogger), imsLogger)');
    expect(rp).toBeGreaterThan(upfWrite);
  });
});

describe('no site-specific address defaults in Configure routes', () => {
  it('VoWiFi and SecGW have no default bind addresses', () => {
    expect(vowifi).not.toMatch(/DEFAULT_EPDG_IP\s*=/);
    const secgw = read('../secgw-controller.ts');
    expect(secgw).not.toMatch(/DEFAULT_GATEWAY_IP\s*=|DEFAULT_POOL_CIDR\s*=/);
    expect(secgw).not.toMatch(/'10\.0\.1\.\d+(\/\d+)?'/);
  });
  it('SecGW\'s dummy is a /32 like every other module\'s, never a /24', () => {
    const secgw = read('../secgw-controller.ts');
    expect(secgw).toContain('await createDummyInterface(DUMMY_IF_NAME, gatewayIp, 32, true);');
    expect(secgw).not.toMatch(/createDummyInterface\([^)]*,\s*24\s*,/);
  });
});

describe('UE tun devices are persisted and brought up (ue-tun-persistence.ts)', () => {
  const autoConfig = read('../../../application/use-cases/auto-config.ts');
  it('runs at backend start, after IMS adds its pool, and after Auto-Config writes upf.yaml', () => {
    expect(index).toContain('ensureUpfTunDevices(hostExecutor, logger)');
    expect(ims.indexOf('const tun = await ensureUpfTunDevices(')).toBeGreaterThan(ims.indexOf('function updateUpfImsSession'));
    expect(ims.indexOf('const tun = await ensureUpfTunDevices(')).toBeGreaterThan(ims.indexOf("writeYamlGuarded(HOST_UPF_YAML, updateUpfImsSession"));
    expect(autoConfig).toContain("if (dedupedFiles.includes('upf.yaml')) await ensureUpfTunDevices(this.hostExecutor, this.logger);");
  });
});
