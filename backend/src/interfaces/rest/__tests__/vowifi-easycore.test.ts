import * as fs from 'fs';
import * as path from 'path';
import {
  buildVowifiScript, easycoreEpdgStageBuildCommand, parseEasycoreEpdgBuildInfo, easycoreEpdgBuildStale,
  EASYCORE_EPDG_PATCH_REV, EASYCORE_EPDG_STAGE_DIR, EASYCORE_EPDG_BUILD_INFO, VECTORCORE_PATCH_REV,
} from '../../../application/use-cases/vowifi-build';
import {
  epdgYamlConf, aaaConfigFile, upsertSmfAaaPeer, upsertHssAaaPeer, vectorcoreEpdgUnit, currentVowifiBuildPins,
  computeConfigStale, VOWIFI_CONFIG_GEN_VERSION,
} from '../vowifi-controller';
import { EASYCORE_PINS } from '../../../config/easycore-pins';

const REPO = path.resolve(__dirname, '../../../../..');
const EASYCORE_DIR = path.join(REPO, 'backup-restore', 'easycore');
const REALM = 'epc.mnc001.mcc001.3gppnetwork.org';
const YAML_IN = { epdgIp: '10.0.1.190', mcc: '001', mnc: '01', realm: REALM, aaaListenIp: '127.0.0.11', smfGtpcIp: '127.0.0.4', swmLocalIp: '127.0.0.16' };

/** Every `key: value` of one top-level section of the ePDG's flat YAML. */
function section(yaml: string, name: string): Record<string, string> {
  const out: Record<string, string> = {};
  let cur = '';
  for (const raw of yaml.split('\n')) {
    const line = raw.replace(/#.*/, '');
    if (!line.trim()) continue;
    if (!line.startsWith(' ') && line.trim().endsWith(':')) { cur = line.trim().slice(0, -1); continue; }
    if (cur !== name) continue;
    const i = line.indexOf(':');
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

describe('VoWiFi on the EasyCore stack', () => {
  const yaml = epdgYamlConf({ ...YAML_IN, easycore: true });

  it('epdg.yaml adds the EasyCore-ePDG keys', () => {
    expect(section(yaml, 'gtp').restart_counter_file).toBe('/var/lib/epdg/state/restart-counter');
    expect(section(yaml, 'gtp').release_on_error_indication).toBe('true');
    expect(section(yaml, 'api').metrics_imsi_label).toBe('false');
  });

  it('epdg.yaml keeps what the NMS relies on', () => {
    expect(section(yaml, 'ikev2').listen_addr).toBe('10.0.1.190');
    expect(section(yaml, 'ikev2')).not.toHaveProperty('listen_addr_v6');
    expect(section(yaml, 'swm')).toMatchObject({ proto: 'sctp', local_addr: '127.0.0.16', peer_addr: '127.0.0.11', peer_port: '3868' });
    expect(section(yaml, 'api')).toMatchObject({ listen_address: '127.0.0.1', listen_port: '8091' });
  });

  it('epdg.yaml differs from legacy only by the three added keys', () => {
    const legacy = epdgYamlConf(YAML_IN).split('\n');
    const added = yaml.split('\n').filter(l => !legacy.includes(l));
    expect(added.map(l => l.trim().split(':')[0]).sort())
      .toEqual(['metrics_imsi_label', 'release_on_error_indication', 'restart_counter_file']);
    expect(yaml.split('\n').filter(l => l.trim()).length).toBe(legacy.filter(l => l.trim()).length + 3);
  });

  it('the restart counter directory is created by the unit', () => {
    expect(vectorcoreEpdgUnit({ easycore: true })).toMatch(/^StateDirectory=epdg\/state$/m);
    expect(vectorcoreEpdgUnit({ easycore: true })).toMatch(/^ExecStart=\/opt\/vectorcore\/epdg\/bin\/epdg -c \/etc\/vectorcore\/epdg\/epdg\.yaml$/m);
  });

  it('aaa.config: watchdog okay 0, otherwise the same file', () => {
    const ec = aaaConfigFile({ aaaListenIp: '127.0.0.11', realm: REALM, epdgFqdn: `epdg.${REALM}`, smfIdentity: `smf.${REALM}`, hssSwxIp: '127.0.0.8', easycore: true });
    expect(ec).toContain('{watchdog_config, [{okay, 0}, {suspect, 1}]}');
    expect(ec).toContain('{listen_ip, "127.0.0.11"}');
    expect(ec).toContain('{proto, sctp}');
  });

  it('AAA ConnectPeer lines carry TcTimer 5 / TwTimer 6, still exactly one aaa.* line', () => {
    const conf = 'ConnectPeer = "pcrf.x" { ConnectTo = "127.0.0.7"; No_TLS; };\nConnectPeer = "aaa.old" { ConnectTo = "127.0.0.11"; No_TLS; };\n';
    for (const out of [
      upsertSmfAaaPeer(conf, `aaa.${REALM}`, '127.0.0.11', { timers: true }),
      upsertHssAaaPeer(conf, `aaa.${REALM}`, '127.0.0.11', { timers: true }),
    ]) {
      expect(out).toContain(`ConnectPeer = "aaa.${REALM}" { ConnectTo = "127.0.0.11"; No_TLS; TcTimer = 5; TwTimer = 6; };`);
      expect(out.match(/ConnectPeer = "aaa\./g)).toHaveLength(1);
      expect(out).toContain('ConnectPeer = "pcrf.x" { ConnectTo = "127.0.0.7"; No_TLS; };');
    }
  });

  it('Install builds the stage with the shared script and installs it with install-stage.sh', () => {
    const script = buildVowifiScript({ stack: 'easycore', repoDir: '/opt/open5gs-nms' });
    expect(script).toContain('bash /opt/open5gs-nms/backup-restore/easycore/build-epdg.sh --stage /opt/easycore-stage/epdg');
    expect(script).toMatch(/install-stage\.sh install \/opt\/easycore-stage\/epdg "\$backup"/);
    // None of the legacy NMS source patches, no upstream VectorCore clone.
    expect(script).not.toContain('vectorcore-mobile');
    expect(script).not.toContain('sed -i');
    // The controller's progress polling keys on these markers, in order, done last.
    const steps = [...script.matchAll(/==STEP:([a-z_]+)==/g)].map(m => m[1]);
    expect(steps).toEqual(['preparing', 'installing_apt_deps', 'installing_vectorcore_epdg', 'installing_vectorcore_aaa', 'verifying', 'done']);
  });

  it('Install refuses without a usable host checkout path', () => {
    expect(() => buildVowifiScript({ stack: 'easycore' })).toThrow(/checkout path/);
    expect(() => buildVowifiScript({ stack: 'easycore', repoDir: 'relative/dir' })).toThrow();
    expect(() => buildVowifiScript({ stack: 'easycore', repoDir: '/opt/x; rm -rf /' })).toThrow();
  });

  it('stage build command', () => {
    expect(easycoreEpdgStageBuildCommand('/r', '/tmp/e.yaml')).toEqual([
      'bash', '/r/backup-restore/easycore/build-epdg.sh', '--stage', EASYCORE_EPDG_STAGE_DIR,
      '--work', '/opt/easycore-src/epdg', '--jobs', '2', '--validate-config', '/tmp/e.yaml',
    ]);
  });

  it('staleness follows the installed build-info', () => {
    const fresh = `epdg_ref=${EASYCORE_PINS.EPDG_REF}\naaa_upstream_pin=abc\nnms_patch_rev=${EASYCORE_EPDG_PATCH_REV}\n`;
    expect(easycoreEpdgBuildStale(parseEasycoreEpdgBuildInfo(fresh))).toBe(false);
    expect(easycoreEpdgBuildStale(parseEasycoreEpdgBuildInfo(fresh.replace(EASYCORE_PINS.EPDG_REF, 'f'.repeat(40))))).toBe(true);
    expect(easycoreEpdgBuildStale(parseEasycoreEpdgBuildInfo(fresh.replace(/nms_patch_rev=\d+/, 'nms_patch_rev=0')))).toBe(true);
    expect(easycoreEpdgBuildStale(parseEasycoreEpdgBuildInfo(''))).toBe(true); // a legacy build on an easycore host
    expect(currentVowifiBuildPins(true)).toEqual({ epdg: EASYCORE_PINS.EPDG_REF, aaa: null, patchRev: EASYCORE_EPDG_PATCH_REV });
    expect(currentVowifiBuildPins(false).patchRev).toBe(VECTORCORE_PATCH_REV);
  });

  it('configStale: legacy rule unchanged; configs written for the other stack are stale', () => {
    const v = VOWIFI_CONFIG_GEN_VERSION;
    expect(computeConfigStale({ configured: false, configuredWithVersion: null }, false)).toBe(false);
    expect(computeConfigStale({ configured: true, configuredWithVersion: v }, false)).toBe(false);
    expect(computeConfigStale({ configured: true, configuredWithVersion: v - 1 }, false)).toBe(true);
    // migrated host, VoWiFi not yet reconfigured
    expect(computeConfigStale({ configured: true, configuredWithVersion: v }, true)).toBe(true);
    expect(computeConfigStale({ configured: true, configuredWithVersion: v, configuredForStack: 'easycore' }, true)).toBe(false);
    // rolled back to legacy
    expect(computeConfigStale({ configured: true, configuredWithVersion: v, configuredForStack: 'easycore' }, false)).toBe(true);
  });

  describe('build-epdg.sh agrees with the backend', () => {
    const sh = fs.readFileSync(path.join(EASYCORE_DIR, 'build-epdg.sh'), 'utf-8');
    it('patch rev', () => {
      expect(sh).toMatch(new RegExp(`^NMS_PATCH_REV=${EASYCORE_EPDG_PATCH_REV}$`, 'm'));
    });
    it('stage layout and build-info path', () => {
      expect(sh).toContain('STAGE=/opt/easycore-stage/epdg');
      expect(sh).toContain(`"$root${EASYCORE_EPDG_BUILD_INFO}"`);
      expect(sh).toContain('"$root/opt/vectorcore/epdg/bin/epdg"');
      expect(sh).toContain('"$root/opt/vectorcore/aaa/bin/vectorcore-aaa"');
    });
    it('never prints the step marker the VoWiFi install reserves for its own end', () => {
      expect(sh).not.toMatch(/==STEP:done==/);
    });
    it('builds the pinned ref from pins.env', () => {
      expect(sh).toContain('. "$here/pins.env"');
      expect(sh).toContain('"$EPDG_REPO" "$EPDG_REF"');
    });
  });

  describe('NMS patches for EasyCore-ePDG', () => {
    const dir = path.join(EASYCORE_DIR, 'patches', 'epdg');
    const patches = fs.readdirSync(dir).filter(f => f.endsWith('.patch')).sort();
    it('are the scoped XFRM cleanup and the uplink ringbuf', () => {
      expect(patches).toEqual([
        '0001-xfrm-scope-startup-cleanup-to-own-objects.patch',
        '0002-gtpu-uplink-via-userspace-ringbuf-for-colocated-pgw.patch',
      ]);
    });
    it('0001 removes the host-wide flush and adds none', () => {
      const p = fs.readFileSync(path.join(dir, patches[0]), 'utf-8');
      const added = p.split('\n').filter(l => l.startsWith('+') && !l.startsWith('+++'));
      const removed = p.split('\n').filter(l => l.startsWith('-') && !l.startsWith('---'));
      expect(removed.join('\n')).toMatch(/xfrm\.FlushAll\(\)/);
      expect(removed.join('\n')).toMatch(/netlink\.XfrmPolicyFlush\(\)/);
      expect(removed.join('\n')).toMatch(/^-ip xfrm state flush$/m);
      expect(added.join('\n')).not.toMatch(/netlink\.Xfrm(Policy|State)Flush\(|^\+ip xfrm (state|policy) flush/m);
      expect(added.join('\n')).toMatch(/xfrm\.CleanupOwned\(ownSWuAddrs\(cfg\), false\)/);
    });
  });
});
