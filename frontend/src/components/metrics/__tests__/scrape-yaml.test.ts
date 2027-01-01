import { describe, it, expect } from 'vitest';
import { parseScrapeYaml, buildScrapeYaml, getMetrics, setMetrics, metricsRowsFor, nfsWithoutMetrics } from '../scrape-config';
import type { AllConfigs } from '../../../types';

const cfg = (o: Record<string, unknown>): AllConfigs => o as unknown as AllConfigs;

describe('buildScrapeYaml', () => {
  it('emits one job per metrics NF with generation labels (5g for AMF/SMF/UPF/PCF, 4g otherwise)', () => {
    const y = buildScrapeYaml({ amf: { address: '127.0.0.5', port: '9090' }, mme: { address: '127.0.0.2', port: '9091' } });
    expect(y.startsWith('scrape_configs:')).toBe(true);
    expect(y).toContain("- targets: ['127.0.0.5:9090']");
    expect(y).toContain("- targets: ['127.0.0.2:9091']");
    for (const nf of ['amf', 'smf', 'upf', 'pcf', 'mme', 'hss', 'pcrf']) expect(y).toContain(`job_name: open5gs-${nf}`);
    expect(y).toMatch(/nf: amf\n\s+generation: 5g/);
    expect(y).toMatch(/nf: mme\n\s+generation: 4g/);
    expect(y).toMatch(/nf: pcrf\n\s+generation: 4g/);
  });

  it('defaults a missing port to 9090 and a missing address to empty (":9090")', () => {
    const y = buildScrapeYaml({});
    expect(y).toContain("- targets: [':9090']");
  });
});

describe('parseScrapeYaml', () => {
  it('returns an empty object (not null) for empty input', () => {
    expect(parseScrapeYaml('')).toEqual({});
  });

  it('never throws on garbage; yields an empty partial', () => {
    expect(parseScrapeYaml('}{ not: [yaml')).toEqual({});
  });

  it('round-trips address and port for every NF', () => {
    const edits = {
      amf: { address: '127.0.0.5', port: '9090' },
      smf: { address: '127.0.0.4', port: '9090' },
      upf: { address: '127.0.0.7', port: '9091' },
      pcf: { address: '127.0.0.13', port: '9090' },
      mme: { address: '127.0.0.2', port: '9090' },
      hss: { address: '127.0.0.8', port: '9092' },
      pcrf: { address: '127.0.0.9', port: '9090' },
    };
    expect(parseScrapeYaml(buildScrapeYaml(edits))).toEqual(edits);
  });

  it('DROPS an NF whose address is empty: ":9090" does not match the IPv4 regex', () => {
    // buildScrapeYaml emits ':9090' for blank addresses; parse silently omits them.
    expect(parseScrapeYaml(buildScrapeYaml({}))).toEqual({});
  });

  it('DROPS hostname targets (only dotted IPv4 is recognised) - a hand-written FQDN is lost', () => {
    const y = "- job_name: open5gs-amf\n  static_configs:\n    - targets: ['amf.5gc.mnc001.mcc001.3gppnetwork.org:9090']";
    expect(parseScrapeYaml(y)).toEqual({});
  });

  it('a foreign job after an NF job whose own target did not parse does NOT inherit that NF', () => {
    // Any job_name line ends the previous job's scope. An empty address emits ':9090',
    // which does not parse, so the NF is left with no target; node-exporter's must not be stored for it.
    const y = ['  - job_name: open5gs-amf', "      - targets: [':9090']", '  - job_name: node-exporter', "      - targets: ['10.0.2.5:9100']"].join('\n');
    expect(parseScrapeYaml(y)).toEqual({});
  });

  it('an unknown open5gs-<x> job resets attribution, so its target is ignored', () => {
    const y = ['  - job_name: open5gs-amf', '  - job_name: open5gs-eir', "      - targets: ['10.0.2.5:9100']"].join('\n');
    expect(parseScrapeYaml(y)).toEqual({});
  });

  it('DROPS extra operator fields (scrape_interval, extra labels, extra targets): a second pass is not identical', () => {
    const hand = [
      'scrape_configs:',
      '  - job_name: open5gs-upf',
      '    scrape_interval: 5s',
      '    static_configs:',
      "      - targets: ['127.0.0.7:9090', '127.0.0.17:9090']",
      '        labels:',
      '          site: edge1',
    ].join('\n');
    const parsed = parseScrapeYaml(hand)!;
    expect(parsed.upf).toEqual({ address: '127.0.0.7', port: '9090' }); // first target only
    const rebuilt = buildScrapeYaml(parsed);
    expect(rebuilt).not.toContain('scrape_interval');
    expect(rebuilt).not.toContain('site: edge1');
    expect(rebuilt).not.toContain('127.0.0.17');
  });

  it('is case-insensitive on the job suffix', () => {
    expect(parseScrapeYaml("- job_name: open5gs-AMF\n  - targets: ['127.0.0.5:9090']")).toEqual({ amf: { address: '127.0.0.5', port: '9090' } });
  });
});

describe('getMetrics / setMetrics', () => {
  it('reads the first metrics server of the NF section', () => {
    const c = cfg({ amf: { amf: { metrics: { server: [{ address: '127.0.0.5', port: 9095 }] } } } });
    expect(getMetrics(c, 'amf')).toEqual({ address: '127.0.0.5', port: 9095 });
  });

  it('falls back to empty address / 9090 when absent', () => {
    expect(getMetrics(cfg({}), 'amf')).toEqual({ address: '', port: 9090 });
    expect(getMetrics(cfg({ amf: { amf: {} } }), 'amf')).toEqual({ address: '', port: 9090 });
  });

  it('setMetrics preserves sibling keys and other NFs, and does not mutate the input', () => {
    const c = cfg({
      amf: { logger: { file: { path: '/var/log/open5gs/amf.log' } }, amf: { sbi: { server: [{ address: '127.0.0.5', port: 7777 }] }, plmn_support: [{ plmn_id: { mcc: '001', mnc: '01' } }] } },
      smf: { smf: { sbi: {} } },
    });
    const snapshot = JSON.parse(JSON.stringify(c));
    const out = setMetrics(c, 'amf', '127.0.0.5', 9090);
    // toMatchObject rather than deep property access: every level of a real
    // AllConfigs is optional, so `out.amf.amf.sbi` cannot be dereferenced under
    // strict null checks, and casting it away would defeat the point of typing
    // the fixture at all. Arrays still have to match in LENGTH here, which is
    // what keeps the sbi/plmn_support assertions strict.
    expect(out.amf).toMatchObject({
      logger: { file: { path: '/var/log/open5gs/amf.log' } },
      amf: {
        sbi:          { server: [{ address: '127.0.0.5', port: 7777 }] },
        plmn_support: [{ plmn_id: { mcc: '001', mnc: '01' } }],
        metrics:      { server: [{ address: '127.0.0.5', port: 9090 }] },
      },
    });
    expect(out.smf).toEqual(c.smf);
    expect(c).toEqual(snapshot);
  });

  it('setMetrics REPLACES the whole server list (a second hand-added metrics server is dropped)', () => {
    const c = cfg({ upf: { upf: { metrics: { server: [{ address: '127.0.0.7', port: 9090 }, { address: '10.0.2.5', port: 9091 }] } } } });
    const out = setMetrics(c, 'upf', '127.0.0.7', 9090);
    // The array length IS the assertion: toMatchObject requires arrays to match
    // in length, so a surviving second server would fail this.
    expect(out.upf).toMatchObject({ upf: { metrics: { server: [{ address: '127.0.0.7', port: 9090 }] } } });
  });

  it('setMetrics creates the section when the NF config is missing', () => {
    const out = setMetrics(cfg({}), 'hss', '127.0.0.8', 9090);
    expect(out.hss).toMatchObject({ hss: { metrics: { server: [{ address: '127.0.0.8', port: 9090 }] } } });
  });
});

describe('EasyCore-only metrics NFs', () => {
  it('are listed only for an EasyCore host', () => {
    const legacy = metricsRowsFor(false).map(r => r.key);
    const easy = metricsRowsFor(true).map(r => r.key);
    expect(legacy).toEqual(['amf', 'smf', 'upf', 'pcf', 'mme', 'hss', 'pcrf']);
    expect(easy).toEqual(expect.arrayContaining(['nrf', 'scp', 'ausf', 'udm', 'udr', 'nssf', 'bsf', 'sgwc', 'sgwu']));
  });

  it('names SGW jobs by config key and labels them by group, and round-trips', () => {
    const rows = metricsRowsFor(true);
    const edits = { sgwc: { address: '127.0.0.3', port: '9090' }, nrf: { address: '127.0.0.10', port: '9090' } };
    const y = buildScrapeYaml(edits, rows);
    expect(y).toContain('job_name: open5gs-sgwc');
    expect(y).toMatch(/nf: sgwc\n\s+generation: 4g/);
    expect(y).toMatch(/nf: nrf\n\s+generation: 5g/);
    expect(parseScrapeYaml(y)).toEqual(edits);
  });

  it('leaves the legacy scrape text without the new jobs', () => {
    expect(buildScrapeYaml({}, metricsRowsFor(false))).not.toContain('open5gs-nrf');
  });

  it('the help note names no NF as metrics-less on EasyCore, where every row can serve them', () => {
    expect(nfsWithoutMetrics(true)).toEqual([]);
    expect(nfsWithoutMetrics(false)).toEqual(['NRF', 'SCP', 'AUSF', 'UDM', 'UDR', 'NSSF', 'BSF', 'SGW-C', 'SGW-U']);
    // A row listed for a stack must never also be named as metrics-less on it.
    for (const easy of [true, false]) {
      const listed = metricsRowsFor(easy).map(r => r.label);
      expect(nfsWithoutMetrics(easy).filter(l => listed.includes(l))).toEqual([]);
    }
  });
});
