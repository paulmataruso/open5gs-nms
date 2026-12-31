import type { ValidationError } from '../../value-objects/validation-result';
import { CrossServiceValidator } from '../cross-service-validator';
import { AllConfigs } from '../../interfaces/config-repository';

// EasyCore parses MME/AMF NAS timers strictly: a negative or non-integer
// value stops the NF from starting, so Validate must flag it before Apply.
function configs(mmeTime: unknown, amfTime?: unknown): AllConfigs {
  return {
    nrf: { sbi: { addr: '127.0.0.10', port: 7777 }, rawYaml: {} },
    smf: { sbi: { addr: '127.0.0.4', port: 7777 }, pfcp: { addr: '127.0.0.4' }, rawYaml: {} },
    upf: { pfcp: { addr: '127.0.0.7' }, gtpu: { addr: '127.0.0.7' }, rawYaml: {} },
    ausf: { sbi: { addr: '127.0.0.11', port: 7777 }, rawYaml: {} },
    amf: { sbi: { addr: '127.0.0.5', port: 7777 }, ngap: { addr: '127.0.0.5' }, guami: [], tai: [], plmn_support: [],
      rawYaml: amfTime === undefined ? {} : { amf: { time: amfTime } } },
    mme: { rawYaml: { mme: { time: mmeTime } } },
  } as unknown as AllConfigs;
}
const timerErrors = (c: AllConfigs): ValidationError[] =>
  new CrossServiceValidator().validate(c).errors.filter(e => e.field.includes('.time.'));

describe('NAS timer validation', () => {
  it('accepts whole, non-negative seconds', () => {
    expect(timerErrors(configs({ t3402: { value: 720 }, t3412: { value: 0 } }, { t3512: { value: 540 } }))).toEqual([]);
  });

  it.each([[-1], [1.5], ['720'], [null]])('rejects %p as an error naming the timer', bad => {
    const errs = timerErrors(configs({ t3412: { value: bad } }));
    expect(errs).toHaveLength(1);
    expect(errs[0]).toMatchObject({ field: 'mme.time.t3412.value', service: 'mme', severity: 'error' });
  });

  it('checks the AMF too', () => {
    expect(timerErrors(configs({}, { t3512: { value: -5 } }))[0]?.field).toBe('amf.time.t3512.value');
  });

  it('ignores a time block with no value keys', () => {
    expect(timerErrors(configs({ t3402: {} }))).toEqual([]);
  });
});

describe('SEPP serving PLMN warning', () => {
  const withSepp = (sepp: unknown): AllConfigs =>
    ({ ...configs({}), sepp1: { rawYaml: { sepp: sepp } } } as unknown as AllConfigs);
  const seppWarnings = (c: AllConfigs): ValidationError[] =>
    new CrossServiceValidator().validate(c).warnings.filter(e => e.field === 'sepp.serving');
  const peer = { n32: { client: { sepp: [{ receiver: 'sepp2.localdomain', uri: 'http://x:7777' }] } } };

  it('warns when a peer is configured and no serving PLMN is', () => {
    expect(seppWarnings(withSepp(peer))).toHaveLength(1);
    expect(seppWarnings(withSepp({ ...peer, serving: [{ plmn_id: { mcc: '001' } }] }))).toHaveLength(1);
  });
  it('is quiet once a complete serving PLMN exists, or with no peer at all', () => {
    expect(seppWarnings(withSepp({ ...peer, serving: [{ plmn_id: { mcc: '001', mnc: '01' } }] }))).toEqual([]);
    expect(seppWarnings(withSepp({}))).toEqual([]);
  });
});

describe('EasyCore dataplane performance validation', () => {
  const withPerf = (nf: 'upf' | 'sgwu', perf: unknown, extra: Record<string, unknown> = {}): AllConfigs => {
    const c = configs({}) as unknown as Record<string, { rawYaml?: unknown }>;
    c[nf] = { ...(c[nf] ?? {}), rawYaml: { [nf]: { performance: perf, ...extra } } };
    return c as unknown as AllConfigs;
  };
  const perfErrors = (c: AllConfigs): ValidationError[] => new CrossServiceValidator().validate(c).errors.filter(e => e.field.includes('.performance'));

  it('passes the settings the form writes', () => {
    expect(perfErrors(withPerf('upf', { receive_batch: 16, transmit_batch: 16, receive_buffer: 4194304, transmit_buffer: 0 }))).toEqual([]);
    expect(perfErrors(withPerf('sgwu', { receive_buffer: 4194304 }))).toEqual([]);
  });

  it.each([
    [{}, 'upf.performance'],
    [{ recieve_batch: 8 }, 'upf.performance.recieve_batch'],
    [{ receive_batch: 0 }, 'upf.performance.receive_batch'],
    [{ receive_buffer: 16 * 1024 * 1024 + 1 }, 'upf.performance.receive_buffer'],
    [{ backend: 'xdp' }, 'upf.performance.backend'],
    [{ workers: 2, cpu_affinity: [1, 2, 3] }, 'upf.performance.workers'],
    [{ cpu_affinity: [1, 1] }, 'upf.performance.cpu_affinity'],
  ])('rejects %p', (perf, field) => {
    expect(perfErrors(withPerf('upf', perf)).map(e => e.field)).toContain(field);
  });

  it('treats null as the editor removing the block (the save drops it)', () => {
    expect(perfErrors(withPerf('upf', null))).toEqual([]);
  });

  it('n6_steering is UPF-only', () => {
    expect(perfErrors(withPerf('upf', { n6_steering: 'kernel' }))).toEqual([]);
    expect(perfErrors(withPerf('sgwu', { n6_steering: 'kernel' })).map(e => e.field)).toEqual(['sgwu.performance.n6_steering']);
  });

  it('refuses native on a UPF with sessions on two TUNs', () => {
    const c = withPerf('upf', { backend: 'native' }, { session: [{ subnet: '10.45.0.0/16' }, { subnet: '10.46.0.0/24', dev: 'ogstun2' }] });
    expect(perfErrors(c).map(e => e.message).join()).toMatch(/one TUN device; these use ogstun, ogstun2/);
  });
});

describe('EasyCore scalar settings', () => {
  const errs = (c: AllConfigs, prefix: string): string[] =>
    new CrossServiceValidator().validate(c).errors.filter(e => e.field.startsWith(prefix)).map(e => e.field);
  const withSmf = (smf: Record<string, unknown>): AllConfigs => {
    const c = configs({}) as unknown as Record<string, Record<string, unknown>>;
    c.smf = { ...c.smf, rawYaml: { smf } };
    return c as unknown as AllConfigs;
  };
  const withMme = (mme: Record<string, unknown>): AllConfigs => {
    const c = configs({}) as unknown as Record<string, Record<string, unknown>>;
    c.mme = { rawYaml: { mme } };
    return c as unknown as AllConfigs;
  };

  it('accepts the s2b block the form writes, and a removal', () => {
    expect(errs(withSmf({ s2b: { replace_cross_peer: true, path_failure_hold: 300, echo_interval: 60 } }), 'smf.s2b')).toEqual([]);
    expect(errs(withSmf({ s2b: null }), 'smf.s2b')).toEqual([]);
  });

  it('rejects s2b values that stop the SMF', () => {
    expect(errs(withSmf({ s2b: { echo_interval: 0, path_failure_hold: 90000, replace_cross_peer: 'yes' } }), 'smf.s2b'))
      .toEqual(['smf.s2b.replace_cross_peer', 'smf.s2b.path_failure_hold', 'smf.s2b.echo_interval']);
  });

  it('allows only combined or eps_only for combined_attach_without_sgsap', () => {
    expect(errs(withMme({ combined_attach_without_sgsap: 'eps_only' }), 'mme.combined')).toEqual([]);
    expect(errs(withMme({ combined_attach_without_sgsap: 'eps-only' }), 'mme.combined')).toEqual(['mme.combined_attach_without_sgsap']);
  });

  it('rejects 0 for the AMF retransmission timers but not for T3502 or MME timers', () => {
    expect(timerErrors(configs({ t3412: { value: 0 } }, { t3502: { value: 0 }, t3550: { value: 0 } })).map(e => e.field))
      .toEqual(['amf.time.t3550.value']);
  });
});
