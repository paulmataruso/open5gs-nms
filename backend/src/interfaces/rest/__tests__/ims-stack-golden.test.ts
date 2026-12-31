import * as fs from 'fs';
import * as path from 'path';
import {
  pcscfIncludeCfg, icscfIncludeCfg, scscfIncludeCfg, scscfDiameterXml, defaultIfcXml, smscMainCfg,
  imsStaticTemplates, renderImsCscfFiles, __imsGeneratorsForTest as G,
  type ImsCscfRenderInput,
} from '../ims-controller';
import { easycoreSchemaStatements, easycorePcscfLocationRebuildSql } from '../ims-easycore';

/**
 * The template/generator split by host stack (domain/services/easycore-stack.ts).
 *
 * LEGACY: golden/ims-legacy was captured from the controller BEFORE the split
 * (2026-12-31), with the legacy template tree rendered as Configure deploys it.
 * Every legacy output must still match it byte for byte: a host with no
 * stack.json must not see one changed byte. Never regenerate these.
 *
 * EASYCORE: golden/ims-easycore is the EasyCore rendering for the same
 * deployment parameters. Regenerate deliberately with
 *     UPDATE_GOLDEN=1 npx jest ims-stack-golden
 * and read the diff.
 */
const LEGACY = path.join(__dirname, 'golden', 'ims-legacy');
const EASY = path.join(__dirname, 'golden', 'ims-easycore');
const UPDATE = process.env.UPDATE_GOLDEN === '1';
const IMS = 'ims.mnc001.mcc001.3gppnetwork.org';
const EPC = 'epc.mnc001.mcc001.3gppnetwork.org';
const EXTRA = 'ims.mnc070.mcc999.3gppnetwork.org';

function golden(dir: string, name: string): string {
  return fs.readFileSync(path.join(dir, name), 'utf-8');
}

function walk(d: string, rel = ''): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...walk(path.join(d, e.name), r));
    else out.push(r);
  }
  return out;
}

const SUBS = { RTPENGINE_IP: '10.0.1.178', NATPING_INTERVAL: '30' };

describe('legacy stack output is byte-identical to before the split', () => {
  const units = Object.fromEntries(G.pyhssUnitsForStack('legacy'));
  const cases: ReadonlyArray<readonly [string, () => string]> = [
    ['pcscf-dispatcher.list', (): string => G.pcscfDispatcherList('127.0.1.1', 4060)],
    ['kamailio-pcscf.service', (): string => G.pcscfSystemdUnit()],
    ['kamailio-icscf.service', (): string => G.icscfSystemdUnit()],
    ['kamailio-scscf.service', (): string => G.scscfSystemdUnit()],
    ['pyhss-config.yaml', (): string => G.pyhssConfigYamlForStack('legacy', { imsDomain: IMS, mcc: '001', mnc: '01', scscfIp: '127.0.1.2', scscfPort: 6060, hssIp: '127.0.1.3', additionalPlmns: [{ mcc: '999', mnc: '70' }] })],
    ['pyhss-config-noplmn.yaml', (): string => G.pyhssConfigYamlForStack('legacy', { imsDomain: IMS, mcc: '001', mnc: '01', scscfIp: '127.0.1.2', scscfPort: 6060, hssIp: '127.0.1.3' })],
    ['pyhss-hss.service', (): string => units['pyhss-hss.service']],
    ['pyhss-diameter.service', (): string => units['pyhss-diameter.service']],
    ['pyhss-api.service', (): string => units['pyhss-api.service']],
    ['pyhss-metrics.service', (): string => units['pyhss-metrics.service']],
    ['default_sh_user_data.xml', (): string => G.defaultShUserDataXml(IMS)],
    ['default_ifc.xml', (): string => defaultIfcXml(IMS)],
    ['default_ifc-vectorcore.xml', (): string => defaultIfcXml(IMS, { ip: '127.0.1.5', port: 5060 })],
    ['kamailio-smsc.service', (): string => G.smscSystemdUnit()],
    ['kamailio_smsc.cfg', (): string => smscMainCfg(30)],
    ['pcscf-notrace-noh2.cfg', (): string => pcscfIncludeCfg({ pcscfIp: '10.0.1.178', pcscfPort: 5060, imsDomain: IMS, epcDomain: EPC, additionalDomains: [EXTRA], http2N5Available: false, sipTracing: false })],
    ['icscf-notrace.cfg', (): string => icscfIncludeCfg({ icscfIp: '127.0.1.1', icscfPort: 4060, imsDomain: IMS, additionalDomains: [EXTRA], sipTracing: false })],
    ['scscf-blocksms.cfg', (): string => scscfIncludeCfg({ scscfIp: '127.0.1.2', scscfPort: 6060, imsDomain: IMS, mcc: '001', mnc: '01', blockImsSms: true })],
    ['scscf.xml-noocs', (): string => scscfDiameterXml({ scscfIp: '127.0.1.2', imsDomain: IMS })],
  ];
  test.each(cases.map(([n]) => n))('%s', name => {
    expect(cases.find(([n]) => n === name)![1]()).toBe(golden(LEGACY, name));
  });

  it('every legacy template renders exactly as before, and no template was added or lost', () => {
    const dir = G.imsTemplatesDir('legacy');
    const files = walk(dir);
    const expected = fs.readdirSync(LEGACY).filter(f => f.startsWith('tpl__')).sort();
    expect(files.map(f => 'tpl__' + f.replace(/\//g, '__')).sort()).toEqual(expected);
    const tokenOf = new Map(imsStaticTemplates('legacy').map(e => [e.template, e.tokens]));
    for (const f of files) {
      const tokens = tokenOf.get(f) ?? [];
      const subs = Object.fromEntries(tokens.map(t => [t, SUBS[t as keyof typeof SUBS]]));
      expect(G.renderImsTemplate(f, subs, 'legacy')).toBe(golden(LEGACY, 'tpl__' + f.replace(/\//g, '__')));
    }
  });

  it('the legacy static template list is the pre-split one', () => {
    expect(imsStaticTemplates('legacy').map(e => [e.template, e.tokens ?? []])).toEqual([
      ['kamailio_pcscf/kamailio_pcscf.cfg', ['RTPENGINE_IP', 'NATPING_INTERVAL']],
      ['kamailio_pcscf/route/mo.cfg', []],
      ['kamailio_pcscf/route/mt.cfg', []],
      ['kamailio_pcscf/route/register.cfg', []],
      ['kamailio_pcscf/route/rtp.cfg', ['RTPENGINE_IP']],
      ['kamailio_icscf/kamailio_icscf.cfg', []],
      ['kamailio_scscf/kamailio_scscf.cfg', []],
      ['kamailio_scscf/CxDataType_Rel7.xsd', []],
    ]);
  });
});

// The live deployment's parameters, all optional features on.
const INPUT: ImsCscfRenderInput = {
  config: {
    pcscfIp: '10.0.1.178', pcscfPort: 5060, icscfIp: '127.0.1.1', icscfPort: 4060,
    scscfIp: '127.0.1.2', scscfPort: 6060, rtpEngineIp: '10.0.1.178', rtpPortMin: 20000, rtpPortMax: 30000,
    dnsIp: '10.0.1.178', mcc: '001', mnc: '01', additionalPlmns: [{ mcc: '999', mnc: '70' }],
  },
  natpingIntervalSeconds: 30,
  sipTracing: true,
  smsDeliveryMode: 'vectorcore',
  cdrAccounting: true,
  ocsPeer: { originHost: `ocs.${EPC}`, port: 3868 },
  http2N5Available: true,
  pcrf: { fqdn: `pcrf.${EPC}`, port: 3868 },
  scscfDispatcherList: '1 sip:127.0.1.4:5060\n',
};

describe('the shared renderer reproduces Configure on the legacy stack', () => {
  it('legacy render of templates and includes matches the legacy goldens', () => {
    const files = new Map(renderImsCscfFiles('legacy', INPUT).map(f => [f.path, f.content]));
    expect(files.get('/etc/kamailio_pcscf/kamailio_pcscf.cfg')).toBe(golden(LEGACY, 'tpl__kamailio_pcscf__kamailio_pcscf.cfg'));
    expect(files.get('/etc/kamailio_scscf/kamailio_scscf.cfg')).toBe(golden(LEGACY, 'tpl__kamailio_scscf__kamailio_scscf.cfg'));
    expect(files.get('/etc/kamailio_pcscf/dispatcher.list')).toBe(golden(LEGACY, 'pcscf-dispatcher.list'));
    expect(files.has('/etc/kamailio_scscf/pstn.cfg')).toBe(false);
  });
});

describe('easycore stack renders', () => {
  const files = renderImsCscfFiles('easycore', INPUT);
  const name = (p: string): string => p.replace(/^\/etc\//, '').replace(/\//g, '__');

  test.each(files.map(f => f.path))('%s matches its easycore golden', p => {
    const f = files.find(x => x.path === p)!;
    const file = path.join(EASY, name(p));
    if (UPDATE) { fs.writeFileSync(file, f.content); return; }
    expect(f.content).toBe(fs.readFileSync(file, 'utf-8'));
  });

  const extra: ReadonlyArray<readonly [string, () => string]> = [
    ['pyhss-config.yaml', (): string => G.pyhssConfigYamlForStack('easycore', { imsDomain: IMS, mcc: '001', mnc: '01', scscfIp: '127.0.1.2', scscfPort: 6060, hssIp: '127.0.1.3', additionalPlmns: [{ mcc: '999', mnc: '70' }] })],
    ...G.pyhssUnitsForStack('easycore').map(([n, u]) => [n, (): string => u] as const),
    ['schema.sql', (): string => [...easycoreSchemaStatements().map(([db, sql]) => `-- ${db}\n${sql}`), '-- pcscf (on version mismatch)', easycorePcscfLocationRebuildSql()].join('\n') + '\n'],
  ];
  test.each(extra.map(([n]) => n))('%s matches its easycore golden', n => {
    const out = extra.find(([x]) => x === n)![1]();
    const file = path.join(EASY, n);
    if (UPDATE) { fs.writeFileSync(file, out); return; }
    expect(out).toBe(fs.readFileSync(file, 'utf-8'));
  });

  it('no rendered file holds an unsubstituted __TOKEN__ or an EasyIMS template delimiter', () => {
    for (const f of files) {
      expect(f.content).not.toMatch(/__[A-Z][A-Z0-9_]*__/);
      expect(f.content).not.toMatch(/\[\[(?:[-.]|\s|if\b|end\b|range\b|else\b|with\b|secret\b)/);
      expect(f.content).not.toMatch(/\/usr\/lib\/easyims\//);
    }
  });

  it('the pyHSS easycore files differ from legacy only where intended', () => {
    const legacy = G.pyhssConfigYamlForStack('legacy', { imsDomain: IMS, mcc: '001', mnc: '01', scscfIp: '127.0.1.2', scscfPort: 6060, hssIp: '127.0.1.3' });
    const easy = G.pyhssConfigYamlForStack('easycore', { imsDomain: IMS, mcc: '001', mnc: '01', scscfIp: '127.0.1.2', scscfPort: 6060, hssIp: '127.0.1.3' });
    const diff = legacy.split('\n').map((l, i) => [l, easy.split('\n')[i]]).filter(([a, b]) => a !== b);
    expect(diff).toEqual([
      ['  diameter_request_timeout: 3', '  diameter_request_timeout: 60'],
      ['  send_dwr: False', '  send_dwr: True'],
      ['  sqlalchemy_pool_recycle: 15', '  sqlalchemy_pool_recycle: 300'],
    ]);
    for (const [, u] of G.pyhssUnitsForStack('easycore')) {
      expect(u).toMatch(/^ExecStart=\/opt\/pyhss\/\.venv\/bin\/python \/opt\/pyhss\/services\/\w+\.py$/m);
      expect(u).toMatch(/^Environment=PYHSS_CONFIG=\/opt\/pyhss\/config\.yaml$/m);
    }
  });
});

if (UPDATE) fs.mkdirSync(EASY, { recursive: true });
