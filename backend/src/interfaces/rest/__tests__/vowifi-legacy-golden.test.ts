import * as fs from 'fs';
import * as path from 'path';
import { buildVowifiScript } from '../../../application/use-cases/vowifi-build';
import {
  epdgYamlConf, aaaConfigFile, upsertSmfAaaPeer, upsertHssAaaPeer,
  vectorcoreEpdgUnit, vectorcoreAaaUnit,
} from '../vowifi-controller';

/**
 * The legacy stack (no stack.json, or anything but 'easycore') must render
 * EXACTLY what it rendered before the EasyCore work: an existing deployment
 * that pulls this release must see no change to its build script, its config
 * files or its systemd units. The fixtures were captured from the code BEFORE
 * the stack-aware edits and are compared byte for byte. Never regenerate them
 * to make this pass; a legacy diff is the bug.
 */
const FIX = path.join(__dirname, 'fixtures', 'vowifi-legacy');
const golden = (name: string): string => fs.readFileSync(path.join(FIX, name), 'utf-8');

const REALM = 'epc.mnc001.mcc001.3gppnetwork.org';
const CONF = 'Identity = "smf.epc.mnc001.mcc001.3gppnetwork.org";\n'
  + 'ConnectPeer = "pcrf.epc.mnc001.mcc001.3gppnetwork.org" { ConnectTo = "127.0.0.7"; No_TLS; };\n'
  + 'ConnectPeer = "aaa.epc.mnc999.mcc999.3gppnetwork.org" { ConnectTo = "127.0.0.11"; No_TLS; };\n';
const YAML_IN = { epdgIp: '10.0.1.190', mcc: '001', mnc: '01', realm: REALM, aaaListenIp: '127.0.0.11', smfGtpcIp: '127.0.0.4', swmLocalIp: '127.0.0.16' };
const AAA_IN = { aaaListenIp: '127.0.0.11', realm: REALM, epdgFqdn: `epdg.${REALM}`, smfIdentity: `smf.${REALM}`, hssSwxIp: '127.0.0.8' };

describe('VoWiFi legacy output is byte-identical to before the EasyCore work', () => {
  it('build script (default, and explicit legacy stack)', () => {
    expect(buildVowifiScript()).toBe(golden('build-script.sh.golden'));
    expect(buildVowifiScript({ stack: 'legacy' })).toBe(golden('build-script.sh.golden'));
  });
  it('epdg.yaml', () => {
    expect(epdgYamlConf(YAML_IN)).toBe(golden('epdg.yaml.golden'));
    expect(epdgYamlConf({ ...YAML_IN, easycore: false })).toBe(golden('epdg.yaml.golden'));
  });
  it('aaa.config', () => {
    expect(aaaConfigFile(AAA_IN)).toBe(golden('aaa.config.golden'));
    expect(aaaConfigFile({ ...AAA_IN, easycore: false })).toBe(golden('aaa.config.golden'));
  });
  it('smf.conf / hss.conf AAA peer lines', () => {
    expect(upsertSmfAaaPeer(CONF, `aaa.${REALM}`, '127.0.0.11')).toBe(golden('smf.conf.golden'));
    expect(upsertHssAaaPeer(CONF + 'ConnectPeer = "epdg.localdomain" { ConnectTo = "1.2.3.4"; };\n', `aaa.${REALM}`, '127.0.0.11'))
      .toBe(golden('hss.conf.golden'));
  });
  it('systemd units', () => {
    expect(vectorcoreEpdgUnit()).toBe(golden('vowifi-vectorcore-epdg.service.golden'));
    expect(vectorcoreAaaUnit()).toBe(golden('vowifi-vectorcore-aaa.service.golden'));
  });
});
