import { AllConfigs } from '../interfaces/config-repository';
import { ValidationResult, ValidationError } from '../value-objects/validation-result';

function resolveAddr(addr: string | string[] | undefined): string | null {
  if (!addr) return null;
  if (Array.isArray(addr)) return addr[0] || null;
  return addr;
}

function plmnKey(mcc: string, mnc: string): string {
  return `${mcc}-${mnc}`;
}

/**
 * Walks a property chain on a parsed-YAML document whose shape is not known.
 *
 * `rawYaml` is `Record<string, unknown>` (see domain/entities/generic-config.ts)
 * because it is whatever the operator's file actually contains, including keys
 * the NMS does not model. This descends it without asserting any of that away:
 * a missing key, a null, or a scalar where an object was expected all yield
 * `undefined` instead of throwing. Replaces the `raw: any` parameters this file
 * used to carry, which disabled type checking for every read beneath them.
 */
function dig(root: unknown, ...path: string[]): unknown {
  let cur: unknown = root;
  for (const key of path) {
    if (typeof cur !== 'object' || cur === null) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

/** `dig`, then keep the value only if it really is a non-empty array. */
function digArray(root: unknown, ...path: string[]): unknown[] {
  const v = dig(root, ...path);
  return Array.isArray(v) ? v : [];
}

/**
 * One half of a PLMN id, as text, or null when the file holds something that
 * cannot sensibly be one.
 *
 * A number is accepted because js-yaml reads an unquoted `mnc: 070` as the
 * number 70, so that is a NORMAL reading of a valid file, not a malformed one.
 * Anything else — an object, an array, a boolean — is treated as absent rather
 * than coerced, which is the same narrow-don't-coerce rule the Kea config
 * round-trip fix established: `String({})` is `"[object Object]"`, and a
 * garbage key here cannot do anything except make the 4G/5G PLMN-mismatch
 * warning below fire when there is no mismatch.
 */
function plmnPart(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
}

export class CrossServiceValidator {
  validate(configs: AllConfigs): ValidationResult {
    const errors: ValidationError[] = [];

    this.validateNrfConsistency(configs, errors);
    this.validatePfcpConsistency(configs, errors);
    this.validatePlmnConsistency(configs, errors);
    this.validateSliceConsistency(configs, errors);
    this.validateTopologyConnectivity(configs, errors);
    this.validateNasTimers(configs, errors);
    this.validateSeppServing(configs, errors);
    this.validateDataplanePerformance(configs, errors);
    this.validateEasycoreScalars(configs, errors);
    this.validateGtpuPortSharing(configs, errors);
    this.validateSessionPoolOrder(configs, errors);

    return new ValidationResult(errors);
  }

  // SGW-U and UPF both bind GTP-U on UDP 2152 (fixed by 3GPP), so a shared
  // address means whichever starts second fails its bind and aborts -- all of
  // 4G or all of 5G user plane down. The usual way to get here is a fresh
  // single-address host, where the host's one address is the obvious answer to
  // both fields. An ERROR, so Apply refuses an edit that introduces it.
  private validateGtpuPortSharing(configs: AllConfigs, errors: ValidationError[]): void {
    const addrs = (nf: 'sgwu' | 'upf'): string[] => digArray(configs[nf]?.rawYaml, nf, 'gtpu', 'server')
      .flatMap(e => {
        const a = dig(e, 'address');
        return (Array.isArray(a) ? a : [a]).filter((x): x is string => typeof x === 'string' && x.length > 0);
      });
    const sgwu = addrs('sgwu');
    const upf = new Set(addrs('upf'));
    const wildcard = (a: string): boolean => a === '0.0.0.0' || a === '::';
    const shared = sgwu.filter(a => upf.has(a) || (wildcard(a) && upf.size > 0)
      || [...upf].some(u => wildcard(u)));
    if (shared.length === 0) return;
    errors.push({
      field: 'upf.gtpu.server',
      message: `SGW-U and UPF both bind GTP-U (UDP 2152) on ${[...new Set(shared)].join(', ')} — the second to start fails to bind and aborts. Give them different addresses (a second address on the interface, or the loopback default 127.0.0.6/127.0.0.7 for an NF that no radio uses).`,
      service: 'upf',
      severity: 'error',
    });
  }

  // Open5GS serves a session from the FIRST pool whose dnn is empty or equal
  // to the requested one, so a dnn-less pool listed before a dnn-specific one
  // silently captures that DNN too (the IMS APN getting an internet address).
  private validateSessionPoolOrder(configs: AllConfigs, errors: ValidationError[]): void {
    for (const nf of ['smf', 'upf'] as const) {
      const sessions = digArray(configs[nf]?.rawYaml, nf, 'session');
      const family = (s: unknown): 4 | 6 => { const sub = dig(s, 'subnet'); return typeof sub === 'string' && sub.includes(':') ? 6 : 4; };
      for (let i = 0; i < sessions.length; i++) {
        const dnn = dig(sessions[i], 'dnn');
        if (typeof dnn !== 'string' || !dnn) continue;
        const shadow = sessions.slice(0, i).find(p => !dig(p, 'dnn') && family(p) === family(sessions[i]));
        if (!shadow) continue;
        errors.push({
          field: `${nf}.session`,
          message: `${nf.toUpperCase()} session pool ${String(dig(shadow, 'subnet'))} has no dnn and is listed before the "${dnn}" pool ${String(dig(sessions[i], 'subnet'))}, so "${dnn}" sessions are served from ${String(dig(shadow, 'subnet'))} — list dnn-specific pools first`,
          service: nf,
          severity: 'warning',
        });
      }
    }
  }

  // A SEPP relays an inbound N32 request only when its target is in one of its
  // own `serving` PLMNs (EasyCore enforces this; with none listed every
  // inbound request is dropped). Warn only once a roaming peer is configured.
  private validateSeppServing(configs: AllConfigs, errors: ValidationError[]): void {
    const raw = configs.sepp1?.rawYaml;
    const peers = digArray(raw, 'sepp', 'n32', 'client', 'sepp');
    if (peers.length === 0) return;
    const serving = digArray(raw, 'sepp', 'serving')
      .filter(e => plmnPart(dig(e, 'plmn_id', 'mcc')) && plmnPart(dig(e, 'plmn_id', 'mnc')));
    if (serving.length > 0) return;
    errors.push({
      field: 'sepp.serving',
      message: 'SEPP has a roaming peer but no serving PLMN, so every request arriving from the peer will be dropped — add our home PLMN under Serving PLMNs',
      service: 'sepp1',
      severity: 'warning',
    });
  }

  // EasyCore UPF/SGW-U `performance:` (lib/dataplane/io-config.c). Parsed
  // strictly: an empty block, an unknown key or an out-of-range value stops
  // the NF from starting, so each is an error. The stock core ignores the
  // block, so on a legacy host these checks only ever fire on a hand edit.
  private validateDataplanePerformance(configs: AllConfigs, errors: ValidationError[]): void {
    const intIn = (v: unknown, lo: number, hi: number): boolean =>
      typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;
    const MiB16 = 16 * 1024 * 1024;
    for (const nf of ['upf', 'sgwu'] as const) {
      const raw = configs[nf]?.rawYaml;
      const perf = dig(raw, nf, 'performance');
      // null is the editor asking for the block to be removed (the save drops
      // null keys, so it never reaches the file); nothing to check.
      if (perf === undefined || perf === null) continue;
      const fail = (key: string, message: string): void => {
        errors.push({ field: `${nf}.performance${key ? '.' + key : ''}`, message: `${nf.toUpperCase()} performance: ${message}`, service: nf, severity: 'error' });
      };
      if (typeof perf !== 'object' || Array.isArray(perf) || Object.keys(perf).length === 0) {
        fail('', 'must be a mapping with at least one setting (an empty block stops the NF starting) — remove it instead');
        continue;
      }
      const p = perf as Record<string, unknown>;
      const rules: Record<string, (v: unknown) => string | null> = {
        backend: v => (v === 'socket' || v === 'native' ? null : 'must be socket or native'),
        workers: v => (intIn(v, 1, 32) ? null : 'must be a whole number 1-32'),
        cpu_affinity: v => (Array.isArray(v) && v.length > 0 && v.length <= 32 && v.every(c => intIn(c, 0, 1023)) && new Set(v).size === v.length
          ? null : 'must be a list of up to 32 distinct CPU numbers 0-1023'),
        receive_batch: v => (intIn(v, 1, 32) ? null : 'must be a whole number 1-32'),
        transmit_batch: v => (intIn(v, 1, 32) ? null : 'must be a whole number 1-32'),
        receive_buffer: v => (intIn(v, 0, MiB16) ? null : `must be a whole number of bytes 0-${MiB16}`),
        transmit_buffer: v => (intIn(v, 0, MiB16) ? null : `must be a whole number of bytes 0-${MiB16}`),
        transmit_wait_us: v => (intIn(v, 0, 100000) ? null : 'must be a whole number of microseconds 0-100000'),
        ...(nf === 'upf' ? { n6_steering: (v: unknown) => (v === 'fixed' || v === 'kernel' ? null : 'must be fixed or kernel') } : {}),
      };
      for (const [key, value] of Object.entries(p)) {
        const rule = rules[key];
        if (!rule) { fail(key, `unknown setting "${key}"`); continue; }
        const problem = rule(value);
        if (problem) fail(key, `${key} ${problem}`);
      }
      if (Array.isArray(p.cpu_affinity) && typeof p.workers === 'number' && p.workers !== p.cpu_affinity.length) {
        fail('workers', 'workers must equal the number of cpu_affinity entries when both are set');
      }
      if (p.backend === 'native') {
        const gtpu = digArray(raw, nf, 'gtpu', 'server');
        if (gtpu.length > 1) fail('backend', 'the native backend needs exactly one GTP-U server address');
        if (nf === 'upf') {
          const devs = new Set(digArray(raw, 'upf', 'session').map(s => {
            const dev = dig(s, 'dev');
            return typeof dev === 'string' && dev !== '' ? dev : 'ogstun';
          }));
          if (devs.size > 1) fail('backend', `the native backend needs every session on one TUN device; these use ${[...devs].join(', ')}`);
          errors.push({
            field: 'upf.performance.backend',
            message: 'UPF native backend opens its TUN as multiqueue; a TUN created single-queue (as the NMS creates them) makes the UPF fail to start',
            service: 'upf', severity: 'warning',
          });
        }
      }
    }
  }

  // EasyCore settings whose bad values stop the NF starting: SMF `s2b`
  // numbers and MME `combined_attach_without_sgsap`. null means the editor is
  // removing the key (the save drops it), so it is skipped like an absent one.
  private validateEasycoreScalars(configs: AllConfigs, errors: ValidationError[]): void {
    const s2b = dig(configs.smf?.rawYaml, 'smf', 's2b');
    if (s2b !== undefined && s2b !== null) {
      const push = (key: string, message: string): void => {
        errors.push({ field: `smf.s2b${key ? '.' + key : ''}`, message: `SMF s2b: ${message}`, service: 'smf', severity: 'error' });
      };
      if (typeof s2b !== 'object' || Array.isArray(s2b)) {
        push('', 'must be a mapping');
      } else {
        const b = s2b as Record<string, unknown>;
        for (const key of ['replace_cross_peer', 'peer_restart_cleanup']) {
          if (b[key] !== undefined && typeof b[key] !== 'boolean') push(key, `${key} must be true or false`);
        }
        const ranges: Record<string, [number, number]> = { path_failure_hold: [0, 86400], echo_interval: [1, 86400] };
        for (const [key, [lo, hi]] of Object.entries(ranges)) {
          const v = b[key];
          if (v === undefined) continue;
          if (typeof v !== 'number' || !Number.isInteger(v) || v < lo || v > hi) push(key, `${key} must be a whole number of seconds ${lo}-${hi}`);
        }
      }
    }
    const combined = dig(configs.mme?.rawYaml, 'mme', 'combined_attach_without_sgsap');
    if (combined !== undefined && combined !== null && combined !== 'combined' && combined !== 'eps_only') {
      errors.push({
        field: 'mme.combined_attach_without_sgsap',
        message: `MME combined_attach_without_sgsap must be combined or eps_only (got ${JSON.stringify(combined)})`,
        service: 'mme', severity: 'error',
      });
    }
  }

  // MME and AMF NAS timers (`time.<tXXXX>.value`, seconds). The EasyCore core
  // parses these strictly and refuses to start on a value that is not a whole
  // number of seconds or is negative -- an error, not a warning, because Apply
  // would otherwise take the NF down.
  private validateNasTimers(configs: AllConfigs, errors: ValidationError[]): void {
    for (const service of ['mme', 'amf'] as const) {
      const time = dig(configs[service]?.rawYaml, service, 'time');
      if (!time || typeof time !== 'object') continue;
      for (const [name, timer] of Object.entries(time)) {
        if (!timer || typeof timer !== 'object' || !('value' in timer)) continue;
        const value = (timer as { value: unknown }).value;
        // The AMF's T3512 and NAS retransmission timers reject 0 as well.
        const min = service === 'amf' && name !== 't3502' ? 1 : 0;
        if (typeof value === 'number' && Number.isInteger(value) && value >= min && value <= 2147483) continue;
        errors.push({
          field: `${service}.time.${name}.value`,
          message: `${service.toUpperCase()} timer ${name.toUpperCase()} must be a whole number of seconds, ${min} or more (got ${JSON.stringify(value)})`,
          service,
          severity: 'error',
        });
      }
    }
  }

  private validateNrfConsistency(configs: AllConfigs, errors: ValidationError[]): void {
    // Open5GS supports multiple communication modes between NFs:
    //   1. Direct:   sbi.client.nrf[].uri
    //   2. Via SCP:  sbi.client.scp[].uri  (Indirect delegation)
    //   3. Both:     nrf + scp with optional 'delegated' block
    // A service is correctly configured if it has at least one of nrf or scp under sbi.client.

    // rawYaml is the full top-level YAML document, keyed by NF name.
    // e.g. { amf: { sbi: { client: { scp: [{ uri: '...' }] } } } }
    // So we must descend into raw[service] first, not raw directly.
    const checkConnectivity = (service: string, raw: unknown): void => {
      const hasNrf = digArray(raw, service, 'sbi', 'client', 'nrf').length > 0;
      const hasScp = digArray(raw, service, 'sbi', 'client', 'scp').length > 0;

      if (!hasNrf && !hasScp) {
        errors.push({
          field: `${service}.sbi.client`,
          message: `${service.toUpperCase()} has no NRF or SCP client configured under sbi.client`,
          service,
          severity: 'warning',
        });
      }
    };

    checkConnectivity('amf', configs.amf?.rawYaml);
    checkConnectivity('smf', configs.smf?.rawYaml);
    checkConnectivity('ausf', configs.ausf?.rawYaml);

    // Check SCP URI consistency — all services pointing to SCP should use the same URI
    const scpUris = new Map<string, string>(); // service -> uri
    const collectScp = (service: string, raw: unknown): void => {
      const uri = dig(digArray(raw, service, 'sbi', 'client', 'scp')[0], 'uri');
      // `typeof uri === 'string'` rather than the previous bare truthiness
      // check: scpUris is a Map<string, string>, and a hand-edited `uri: 8080`
      // used to be stored as a number, then joined into the "different SCP
      // URIs" message. Same narrow-don't-coerce rule as the Kea config fix.
      if (typeof uri === 'string' && uri) scpUris.set(service, uri);
    };

    collectScp('amf', configs.amf?.rawYaml);
    collectScp('smf', configs.smf?.rawYaml);
    collectScp('ausf', configs.ausf?.rawYaml);
    collectScp('udm', configs.udm?.rawYaml);
    collectScp('udr', configs.udr?.rawYaml);
    collectScp('pcf', configs.pcf?.rawYaml);
    collectScp('nssf', configs.nssf?.rawYaml);
    collectScp('bsf', configs.bsf?.rawYaml);

    const uniqueScpUris = new Set(scpUris.values());
    if (uniqueScpUris.size > 1) {
      errors.push({
        field: 'sbi.client.scp',
        message: `Services are pointing to different SCP URIs: ${[...uniqueScpUris].join(', ')}`,
        service: 'scp',
        severity: 'warning',
      });
    }
  }

  private validatePfcpConsistency(configs: AllConfigs, errors: ValidationError[]): void {
    const upfPfcpAddr = configs.upf.pfcp.addr;
    const smfPfcpAddr = configs.smf.pfcp.addr;

    if (!upfPfcpAddr) {
      errors.push({
        field: 'upf.pfcp.addr',
        message: 'UPF PFCP address not configured',
        service: 'upf',
        severity: 'error',
      });
    }

    if (!smfPfcpAddr) {
      errors.push({
        field: 'smf.pfcp.addr',
        message: 'SMF PFCP address not configured',
        service: 'smf',
        severity: 'error',
      });
    }
  }

  private validatePlmnConsistency(configs: AllConfigs, errors: ValidationError[]): void {
    // `plmn_id` is optional on a real entry, so an entry missing it is REPORTED
    // rather than skipped: a plmn_support or tai entry with no PLMN is exactly
    // the kind of thing this validator exists to catch. These two loops used to
    // read `entry.plmn_id.mcc` unguarded and would throw a TypeError on such a
    // file -- crashing the validation run instead of reporting the problem --
    // because AmfConfig declared `plmn_id` required while the document does
    // not. The mme.gummei loop below has always guarded; these did not.
    const collectPlmns = (
      entries: Array<{ plmn_id?: { mcc?: string; mnc?: string } }>,
      field: string,
    ): Set<string> => {
      const keys = new Set<string>();
      entries.forEach((entry, index) => {
        const mcc = entry.plmn_id?.mcc;
        const mnc = entry.plmn_id?.mnc;
        if (mcc === undefined || mnc === undefined) {
          errors.push({
            field: `${field}[${index}].plmn_id`,
            message: `${field} entry ${index} has no complete plmn_id (mcc/mnc) — Open5GS cannot broadcast it`,
            service: 'amf',
            severity: 'error',
          });
          return;
        }
        keys.add(plmnKey(mcc, mnc));
      });
      return keys;
    };

    const amfPlmns = collectPlmns(configs.amf.plmn_support || [], 'amf.plmn_support');
    const amfTaiPlmns = collectPlmns(configs.amf.tai || [], 'amf.tai');

    for (const pk of amfPlmns) {
      if (!amfTaiPlmns.has(pk)) {
        errors.push({
          field: 'amf.tai',
          message: `PLMN ${pk} in plmn_support but not in TAI list`,
          service: 'amf',
          severity: 'warning',
        });
      }
    }

    // Cross-check the 4G EPC side (mme/hss/pcrf) against AMF's own PLMN set —
    // added for the PLMN Migration Wizard's Phase E verification, but also
    // useful for the general "Validate Config" page: a partial/out-of-order
    // PLMN change (e.g. Phase A/C ran but Phase B didn't, or vice versa) shows
    // up here as a real, actionable warning instead of silently drifting.
    const mmePlmns = new Set<string>();
    for (const entry of digArray(configs.mme?.rawYaml, 'mme', 'gummei')) {
      const mcc = plmnPart(dig(entry, 'plmn_id', 'mcc'));
      const mnc = plmnPart(dig(entry, 'plmn_id', 'mnc'));
      // Incomplete entries are SKIPPED, matching collectPlmns() twenty lines
      // above, which already skips an entry with no complete plmn_id. The old
      // test here was `if (entry?.plmn_id)`, so a gummei entry carrying a
      // plmn_id with a missing mcc or mnc added the literal key
      // "undefined-undefined" to this set — and since the check below is
      // `every(pk => !amfPlmns.has(pk))`, a garbage key can only ever push the
      // result TOWARDS reporting a 4G/5G PLMN mismatch that does not exist.
      // Deliberately silent rather than also pushing an error like the AMF
      // path does: that would be new operator-visible output, which is a
      // separate decision from removing the bad key.
      if (mcc === null || mnc === null) continue;
      // plmnPart stringifies a numeric mcc/mnc exactly as plmnKey's template
      // literal used to, so the key TEXT is unchanged for every well-formed
      // file. Do NOT "fix" this by zero-padding: MNC width is load-bearing in
      // this project, but these keys are only ever compared against AMF keys
      // built the same way, so padding one side would break the comparison it
      // looks like it is improving.
      mmePlmns.add(plmnKey(mcc, mnc));
    }
    if (mmePlmns.size > 0 && [...mmePlmns].every(pk => !amfPlmns.has(pk))) {
      errors.push({
        field: 'mme.gummei',
        message: `MME's PLMN(s) [${[...mmePlmns].join(', ')}] don't match AMF's plmn_support [${[...amfPlmns].join(', ')}] — 4G and 5G sides appear to be on different PLMNs`,
        service: 'mme',
        severity: 'warning',
      });
    }

    // hss.yaml/pcrf.yaml have no structured plmn_id field of their own — their
    // real PLMN identity lives in freeDiameter's Identity/Realm (hss.conf/
    // pcrf.conf), which this rawYaml-only method has no access to. That check
    // is done separately, directly against the .conf files, by whichever
    // caller needs it (see PlmnMigrationUseCase.applyPhaseE).
  }

  private validateSliceConsistency(configs: AllConfigs, errors: ValidationError[]): void {
    const amfSlices = new Set<string>();
    for (const entry of configs.amf.plmn_support || []) {
      for (const s of entry.s_nssai || []) {
        amfSlices.add(`${s.sst}${s.sd ? `-${s.sd}` : ''}`);
      }
    }

    if (configs.smf.info) {
      for (const info of configs.smf.info) {
        for (const s of info.s_nssai || []) {
          const key = `${s.sst}${s.sd ? `-${s.sd}` : ''}`;
          if (!amfSlices.has(key)) {
            errors.push({
              field: 'smf.info.s_nssai',
              message: `SMF slice ${key} not found in AMF plmn_support`,
              service: 'smf',
              severity: 'warning',
            });
          }
        }
      }
    }
  }

  private validateTopologyConnectivity(configs: AllConfigs, errors: ValidationError[]): void {
    const nrfAddr = resolveAddr(configs.nrf.sbi.addr);
    if (!nrfAddr) {
      errors.push({
        field: 'nrf.sbi.addr',
        message: 'NRF has no SBI bind address - all services will be disconnected',
        service: 'nrf',
        severity: 'error',
      });
    }

    // No cast: `ngap.addr` is already `string | string[] | undefined`, which is
    // exactly resolveAddr's parameter type.
    const amfNgapAddr = resolveAddr(configs.amf.ngap?.addr);
    if (!amfNgapAddr) {
      errors.push({
        field: 'amf.ngap.addr',
        message: 'AMF has no NGAP address configured',
        service: 'amf',
        severity: 'error',
      });
    }

    const upfGtpuAddr = configs.upf.gtpu?.addr;
    if (!upfGtpuAddr) {
      errors.push({
        field: 'upf.gtpu.addr',
        message: 'UPF has no GTPU address configured',
        service: 'upf',
        severity: 'error',
      });
    }
  }
}
