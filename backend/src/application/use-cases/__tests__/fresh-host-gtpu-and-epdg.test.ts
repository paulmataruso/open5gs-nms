/**
 * Fresh-host fixes pinned together: SGW-U and UPF sharing UDP 2152, the ePDG's
 * XDP interface in existing-IP mode, and the ePDG colliding with GTP-U.
 */
import { gtpuPortConflictMessage } from '../auto-config-preflight';
import { CrossServiceValidator } from '../../../domain/services/cross-service-validator';
import { AllConfigs } from '../../../domain/interfaces/config-repository';
import { ValidationError } from '../../../domain/value-objects/validation-result';
import { interfaceHoldingAddress, epdgYamlConf, gtpuBindersOf } from '../../../interfaces/rest/vowifi-controller';

describe('gtpuPortConflictMessage (Auto-Config Apply preflight)', () => {
  it('refuses SGW-U and UPF on the same address, naming the host\'s spare addresses', () => {
    const m = gtpuPortConflictMessage({ sgwuGtpIP: '192.0.2.4', upfGtpIP: '192.0.2.4' }, ['127.0.0.1', '192.0.2.4', '192.0.2.9']);
    expect(m).toMatch(/both bind UDP port 2152/);
    expect(m).toContain('192.0.2.9');
    expect(m).not.toContain('127.0.0.1,');
  });
  it('on a single-address host explains how to get a second one', () => {
    expect(gtpuPortConflictMessage({ sgwuGtpIP: '192.0.2.4', upfGtpIP: '192.0.2.4' }, ['192.0.2.4'])).toMatch(/only one usable address/);
  });
  it('treats a wildcard on either side as colliding', () => {
    expect(gtpuPortConflictMessage({ sgwuGtpIP: '0.0.0.0', upfGtpIP: '192.0.2.4' })).not.toBeNull();
  });
  it('passes distinct addresses, blanks, and an Apply that does not touch interfaces', () => {
    expect(gtpuPortConflictMessage({ sgwuGtpIP: '10.0.71.6', upfGtpIP: '10.0.71.7' })).toBeNull();
    expect(gtpuPortConflictMessage({ sgwuGtpIP: '', upfGtpIP: '192.0.2.4' })).toBeNull();
    expect(gtpuPortConflictMessage({ applyInterfaces: false, sgwuGtpIP: '192.0.2.4', upfGtpIP: '192.0.2.4' })).toBeNull();
  });
});

function cfg(sgwu: string, upf: string, smfSessions?: unknown[]): AllConfigs {
  return {
    nrf: { sbi: { addr: '127.0.0.10', port: 7777 }, rawYaml: {} },
    amf: { sbi: { addr: '127.0.0.5', port: 7777 }, ngap: { addr: '127.0.0.5' }, guami: [], tai: [], plmn_support: [], rawYaml: {} },
    smf: { sbi: { addr: '127.0.0.4', port: 7777 }, pfcp: { addr: '127.0.0.4' }, rawYaml: smfSessions ? { smf: { session: smfSessions } } : {} },
    upf: { pfcp: { addr: '127.0.0.7' }, gtpu: { addr: upf }, rawYaml: { upf: { gtpu: { server: [{ address: upf }] } } } },
    sgwu: { rawYaml: { sgwu: { gtpu: { server: [{ address: sgwu }] } } } },
    ausf: { sbi: { addr: '127.0.0.11', port: 7777 }, rawYaml: {} },
    mme: { rawYaml: {} },
  } as unknown as AllConfigs;
}

describe('CrossServiceValidator fresh-host rules', () => {
  const v = new CrossServiceValidator();
  const gtpuErrors = (c: AllConfigs): ValidationError[] => v.validate(c).errors.filter(e => e.field === 'upf.gtpu.server');
  it('is an ERROR for SGW-U and UPF on one GTP-U address', () => {
    const e = gtpuErrors(cfg('192.0.2.4', '192.0.2.4'));
    expect(e).toHaveLength(1);
    expect(e[0].severity).toBe('error');
  });
  it('is silent for the stock loopback pair and for distinct dummies', () => {
    expect(gtpuErrors(cfg('127.0.0.6', '127.0.0.7'))).toEqual([]);
    expect(gtpuErrors(cfg('10.0.71.6', '10.0.71.7'))).toEqual([]);
  });
  it('warns when a dnn-less pool is listed before the ims pool', () => {
    const errs = v.validate(cfg('127.0.0.6', '127.0.0.7', [
      { subnet: '10.45.0.0/16', gateway: '10.45.0.1' },
      { subnet: '10.46.0.0/24', gateway: '10.46.0.1', dnn: 'ims' },
    ])).warnings.filter(e => e.field === 'smf.session');
    expect(errs).toHaveLength(1);
    expect(errs[0].severity).toBe('warning');
    expect(v.validate(cfg('127.0.0.6', '127.0.0.7', [
      { subnet: '10.46.0.0/24', gateway: '10.46.0.1', dnn: 'ims' },
      { subnet: '10.45.0.0/16', gateway: '10.45.0.1' },
    ])).warnings.filter(e => e.field === 'smf.session')).toEqual([]);
  });
});

describe('ePDG existing-IP mode', () => {
  const IP_O = [
    '1: lo    inet 127.0.0.1/8 scope host lo\\       valid_lft forever',
    '2: eth0    inet 192.0.2.4/24 metric 100 brd 192.0.2.255 scope global dynamic eth0',
    '2: eth0    inet 192.0.2.40/24 scope global secondary eth0:epdg',
    '7: dummy-dns    inet 10.0.71.53/32 scope global dummy-dns',
  ].join('\n');
  it('finds the interface that actually holds the address, aliases stripped', () => {
    expect(interfaceHoldingAddress(IP_O, '192.0.2.40')).toBe('eth0');
    expect(interfaceHoldingAddress(IP_O, '10.0.71.53')).toBe('dummy-dns');
    expect(interfaceHoldingAddress(IP_O, '192.0.2.4')).toBe('eth0');
    expect(interfaceHoldingAddress(IP_O, '192.0.2.44')).toBeNull();
  });
  const base = { epdgIp: '192.0.2.40', mcc: '001', mnc: '01', realm: 'r', aaaListenIp: '127.0.0.11', smfGtpcIp: '127.0.0.4', swmLocalIp: '127.0.0.12' };
  it('renders XDP on that interface, and keeps dummy-epdg by default', () => {
    expect(epdgYamlConf({ ...base, xdpInterface: 'eth0' })).toMatch(/xdp_interface: eth0\b/);
    expect(epdgYamlConf({ ...base, easycore: true, xdpInterface: 'eth0' })).toMatch(/xdp_interface: eth0\b/);
    expect(epdgYamlConf(base)).toMatch(/xdp_interface: dummy-epdg\b/);
  });
  it('refuses an ePDG address that SGW-U or UPF already use for GTP-U', () => {
    const read = (nf: 'sgwu' | 'upf'): string => `${nf}:\n  gtpu:\n    server:\n      - address: ${nf === 'sgwu' ? '192.0.2.4' : '10.0.71.7'}\n`;
    expect(gtpuBindersOf('192.0.2.4', read)).toEqual(['SGW-U']);
    expect(gtpuBindersOf('10.0.71.7', read)).toEqual(['UPF']);
    expect(gtpuBindersOf('192.0.2.40', read)).toEqual([]);
  });
});
