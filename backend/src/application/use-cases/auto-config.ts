import pino from 'pino';
import { ensureUpfTunDevices } from './ue-tun-persistence';
import { syncServiceAddressOspf } from './frr/service-ospf-apply';
import {
  applyGtpuSocketBuffers, applyUeMssClamp, applyUeDataPlaneTuning, applyNfMemoryPolicy,
  DEFAULT_UE_MTU,
  planUeNatRules, ueNatRuleArgs, UeNatPool,
} from './host-tuning';
import {
  parseHostAddresses, findUnbindableAddresses, unbindableAddressMessage, gtpuPortConflictMessage,
} from './auto-config-preflight';
import { IHostExecutor } from '../../domain/interfaces/host-executor';
import { IConfigRepository, AllConfigs } from '../../domain/interfaces/config-repository';
import { IAuditLogger } from '../../domain/interfaces/audit-logger';
import type {
  AmfYamlDocument, MmeYamlDocument, SmfYamlDocument, UpfYamlDocument,
  SgwcYamlDocument, SgwuYamlDocument, NrfYamlDocument,
  YamlServerEntry, YamlPlmnId, YamlSnssai, YamlSession, YamlPeerEntry,
} from '../../domain/entities/open5gs-yaml';

export interface PlmnConfig {
  mcc: string;
  mnc: string;
  mme_gid?: number;
  mme_code?: number;
  tac?: number;
}

// A single UPF/SMF session pool entry
export interface SessionPool {
  subnet: string;
  gateway?: string;
  dnn?: string;   // optional — ties pool to specific DNN/APN
  dev?: string;   // optional — specific TUN interface name (e.g. ogstun2)
}

// Force-addresses every session pool's own tun device via a systemd
// ExecStartPost drop-in on open5gs-upfd — mitigation for a real,
// 2026-09-23, root-cause-NOT-identified bug: on one real fresh-VM
// deployment, upfd created its primary pool's tun device (ogstun) but
// never assigned it an address or brought it up, while a second,
// otherwise-identically-configured pool on a different dev (ogstun2)
// always came up correctly — same process, same startup. Ruled out on
// that VM: Open5GS build version (pinned identical to a host that
// doesn't show the bug — still reproduced), session-entry shape (single
// vs dual entries on the same dev), kernel/capability (a manually created
// tun device with the same address configures fine), AppArmor (zero
// relevant denials). Safe/idempotent even when not needed — re-asserting
// an address/up-state that's already correct is a silent no-op — so
// applied unconditionally rather than trying to detect the specific
// condition, matching this project's existing "mitigation, not a
// guaranteed fix" posture for FRR's own pattern-7 crash guard. Called from
// both AutoConfigUseCase's own NAT step (using the wizard's own input) and
// backup-restart-usecase.ts (reading the just-restored upf.yaml directly)
// — a plain restore never goes through AutoConfigUseCase.execute() at all,
// so without the second call site this mitigation would only ever apply
// after an operator explicitly re-ran Apply Config.
export async function writeUpfSessionPoolAddressFix(
  hostExecutor: IHostExecutor,
  pools: SessionPool[],
  logger: pino.Logger,
): Promise<void> {
  const addrDevs = pools
    .filter(p => p.dev && p.gateway && /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(p.gateway) && /\/(\d{1,2})$/.test(p.subnet))
    .reduce((map, p) => {
      if (!map.has(p.dev!)) map.set(p.dev!, `${p.gateway}/${p.subnet.match(/\/(\d{1,2})$/)![1]}`);
      return map;
    }, new Map<string, string>());
  if (addrDevs.size === 0) return;
  const waitAndAddress = [...addrDevs.entries()].map(([dev, cidr]) =>
    `for i in $(seq 1 20); do ip link show ${dev} >/dev/null 2>&1 && break; sleep 0.5; done; ` +
    `ip addr add ${cidr} dev ${dev} 2>/dev/null; ip link set ${dev} up 2>/dev/null; true`
  ).join('; ');
  const dropinDir = '/proc/1/root/etc/systemd/system/open5gs-upfd.service.d';
  await hostExecutor.executeCommand('mkdir', ['-p', '/etc/systemd/system/open5gs-upfd.service.d']);
  await hostExecutor.writeFile(
    `${dropinDir}/session-pool-address-fix.conf`,
    `[Service]\nExecStartPost=/bin/bash -c "${waitAndAddress}"\n`,
  );
  await hostExecutor.executeCommand('systemctl', ['daemon-reload']);
  logger.info({ devices: [...addrDevs.keys()] }, 'Wrote UPF session-pool address-fix drop-in');
}

export interface AutoConfigInput {
  // Per-card apply toggles — each defaults to true (applied) when omitted, so
  // existing callers that don't set these keep today's "apply everything"
  // behavior. NAT already had its own toggle (configureNAT); these extend the
  // same idea to the other cards on the page.
  applyPlmn?: boolean;          // 📡 Network Identity
  applyInterfaces?: boolean;    // 🌐 Network Interfaces
  applyPfcp?: boolean;          // 🔗 UPF PFCP Addressing
  applySessionPools?: boolean;  // 📶 UE IP Address Pool

  plmn4g: PlmnConfig[];
  plmn5g: PlmnConfig[];
  // 4G S1AP — either IP or interface name, not both
  s1mmeIP?: string;
  s1mmeDev?: string;   // dev: eth0 — binds S1AP to interface instead of IP
  // 4G User Plane
  sgwuGtpIP: string;
  // 5G NGAP — either IP or interface name, not both
  amfNgapIP?: string;
  amfNgapDev?: string; // dev: eth0 — binds NGAP to interface instead of IP
  // 5G User Plane
  upfGtpIP: string;
  smfPfcpIP?: string;
  localUpfPfcpIP?: string;
  // When true, SMF and UPF use default loopback addresses (127.0.0.x).
  // Hides the PFCP IP fields — no manual addressing required.
  // Automatically set to false if any non-loopback UPF address is detected.
  localUpfOnly?: boolean;
  // SGW-C / SGW-U PFCP addressing (4G)
  // When true, SGW-C and SGW-U use default loopback addresses (127.0.0.3 / 127.0.0.6).
  localSgwuOnly?: boolean;
  // SGW-C PFCP server address — must be routable from remote SGW-U site
  sgwcPfcpIP?: string;
  // Remote SGW-U entries — each has a PFCP address and optional TAC list for selection
  remoteSgwus?: Array<{
    pfcpIP: string;     // remote SGW-U PFCP address
    gtpuIP: string;     // remote SGW-U GTP-U address (eNodeBs point S1-U here)
    tac?: number[];     // optional TAC list for SGW-U selection by eNodeB TAC
    label?: string;     // optional site label
  }>;
  // Session pools — supports multiple entries with dnn and dev
  sessionPools: SessionPool[];
  // Legacy flat fields kept for backwards compatibility with existing frontend
  sessionPoolIPv4Subnet?: string;
  sessionPoolIPv4Gateway?: string;
  sessionPoolIPv6Subnet?: string;
  sessionPoolIPv6Gateway?: string;
  configureNAT: boolean;
  natInterface?: string;
}

export interface AutoConfigResult {
  success: boolean;
  message: string;
  backupCreated?: string;
  updatedFiles: string[];
  errors?: string[];
}

export interface AutoConfigPreviewResult {
  success: boolean;
  message?: string;
  diffs: Record<string, string>; // service name -> diff string
}

// Ports AutoConfigPage.tsx's own "derive the current form state from loaded
// configs" logic (its loadCurrentConfigs() effect) server-side, for the IP
// Plan apply orchestrator — it needs a full, valid AutoConfigInput baseline
// so it can flip just applyInterfaces/applyPfcp for whichever fields
// actually changed while passing every other required field through
// unchanged. Reads configRepo.loadAll()'s .rawYaml directly (the frontend's
// own configApi.getAll() already unwraps that hop via ConfigMapper.toAllDto,
// this does not) — same field paths, same loopback-prefix heuristics for
// localUpfOnly/localSgwuOnly, kept in sync by comment cross-reference since
// there's no shared-types package between the two.
/**
 * Message text for a caught value. `catch` binds `unknown`, so interpolating it
 * directly renders "[object Object]" for a rejection that is not an Error --
 * exactly when the detail matters.
 */
function errText(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === 'string') return e;
  try { return JSON.stringify(e) ?? String(e); } catch { return String(e); }
}

export function deriveCurrentAutoConfigInput(configs: AllConfigs): AutoConfigInput {
  // No casts needed: AllConfigs types each `rawYaml` as its own document (#82).
  const mmeRaw = configs.mme?.rawYaml?.mme;
  const amfRaw = configs.amf?.rawYaml?.amf;
  const sgwuRaw = configs.sgwu?.rawYaml?.sgwu;
  const upfRaw = configs.upf?.rawYaml?.upf;
  const smfRaw = configs.smf?.rawYaml?.smf;
  const sgwcRaw = configs.sgwc?.rawYaml?.sgwc;

  // Open5GS allows `address:` and `tac:` to be either a scalar or a list, and
  // this snapshot feeds single-valued fields (PlmnConfig.tac is `number`,
  // s1mmeIP is `string`). The MME branch below already did this by hand for
  // tac; typing the document showed the AMF branch and every address read did
  // NOT, so a deployment with `tac: [1, 2]` or a multi-address server put an
  // ARRAY into a field declared as a scalar. Normalising in one place makes
  // the two branches agree, which is plainly what was intended.
  const firstOf = <T,>(value: T | T[] | undefined): T | undefined =>
    Array.isArray(value) ? value[0] : value;

  /** An entry's address as a plain string, or '' when absent or list-valued. */
  const addrOf = (entry: YamlServerEntry | undefined): string =>
    typeof entry?.address === 'string' ? entry.address : '';

  const mmeGummeis = mmeRaw?.gummei ?? [];
  const plmn4g: PlmnConfig[] = mmeGummeis.map((gummei) => {
    const plmnId = firstOf(gummei.plmn_id);
    const tai = mmeRaw?.tai?.find((t) => {
      const taiPlmn = firstOf(t.plmn_id);
      return taiPlmn?.mcc === plmnId?.mcc && taiPlmn?.mnc === plmnId?.mnc;
    });
    const tac = firstOf(tai?.tac);
    return { mcc: plmnId?.mcc || '999', mnc: plmnId?.mnc || '70', mme_gid: gummei.mme_gid || 2, mme_code: gummei.mme_code || 1, tac: tac || 1 };
  });

  const amfGuamis = amfRaw?.guami ?? [];
  const plmn5g: PlmnConfig[] = amfGuamis.map((guami) => {
    const plmnId = guami.plmn_id;
    const tai = amfRaw?.tai?.find((t) => t.plmn_id?.mcc === plmnId?.mcc && t.plmn_id?.mnc === plmnId?.mnc);
    return { mcc: plmnId?.mcc || '999', mnc: plmnId?.mnc || '70', tac: firstOf(tai?.tac) || 1 };
  });

  const smfUpfs = smfRaw?.pfcp?.client?.upf ?? [];
  const hasRemoteUpf = smfUpfs.some((u) => addrOf(u) !== '' && !addrOf(u).startsWith('127.'));
  const sgwcSgwus = sgwcRaw?.pfcp?.client?.sgwu ?? [];
  const hasRemoteSgwu = sgwcSgwus.some((u) => addrOf(u) !== '' && !addrOf(u).startsWith('127.'));
  const sgwcServers = sgwcRaw?.pfcp?.server ?? [];
  const smfServers = smfRaw?.pfcp?.server ?? [];
  const upfSessions = upfRaw?.session ?? [];

  return {
    applyPlmn: true, applyInterfaces: true, applyPfcp: true, applySessionPools: true,
    plmn4g: plmn4g.length > 0 ? plmn4g : [{ mcc: '999', mnc: '70', mme_gid: 2, mme_code: 1, tac: 1 }],
    plmn5g: plmn5g.length > 0 ? plmn5g : [{ mcc: '999', mnc: '70', tac: 1 }],
    s1mmeIP: firstOf(mmeRaw?.s1ap?.server?.[0]?.address) || '',
    s1mmeDev: mmeRaw?.s1ap?.server?.[0]?.dev || '',
    sgwuGtpIP: firstOf(sgwuRaw?.gtpu?.server?.[0]?.address) || '',
    amfNgapIP: firstOf(amfRaw?.ngap?.server?.[0]?.address) || '',
    amfNgapDev: amfRaw?.ngap?.server?.[0]?.dev || '',
    upfGtpIP: firstOf(upfRaw?.gtpu?.server?.[0]?.address) || '',
    smfPfcpIP: addrOf(smfServers.find((s) => !addrOf(s).startsWith('127.'))) || addrOf(smfServers[0]),
    localUpfPfcpIP: firstOf(upfRaw?.pfcp?.server?.[0]?.address) || '',
    localUpfOnly: !hasRemoteUpf,
    localSgwuOnly: !hasRemoteSgwu,
    sgwcPfcpIP: addrOf(sgwcServers.find((s) => !addrOf(s).startsWith('127.'))),
    remoteSgwus: sgwcSgwus
      .filter((u) => addrOf(u) !== '' && !addrOf(u).startsWith('127.'))
      .map((u) => ({ pfcpIP: addrOf(u), gtpuIP: '', tac: u.tac === undefined ? [] : (Array.isArray(u.tac) ? u.tac : [u.tac]), label: '' })),
    sessionPools: upfSessions.length > 0
      ? upfSessions.map((s) => ({ subnet: s.subnet || '', gateway: s.gateway || '', dnn: s.dnn || '', dev: s.dev || '' }))
      : [
          { subnet: '10.45.0.0/16', gateway: '10.45.0.1', dnn: '', dev: '' },
          { subnet: '2001:db8:cafe::/48', gateway: '2001:db8:cafe::1', dnn: '', dev: '' },
        ],
    configureNAT: false,
    natInterface: 'ogstun',
  };
}

// ── Helper: build a deduplicated PFCP server list ──────────────────────────
// Merges existing servers with a new address, ensuring no duplicate IPs.
// When newAddress is a loopback and replaceAll is true, wipes the list first.
function mergePfcpServers(
  existing: YamlServerEntry[],
  newAddress: string,
  replaceAll = false,
): YamlServerEntry[] {
  if (!newAddress) return existing;
  if (replaceAll) return [{ address: newAddress }];
  const deduped = existing.filter(
    (s, i, arr) => arr.findIndex(x => x.address === s.address) === i  // remove self-duplicates
  );
  const alreadyPresent = deduped.some(s => s.address === newAddress);
  return alreadyPresent ? deduped : [...deduped, { address: newAddress }];
}

export class AutoConfigUseCase {
  constructor(
    private readonly hostExecutor: IHostExecutor,
    private readonly configRepo: IConfigRepository,
    private readonly auditLogger: IAuditLogger,
    private readonly logger: pino.Logger,
    private readonly backupPath: string,
  ) {}

  // Real clobber bug, found in the 2026-10-10 readiness audit: both the dry-run
  // and apply paths below used to rewrite amf.plmn_support with a hardcoded
  // `s_nssai: [{ sst: 1 }]`, which DESTROYS every operator-configured Slice
  // Differentiator. On this deployment that meant silently deleting
  // `{sst:1, sd:19cde1}` -- the slice the 5G radios actually use, and the one
  // nssf.yaml and smf.yaml both declare -- so a single Auto-Config run would
  // have broken 5G service, and a fresh install would never have created it at
  // all. The PLMN id genuinely does need rewriting here; the slice list does
  // not, and is not something this wizard ever collects from the user.
  //
  // So: carry each PLMN's existing s_nssai across unchanged, matching on
  // mcc/mnc, and fall back to the plain `[{ sst: 1 }]` default only for a PLMN
  // with no existing entry (a genuinely new one). Open5GS yields mcc/mnc as
  // numbers on some parse paths and zero-padded strings on others, so compare
  // numerically rather than by string equality.
  /**
   * Is this the same PLMN component?
   *
   * Two rules, because two different ambiguities collide here.
   *
   * When BOTH sides are strings they are compared EXACTLY, so width counts:
   * `70` and `070` are different networks (3GPP TS 23.003), and the previous
   * unconditional `Number(a) === Number(b)` treated them as equal -- an
   * operator on MNC 070 whose input said 70 would have had the 070 entry's
   * slices and amf_id preserved and then rewritten under 70, moving one
   * network's configuration onto another.
   *
   * When EITHER side is not a string, the numeric comparison is kept. That is
   * load-bearing and pinned by auto-config-plmn-support.test.ts: a document
   * that yields `mcc` as the NUMBER 1 has already lost its zeros, so `1` and
   * `'001'` cannot be distinguished and must match or the operator's slices
   * are silently dropped. Matching leniently there is the safe direction --
   * the strict rule above is what prevents the two string forms being
   * conflated. Both cases covered 2026-11-26.
   */
  private static samePlmnPart(a: unknown, b: unknown): boolean {
    if (a === undefined || a === null || b === undefined || b === null) return false;
    if (typeof a === 'string' && typeof b === 'string') return a.trim() === b.trim();
    return Number(a) === Number(b);
  }

  /** The prior entry for a PLMN, so its operator-set fields can be preserved. */
  private static priorFor<T extends { plmn_id?: { mcc?: unknown; mnc?: unknown } }>(
    existing: unknown,
    plmn: { mcc: string; mnc: string },
  ): T | undefined {
    const prior: T[] = Array.isArray(existing) ? (existing as T[]) : [];
    return prior.find((e) =>
      AutoConfigUseCase.samePlmnPart(e?.plmn_id?.mcc, plmn.mcc)
      && AutoConfigUseCase.samePlmnPart(e?.plmn_id?.mnc, plmn.mnc));
  }

  /**
   * The session pools to write, from the explicit list or the legacy single
   * IPv4/IPv6 pair.
   *
   * REFUSES an empty result rather than writing `session: []`. Real hazard:
   * with `applySessionPools` requested, no explicit pools, and both legacy
   * subnets blank, the filter below produced an empty array and Apply deleted
   * EVERY UE address pool from upf.yaml and smf.yaml -- with no pool the UPF
   * cannot allocate a UE address at all, so that is a total data-plane outage
   * written by a successful-looking apply. Asking to apply pools while
   * supplying none is a mistake, not an instruction to delete them, and this
   * file already fails hard rather than guessing elsewhere (see the
   * bind-address pre-flight).
   */
  private resolveSessionPools(input: AutoConfigInput): SessionPool[] {
    if (input.sessionPools?.length) return input.sessionPools;
    const legacy: SessionPool[] = [
      { subnet: input.sessionPoolIPv4Subnet || '', gateway: input.sessionPoolIPv4Gateway || '', dnn: '', dev: '' },
      { subnet: input.sessionPoolIPv6Subnet || '', gateway: input.sessionPoolIPv6Gateway || '', dnn: '', dev: '' },
    ].filter(p => p.subnet);
    if (legacy.length === 0) {
      throw new Error(
        'Session pools were requested but none were supplied: refusing to write an empty '
        + 'session list, which would delete every UE address pool from upf.yaml and smf.yaml. '
        + 'Provide at least one pool, or clear the "apply session pools" option.',
      );
    }
    return legacy;
  }

  /**
   * Pool list -> Open5GS session entries, MERGED over the matching on-disk
   * entry so keys this project does not model survive.
   *
   * Real data loss, found 2026-11-26 against this deployment's own smf.yaml:
   * these entries were REBUILT as `{subnet, gateway, dnn, dev}`, so the live
   * `ims` pool's per-session `dns: [10.0.1.178]` was deleted by any apply that
   * touched session pools -- sending IMS-APN UEs to the global resolver
   * instead of the IMS one. CLAUDE.md pattern #2: clone and mutate, never
   * rebuild. Matching is by `subnet`, the one field always present and the
   * natural identity of a pool.
   *
   * The four fields the NMS models are still set OR DELETED from the input, so
   * clearing a gateway in the UI really clears it; everything else is left
   * exactly as the operator wrote it.
   */
  private toSessionEntries(existing: unknown, pools: SessionPool[]): YamlSession[] {
    const prior: YamlSession[] = Array.isArray(existing) ? (existing as YamlSession[]) : [];
    return pools.map(p => {
      const match = prior.find(e => e?.subnet === p.subnet);
      const entry: YamlSession = { ...(match ?? {}) };
      entry.subnet = p.subnet;
      if (p.gateway) entry.gateway = p.gateway; else delete entry.gateway;
      if (p.dnn) entry.dnn = p.dnn; else delete entry.dnn;
      if (p.dev) entry.dev = p.dev; else delete entry.dev;
      return entry;
    });
  }

  /**
   * DNN-specific pools before default ones, which is how smf.yaml is written.
   *
   * Open5GS takes the first applicable pool, so a default (no-DNN) pool listed
   * ahead of a DNN-specific one would shadow it. The APPLY path has always
   * done this; the PREVIEW path did not, so the diff an operator approved was
   * not in the order Apply would write. Shared from 2026-11-26 so they cannot
   * disagree again.
   */
  private dnnFirst(entries: YamlSession[]): YamlSession[] {
    return [...entries.filter(e => e.dnn), ...entries.filter(e => !e.dnn)];
  }

  /**
   * Set an endpoint's bind target, PRESERVING every other field on it.
   *
   * These assignments used to replace the whole array -- `server = [{ address }]`
   * -- which drops anything else the operator put on that entry. The one that
   * matters in practice is `advertise`: Open5GS supports it on gtpu so a UPF
   * behind NAT can advertise its public address, and on s1ap/ngap for the same
   * reason, and losing it silently breaks the data path for remote peers while
   * the config still looks right. `port` is the other one. Neither is set on
   * this deployment's own endpoints, which is why it went unnoticed; the
   * DNS/FQDN migration already uses this spread idiom (see
   * dns-migration-usecase.ts, `[{ ...currentServer, advertise }]`).
   *
   * `address` and `dev` are alternatives, so whichever is NOT chosen is
   * removed rather than left behind as a stale sibling.
   *
   * Collapsing to a single entry is deliberate and unchanged: Auto-Config's
   * documented scope is one interface on a flat L2 segment.
   */
  private setServerBind(
    existing: YamlServerEntry[] | undefined,
    bind: { dev: string } | { address: string },
  ): YamlServerEntry[] {
    const first: YamlServerEntry = Array.isArray(existing) && existing.length > 0 ? existing[0] : {};
    const next: YamlServerEntry = { ...first, ...bind };
    if ('dev' in bind) delete next.address;
    else delete next.dev;
    return [next];
  }

  /**
   * AMF GUAMI list, PRESERVING each PLMN's configured `amf_id`.
   *
   * Real bug, fixed 2026-11-26: both the preview and the apply path rebuilt
   * this with `amf_id: { region: 2, set: 1 }` hardcoded, so Auto-Config
   * silently overwrote an operator's real AMF region/set and dropped `pointer`
   * entirely. The GUAMI is part of the 5G-S-TMSI, so changing it invalidates
   * every UE's temporary identity. It went unnoticed because this deployment
   * happens to run region 2 / set 1 -- exactly the hardcoded pair. The fix is
   * the idiom buildPlmnSupport() already used two lines below the defect.
   */
  private buildGuami(
    existing: unknown,
    plmns: Array<{ mcc: string; mnc: string }>,
  ): Array<{ plmn_id: YamlPlmnId; amf_id: Record<string, unknown> }> {
    type PriorGuami = { plmn_id?: { mcc?: unknown; mnc?: unknown }; amf_id?: unknown };
    return plmns.map(plmn => {
      const match = AutoConfigUseCase.priorFor<PriorGuami>(existing, plmn);
      const amfId = match?.amf_id;
      return {
        plmn_id: { mcc: plmn.mcc, mnc: plmn.mnc },
        // Passed through as the operator wrote it (region/set/pointer, plus
        // anything Open5GS gains later), defaulted only when genuinely absent.
        amf_id: (typeof amfId === 'object' && amfId !== null && !Array.isArray(amfId))
          ? amfId as Record<string, unknown>
          : { region: 2, set: 1 },
      };
    });
  }

  /**
   * TAI list for amf.yaml / mme.yaml, PRESERVING a configured `tac`.
   *
   * Real bug, fixed 2026-11-26: this was `tac: plmn.tac ?? 1`, so when the
   * input carried no TAC the operator's existing value was replaced by 1 --
   * and a LIST-valued `tac: [1, 2]` (Open5GS's scalar-or-list form, used to
   * serve several tracking areas from one TAI entry) was collapsed to a single
   * value on the next apply. Precedence is now input, then what is on disk,
   * then 1.
   */
  private buildTaiList(
    existing: unknown,
    plmns: Array<{ mcc: string; mnc: string; tac?: number }>,
  ): Array<{ plmn_id: YamlPlmnId; tac: number | number[] }> {
    type PriorTai = { plmn_id?: { mcc?: unknown; mnc?: unknown }; tac?: unknown };
    return plmns.map(plmn => {
      const match = AutoConfigUseCase.priorFor<PriorTai>(existing, plmn);
      const priorTac = match?.tac;
      const keepable = typeof priorTac === 'number'
        || (Array.isArray(priorTac) && priorTac.length > 0 && priorTac.every(t => typeof t === 'number'));
      return {
        plmn_id: { mcc: plmn.mcc, mnc: plmn.mnc },
        tac: plmn.tac ?? (keepable ? priorTac : 1),
      };
    });
  }

  /**
   * MME GUMMEI list, PRESERVING a configured `mme_gid` / `mme_code`.
   *
   * Same defect as buildGuami: `?? 2` / `?? 1` replaced the operator's real
   * values whenever the input omitted them. The GUMMEI is part of the GUTI,
   * so changing it invalidates every attached UE's temporary identity.
   */
  private buildGummei(
    existing: unknown,
    plmns: Array<{ mcc: string; mnc: string; mme_gid?: number; mme_code?: number }>,
  ): Array<{ plmn_id: YamlPlmnId; mme_gid: number; mme_code: number }> {
    type PriorGummei = {
      plmn_id?: { mcc?: unknown; mnc?: unknown };
      mme_gid?: unknown;
      mme_code?: unknown;
    };
    const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);
    return plmns.map(plmn => {
      const match = AutoConfigUseCase.priorFor<PriorGummei>(existing, plmn);
      return {
        plmn_id: { mcc: plmn.mcc, mnc: plmn.mnc },
        mme_gid: plmn.mme_gid ?? num(match?.mme_gid) ?? 2,
        mme_code: plmn.mme_code ?? num(match?.mme_code) ?? 1,
      };
    });
  }

  private buildPlmnSupport(
    existing: unknown,
    plmns: Array<{ mcc: string; mnc: string }>,
  ): Array<{ plmn_id: YamlPlmnId; s_nssai: YamlSnssai[] }> {
    // Array.isArray only proves it is an array, not what the elements are, so
    // the element shape is asserted and then read defensively below: mcc/mnc
    // go through samePlmnPart(), and s_nssai is re-checked with isArray.
    type PriorEntry = { plmn_id?: { mcc?: unknown; mnc?: unknown }; s_nssai?: unknown };
    const prior: PriorEntry[] = Array.isArray(existing) ? (existing as PriorEntry[]) : [];
    return plmns.map(plmn => {
      const match = prior.find((e) =>
        AutoConfigUseCase.samePlmnPart(e?.plmn_id?.mcc, plmn.mcc)
        && AutoConfigUseCase.samePlmnPart(e?.plmn_id?.mnc, plmn.mnc));
      // Asserted, not inspected: the guard proves it is a non-empty array, and
      // the elements are deliberately passed through as the operator wrote
      // them rather than being re-validated field by field.
      const slices: YamlSnssai[] = Array.isArray(match?.s_nssai) && match.s_nssai.length > 0
        ? match.s_nssai as YamlSnssai[]
        : [{ sst: 1 }];
      return { plmn_id: { mcc: plmn.mcc, mnc: plmn.mnc }, s_nssai: slices };
    });
  }

  async preview(input: AutoConfigInput): Promise<AutoConfigPreviewResult> {
    this.logger.info({ input }, 'Generating auto-config preview');

    try {
      // Load current configs
      const configs = await this.configRepo.loadAll();
      const diffs: Record<string, string> = {};

      // Generate diffs for each affected config
      const yaml = await import('yaml');
      const diff = await import('diff');

      const applyPlmn = input.applyPlmn ?? true;
      const applyInterfaces = input.applyInterfaces ?? true;
      const applySessionPools = input.applySessionPools ?? true;

      // MME diff
      if (configs.mme && (applyPlmn || applyInterfaces)) {
        const original = configs.mme.rawYaml as MmeYamlDocument;
        // Typed: JSON.parse returns `any`, so every mutation below was
        // unchecked -- which is how the hardcoded identity fields and the
        // rebuilt sub-trees went unnoticed in review.
        const modified = JSON.parse(JSON.stringify(original)) as MmeYamlDocument;

        // Apply MME changes to rawYaml structure
        if (!modified.mme) modified.mme = {};

        if (applyInterfaces) {
          if (!modified.mme.s1ap) modified.mme.s1ap = {};
          // Use dev: if provided, otherwise address:
          if (input.s1mmeDev) {
            modified.mme.s1ap.server = this.setServerBind(modified.mme.s1ap.server, { dev: input.s1mmeDev });
          } else if (input.s1mmeIP) {
            modified.mme.s1ap.server = this.setServerBind(modified.mme.s1ap.server, { address: input.s1mmeIP });
          }
        }

        if (applyPlmn) {
          // GUMMEI and TAI both PRESERVE the operator's configured values --
          // see buildGummei/buildTaiList. Never hardcode an identity field.
          modified.mme.gummei = this.buildGummei(modified.mme.gummei, input.plmn4g);
          modified.mme.tai = this.buildTaiList(modified.mme.tai, input.plmn4g);
        }

        const originalYaml = yaml.stringify(original);
        const modifiedYaml = yaml.stringify(modified);
        const diffResult = diff.createTwoFilesPatch('mme.yaml', 'mme.yaml', originalYaml, modifiedYaml);
        diffs['mme'] = diffResult;
      }

      // SGW-U diff
      if (configs.sgwu && applyInterfaces) {
        const original = configs.sgwu.rawYaml as SgwuYamlDocument;
        const modified = JSON.parse(JSON.stringify(original)) as SgwuYamlDocument;

        if (!modified.sgwu) modified.sgwu = {};
        if (!modified.sgwu.gtpu) modified.sgwu.gtpu = {};
        // Only write a real address. `sgwuGtpIP` is typed required but is
        // derived with `|| ''` when the wizard reads current state (see
        // preview()'s own extraction), so an empty string is genuinely
        // reachable — and `server: [{ address: '' }]` is not a no-op, it
        // replaces a working GTP-U bind on a core NF with an unusable one.
        // Leaving the existing value alone is always the better failure mode.
        if (input.sgwuGtpIP) {
          modified.sgwu.gtpu.server = this.setServerBind(modified.sgwu.gtpu.server, { address: input.sgwuGtpIP });
        }

        const originalYaml = yaml.stringify(original);
        const modifiedYaml = yaml.stringify(modified);
        const diffResult = diff.createTwoFilesPatch('sgwu.yaml', 'sgwu.yaml', originalYaml, modifiedYaml);
        diffs['sgwu'] = diffResult;
      }

      // AMF diff
      if (configs.amf && (applyPlmn || applyInterfaces)) {
        const original = configs.amf.rawYaml as AmfYamlDocument;
        const modified = JSON.parse(JSON.stringify(original)) as AmfYamlDocument;

        if (!modified.amf) modified.amf = {};

        if (applyInterfaces) {
          if (!modified.amf.ngap) modified.amf.ngap = {};
          // Use dev: if provided, otherwise address:
          if (input.amfNgapDev) {
            modified.amf.ngap.server = this.setServerBind(modified.amf.ngap.server, { dev: input.amfNgapDev });
          } else if (input.amfNgapIP) {
            modified.amf.ngap.server = this.setServerBind(modified.amf.ngap.server, { address: input.amfNgapIP });
          }
        }

        if (applyPlmn) {
          // GUAMI and TAI both PRESERVE the operator's configured values --
          // see buildGuami/buildTaiList. Never hardcode an identity field.
          modified.amf.guami = this.buildGuami(modified.amf.guami, input.plmn5g);
          modified.amf.tai = this.buildTaiList(modified.amf.tai, input.plmn5g);

          // Update plmn_support PLMN ids, PRESERVING each PLMN's configured
          // s_nssai -- see buildPlmnSupport. Never hardcode the slice list.
          modified.amf.plmn_support = this.buildPlmnSupport(modified.amf.plmn_support, input.plmn5g);
        }

        const originalYaml = yaml.stringify(original);
        const modifiedYaml = yaml.stringify(modified);
        const diffResult = diff.createTwoFilesPatch('amf.yaml', 'amf.yaml', originalYaml, modifiedYaml);
        diffs['amf'] = diffResult;
      }

      // UPF diff
      if (configs.upf && (applyInterfaces || applySessionPools)) {
        const original = configs.upf.rawYaml as UpfYamlDocument;
        const modified = JSON.parse(JSON.stringify(original)) as UpfYamlDocument;

        if (!modified.upf) modified.upf = {};

        if (applyInterfaces && input.upfGtpIP) {
          // Emptiness-guarded for the same reason as sgwu.gtpu above.
          if (!modified.upf.gtpu) modified.upf.gtpu = {};
          modified.upf.gtpu.server = this.setServerBind(modified.upf.gtpu.server, { address: input.upfGtpIP });
        }

        if (applySessionPools) {
          modified.upf.session = this.toSessionEntries(
            modified.upf.session, this.resolveSessionPools(input));
        }

        const originalYaml = yaml.stringify(original);
        const modifiedYaml = yaml.stringify(modified);
        const diffResult = diff.createTwoFilesPatch('upf.yaml', 'upf.yaml', originalYaml, modifiedYaml);
        diffs['upf'] = diffResult;
      }

      // SMF diff
      if (configs.smf && applySessionPools) {
        const original = configs.smf.rawYaml as SmfYamlDocument;
        const modified = JSON.parse(JSON.stringify(original)) as SmfYamlDocument;

        if (!modified.smf) modified.smf = {};

        modified.smf.session = this.dnnFirst(this.toSessionEntries(
          modified.smf.session, this.resolveSessionPools(input)));

        const originalYaml = yaml.stringify(original);
        const modifiedYaml = yaml.stringify(modified);
        const diffResult = diff.createTwoFilesPatch('smf.yaml', 'smf.yaml', originalYaml, modifiedYaml);
        diffs['smf'] = diffResult;
      }

      return {
        success: true,
        diffs,
      };
    } catch (error) {
      this.logger.error({ error }, 'Failed to generate preview');
      return {
        success: false,
        message: `Preview failed: ${errText(error)}`,
        diffs: {},
      };
    }
  }

  async execute(input: AutoConfigInput, user: string = 'admin'): Promise<AutoConfigResult> {
    this.logger.info({ input }, 'Starting auto-configuration');

    const updatedFiles: string[] = [];

    try {
      // Step 0: Pre-flight — refuse a bind address this host does not hold,
      // BEFORE touching anything. Open5GS aborts at startup on a bind to a
      // missing address, so writing such a config produces dead NFs and no
      // way for them to recover on their own. See auto-config-preflight.ts
      // for the real incident this comes from and what is deliberately not
      // checked (remote SGW-U addresses, pool gateways, `dev:` bindings).
      const addrProbe = await this.hostExecutor.executeCommand('ip', ['-o', 'addr', 'show']);
      if (addrProbe.exitCode === 0) {
        const hostAddresses = parseHostAddresses(addrProbe.stdout);
        // Suggest only addresses a radio could reach: not the Docker bridges'.
        const bridgeFree = addrProbe.stdout.split('\n').filter(l => !/^\d+:\s+(docker|br-|veth)/.test(l)).join('\n');
        const gtpuConflict = gtpuPortConflictMessage(input, parseHostAddresses(bridgeFree));
        if (gtpuConflict) {
          this.logger.warn({ sgwuGtpIP: input.sgwuGtpIP, upfGtpIP: input.upfGtpIP }, 'Auto-config refused: GTP-U port conflict');
          await this.auditLogger.log({
            user, action: 'config_apply', target: 'auto_config',
            details: `Auto-configuration refused — SGW-U and UPF GTP-U share ${input.sgwuGtpIP}:2152`,
            success: false,
          });
          return {
            success: false,
            message: gtpuConflict,
            updatedFiles: [],
            errors: [`SGW-U GTP-U and UPF GTP-U cannot share ${input.sgwuGtpIP}: both bind UDP 2152`],
          };
        }
        const unbindable = findUnbindableAddresses(input, hostAddresses);
        if (unbindable.length > 0) {
          const message = unbindableAddressMessage(unbindable, hostAddresses);
          this.logger.warn({ unbindable, hostAddresses }, 'Auto-config refused: unbindable address');
          await this.auditLogger.log({
            user, action: 'config_apply', target: 'auto_config',
            details: `Auto-configuration refused — unbindable address: ${unbindable.map(u => `${u.field}=${u.address}`).join(', ')}`,
            success: false,
          });
          return {
            success: false,
            message,
            updatedFiles: [],
            errors: unbindable.map(u => `${u.field}: ${u.address} is not an address on this host`),
          };
        }
      } else {
        // Could not read the host's addresses — proceed rather than block, but
        // say so, since the restart check below is still a real backstop.
        this.logger.warn({ stderr: addrProbe.stderr }, 'Could not enumerate host addresses; skipping bind pre-flight');
      }

      // Step 1: Create backup first
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backupDir = `${this.backupPath}/pre-autoconfig-${timestamp}`;
      
      this.logger.info({ backupDir }, 'Creating backup before auto-config');
      await this.hostExecutor.createDirectory(backupDir);
      
      // Backup configs that will be modified
      const filesToBackup = ['mme.yaml', 'sgwu.yaml', 'sgwc.yaml', 'amf.yaml', 'upf.yaml', 'smf.yaml', 'nrf.yaml'];
      for (const file of filesToBackup) {
        const sourcePath = `/etc/open5gs/${file}`;
        const destPath = `${backupDir}/${file}`;
        try {
          await this.hostExecutor.copyFile(sourcePath, destPath);
          this.logger.info({ file }, 'Backed up config file');
        } catch (err) {
          this.logger.warn({ file, error: String(err) }, 'Failed to backup config file');
        }
      }

      // Step 2: Load current configs
      this.logger.info('Loading current configurations');
      const configs = await this.configRepo.loadAll();

      // Step 3: Apply auto-configuration changes by modifying rawYaml
      const applyPlmn = input.applyPlmn ?? true;
      const applyInterfaces = input.applyInterfaces ?? true;
      const applyPfcp = input.applyPfcp ?? true;
      const applySessionPools = input.applySessionPools ?? true;

      // Update MME (4G) with multiple PLMNs
      if (configs.mme && (applyPlmn || applyInterfaces)) {
        this.logger.info({ plmnCount: input.plmn4g.length }, 'Updating MME configuration');
        const raw = configs.mme.rawYaml as MmeYamlDocument;

        if (!raw.mme) raw.mme = {};

        if (applyInterfaces) {
          if (!raw.mme.s1ap) raw.mme.s1ap = {};
          // Use dev: if provided, otherwise address:
          if (input.s1mmeDev) {
            raw.mme.s1ap.server = this.setServerBind(raw.mme.s1ap.server, { dev: input.s1mmeDev });
          } else if (input.s1mmeIP) {
            raw.mme.s1ap.server = this.setServerBind(raw.mme.s1ap.server, { address: input.s1mmeIP });
          }
        }

        if (applyPlmn) {
          // GUMMEI and TAI both PRESERVE the operator's configured values --
          // see buildGummei/buildTaiList. Never hardcode an identity field.
          raw.mme.gummei = this.buildGummei(raw.mme.gummei, input.plmn4g);
          raw.mme.tai = this.buildTaiList(raw.mme.tai, input.plmn4g);
        }

        configs.mme.rawYaml = raw;
        await this.configRepo.saveMme(configs.mme);
        updatedFiles.push('mme.yaml');
      }

      // Update SGW-U (4G User Plane)
      if (configs.sgwu && applyInterfaces) {
        this.logger.info('Updating SGW-U configuration');
        const raw = configs.sgwu.rawYaml as SgwuYamlDocument;

        if (!raw.sgwu) raw.sgwu = {};
        if (!raw.sgwu.gtpu) raw.sgwu.gtpu = {};
        // Emptiness-guarded — see the matching comment in preview().
        if (input.sgwuGtpIP) {
          raw.sgwu.gtpu.server = this.setServerBind(raw.sgwu.gtpu.server, { address: input.sgwuGtpIP });
        } else {
          this.logger.warn('sgwuGtpIP is empty — leaving sgwu.yaml gtpu.server unchanged');
        }

        configs.sgwu.rawYaml = raw;
        await this.configRepo.saveSgwu(configs.sgwu);
        updatedFiles.push('sgwu.yaml');
      }

      // Update SGW-C PFCP (4G control plane for SGW-U)
      if (configs.sgwc && applyPfcp) {
        this.logger.info('Updating SGW-C PFCP configuration');
        const raw = configs.sgwc.rawYaml as SgwcYamlDocument;
        if (!raw.sgwc) raw.sgwc = {};
        if (!raw.sgwc.pfcp) raw.sgwc.pfcp = {};

        const localSgwuOnly = input.localSgwuOnly ?? true;

        // SGW-C PFCP server address
        const sgwcPfcpAddr = localSgwuOnly ? '127.0.0.3' : (input.sgwcPfcpIP || '127.0.0.3');
        raw.sgwc.pfcp.server = mergePfcpServers(
          raw.sgwc.pfcp.server || [],
          sgwcPfcpAddr,
          true,  // always replace — SGW-C only ever has one PFCP server address
        );

        // SGW-C PFCP client — local SGW-U always present, remote entries appended
        const sgwuClients: YamlPeerEntry[] = [{ address: '127.0.0.6' }];
        if (!localSgwuOnly && input.remoteSgwus?.length) {
          for (const remote of input.remoteSgwus) {
            if (!remote.pfcpIP) continue;
            const entry: YamlPeerEntry = { address: remote.pfcpIP };
            // Open5GS takes a scalar or a list here; a single TAC is written
            // bare so the file reads the way an operator would write it.
            if (remote.tac?.length) entry.tac = remote.tac.length === 1 ? remote.tac[0] : remote.tac;
            sgwuClients.push(entry);
          }
        }
        raw.sgwc.pfcp.client = { sgwu: sgwuClients };
        this.logger.info({ sgwcPfcpAddr, localSgwuOnly, sgwuCount: sgwuClients.length }, 'Updated SGW-C PFCP');

        configs.sgwc.rawYaml = raw;
        await this.configRepo.saveSgwc(configs.sgwc);
        updatedFiles.push('sgwc.yaml');
      }

      // Update local SGW-U PFCP server address
      if (configs.sgwu && applyPfcp) {
        const raw = configs.sgwu.rawYaml as SgwuYamlDocument;
        if (!raw.sgwu) raw.sgwu = {};
        if (!raw.sgwu.pfcp) raw.sgwu.pfcp = {};
        // Always the loopback. This used to read
        // `localSgwuOnly ? '127.0.0.6' : '127.0.0.6'` — both branches
        // identical, so the condition never did anything and the code implied
        // a configurability that does not exist. Unlike UPF (which has a real
        // `localUpfPfcpIP` input for binding its PFCP server somewhere
        // reachable by a remote SMF), there is no `localSgwuPfcpIP` input at
        // all, so this NF's own PFCP server can only ever be the loopback.
        // `localSgwuOnly` below is about which OTHER SGW-Us this SGW-C talks
        // to, not about moving this one's own bind address.
        // The ADDRESS is fixed for the reason above; `port` and anything else
        // on the entry are still the operator's, so preserve them.
        raw.sgwu.pfcp.server = this.setServerBind(raw.sgwu.pfcp.server, { address: '127.0.0.6' });
        const localSgwuOnly = input.localSgwuOnly ?? true;
        // SGW-U also needs to know the SGW-C address if remote
        if (!localSgwuOnly && input.sgwcPfcpIP) {
          raw.sgwu.pfcp.client = { sgwc: [{ address: input.sgwcPfcpIP }] };
        }
        configs.sgwu.rawYaml = raw;
        await this.configRepo.saveSgwu(configs.sgwu);
        if (!updatedFiles.includes('sgwu.yaml')) updatedFiles.push('sgwu.yaml');
      }

      // Update AMF (5G) with multiple PLMNs
      if (configs.amf && (applyPlmn || applyInterfaces)) {
        this.logger.info({ plmnCount: input.plmn5g.length }, 'Updating AMF configuration');
        const raw = configs.amf.rawYaml as AmfYamlDocument;

        if (!raw.amf) raw.amf = {};

        if (applyInterfaces) {
          if (!raw.amf.ngap) raw.amf.ngap = {};
          // Use dev: if provided, otherwise address:
          if (input.amfNgapDev) {
            raw.amf.ngap.server = this.setServerBind(raw.amf.ngap.server, { dev: input.amfNgapDev });
          } else if (input.amfNgapIP) {
            raw.amf.ngap.server = this.setServerBind(raw.amf.ngap.server, { address: input.amfNgapIP });
          }
        }

        if (applyPlmn) {
          // GUAMI and TAI both PRESERVE the operator's configured values --
          // see buildGuami/buildTaiList. Never hardcode an identity field.
          raw.amf.guami = this.buildGuami(raw.amf.guami, input.plmn5g);
          raw.amf.tai = this.buildTaiList(raw.amf.tai, input.plmn5g);

          // Update plmn_support PLMN ids, PRESERVING each PLMN's configured
          // s_nssai -- see buildPlmnSupport. Never hardcode the slice list.
          raw.amf.plmn_support = this.buildPlmnSupport(raw.amf.plmn_support, input.plmn5g);
        }

        configs.amf.rawYaml = raw;
        await this.configRepo.saveAmf(configs.amf);
        updatedFiles.push('amf.yaml');
      }

      // Update NRF (serving PLMN).
      //
      // Found on a clean host 2026-11-08, and it broke 5G outright: nrf.yaml
      // carries its own `nrf.serving[].plmn_id`, which ships as Open5GS's
      // stock test PLMN 999/70. This wizard updated amf/mme/smf/upf/sgwc/sgwu
      // but never nrf.yaml, so a fresh install ended up with every NF on the
      // operator's real PLMN and the NRF still serving 999/70.
      //
      // The failure gives no hint where it is: the NRF answers NF-Discover
      // with its own 500 ("server callback error"), the SCP turns that into a
      // 400 back to the AMF, and the UE just gets
      //   Registration reject [95]
      // for every attach. Reproduced and then confirmed fixed live — with
      // nrf.yaml corrected, two UERANSIM UEs went straight from rejected to
      // `Registration complete` plus an established PDU session.
      //
      // Uses plmn5g (the NRF is 5G-only), falling back to plmn4g so a
      // 4G-only deployment that still runs the 5G SBI NFs does not end up
      // with an empty serving list.
      const nrfPlmns = input.plmn5g.length > 0 ? input.plmn5g : input.plmn4g;
      if (configs.nrf && applyPlmn && nrfPlmns.length > 0) {
        this.logger.info({ plmnCount: nrfPlmns.length }, 'Updating NRF serving PLMN');
        const raw = configs.nrf.rawYaml as NrfYamlDocument;
        if (!raw.nrf) raw.nrf = {};
        raw.nrf.serving = nrfPlmns.map(plmn => ({
          plmn_id: { mcc: plmn.mcc, mnc: plmn.mnc },
        }));
        configs.nrf.rawYaml = raw;
        await this.configRepo.saveNrf(configs.nrf);
        updatedFiles.push('nrf.yaml');
      }

      // Update UPF (5G User Plane)
      if (configs.upf && (applyInterfaces || applyPfcp || applySessionPools)) {
        this.logger.info('Updating UPF configuration');
        const raw = configs.upf.rawYaml as UpfYamlDocument;

        if (!raw.upf) raw.upf = {};

        if (applyInterfaces) {
          // Emptiness-guarded — see the matching comment in preview().
          if (input.upfGtpIP) {
            if (!raw.upf.gtpu) raw.upf.gtpu = {};
            raw.upf.gtpu.server = this.setServerBind(raw.upf.gtpu.server, { address: input.upfGtpIP });
          } else {
            this.logger.warn('upfGtpIP is empty — leaving upf.yaml gtpu.server unchanged');
          }
        }

        if (applyPfcp) {
          // Update PFCP server address
          // If localUpfOnly, use default loopback — no manual IP needed
          const upfPfcpAddr = input.localUpfOnly ? '127.0.0.7' : input.localUpfPfcpIP;
          if (upfPfcpAddr) {
            if (!raw.upf.pfcp) raw.upf.pfcp = {};
            raw.upf.pfcp.server = mergePfcpServers(
              raw.upf.pfcp.server || [],
              upfPfcpAddr,
              true,  // UPF only ever has one PFCP server address
            );
            this.logger.info({ upfPfcpAddr, localUpfOnly: input.localUpfOnly }, 'Set UPF PFCP address');
          }
        }

        if (applySessionPools) {
          raw.upf.session = this.toSessionEntries(
            raw.upf.session, this.resolveSessionPools(input));
        }

        configs.upf.rawYaml = raw;
        await this.configRepo.saveUpf(configs.upf);
        updatedFiles.push('upf.yaml');
      }

      // Update SMF (Session Management)
      if (configs.smf && (applyPfcp || applySessionPools)) {
        this.logger.info('Updating SMF configuration');
        const raw = configs.smf.rawYaml as SmfYamlDocument;

        if (!raw.smf) raw.smf = {};

        if (applyPfcp) {
          // Update PFCP server and client addresses
          // If localUpfOnly, use default loopbacks — SMF on 127.0.0.4, UPF on 127.0.0.7
          const smfPfcpAddr   = input.localUpfOnly ? '127.0.0.4' : input.smfPfcpIP;
          const localUpfAddr  = input.localUpfOnly ? '127.0.0.7' : input.localUpfPfcpIP;

          if (smfPfcpAddr) {
            if (!raw.smf.pfcp) raw.smf.pfcp = {};
            // replaceAll=true when local-only: wipes any existing duplicates and sets exactly one loopback entry
            raw.smf.pfcp.server = mergePfcpServers(
              raw.smf.pfcp.server || [],
              smfPfcpAddr,
              input.localUpfOnly === true,  // replace entire list when local-only
            );
            this.logger.info({ smfPfcpAddr, localUpfOnly: input.localUpfOnly, servers: raw.smf.pfcp.server }, 'Set SMF PFCP server address');
          }

          if (localUpfAddr) {
            if (!raw.smf.pfcp) raw.smf.pfcp = {};
            if (!raw.smf.pfcp.client) raw.smf.pfcp.client = {};
            if (input.localUpfOnly) {
              // Loopback only — single local UPF entry, remove any remote UPFs
              raw.smf.pfcp.client.upf = [{ address: localUpfAddr }];
            } else {
              // Keep existing remote UPFs, update local entry
              const existingUpfs: YamlServerEntry[] = raw.smf.pfcp.client.upf || [];
              // The old annotation claimed `address: string`, so this called
              // .startsWith() on it unguarded -- an entry with no address, or
              // a list-valued one, threw and took the whole apply down. A peer
              // with no usable address is not a peer, so it is dropped.
              const remoteUpfs = existingUpfs.filter((u) => {
                const addr = typeof u.address === 'string' ? u.address : undefined;
                return addr !== undefined && !addr.startsWith('127.') && addr !== localUpfAddr;
              });
              raw.smf.pfcp.client.upf = [{ address: localUpfAddr }, ...remoteUpfs];
            }
            this.logger.info({ localUpfAddr, localUpfOnly: input.localUpfOnly }, 'Updated SMF UPF client list');
          }
        }

        if (applySessionPools) {
          raw.smf.session = this.dnnFirst(this.toSessionEntries(
            raw.smf.session, this.resolveSessionPools(input)));
        }

        configs.smf.rawYaml = raw;
        await this.configRepo.saveSmf(configs.smf);
        updatedFiles.push('smf.yaml');
      }

      // Dedup — a file can be pushed from more than one section above
      // (e.g. sgwu.yaml from both the Interfaces and PFCP sections).
      const dedupedFiles = [...new Set(updatedFiles)];

      // Step 4a: UE data-plane prerequisites — ALWAYS applied, deliberately NOT
      // gated on input.configureNAT.
      //
      // Real reproducibility defect found in the 2026-10-10 readiness audit:
      // both of these used to live inside the `if (input.configureNAT)` branch
      // below, so a deployment that doesn't use NAT never got them, and a
      // fresh install was left with a dead data plane in two separate ways:
      //
      //  * `net.ipv4.ip_forward` — the only persistence on the live host turned
      //    out to be a line appended to /etc/sysctl.conf by
      //    frr-source-build.ts:262, i.e. a side effect of an OPTIONAL feature.
      //    The documented drop-in (/etc/sysctl.d/99-open5gs-nat.conf) did not
      //    exist at all. Without it, forwarding reverts to 0 on the next reboot
      //    and every UE loses data.
      //  * The FORWARD chain's policy is DROP (Docker sets it), so without a
      //    per-tun ACCEPT every UE packet is silently dropped no matter how
      //    correct routing, NAT and tun addressing are. This block's own
      //    comment below already conceded that ogstun's rules came from "some
      //    now-untraceable manual one-off" — that was exactly the symptom.
      //
      // Neither is NAT-specific: forwarding and FORWARD-accept are required for
      // ANY UE data path, whether the pools are advertised into the routing
      // protocol or MASQUERADEd here. (This deployment ran routed until
      // 2026-11-06 and is now host-NATed — which is exactly why neither of
      // these may be gated on the choice.) Only the MASQUERADE rules below are
      // genuinely optional, so only they stay behind the toggle.
      //
      // Each rule is added idempotently (-C check before -A/-I) so re-running
      // Apply Config never piles up duplicates.
      const ensureRule = async (bin: string, checkArgs: string[], addArgs: string[], label: string): Promise<void> => {
        const check = await this.hostExecutor.executeCommand(bin, checkArgs);
        if (check.exitCode !== 0) {
          await this.hostExecutor.executeCommand(bin, addArgs);
          this.logger.info({ label }, 'Added firewall rule');
        }
      };

      try {
        const sysctlContent = [
          '# Open5GS UE data plane — written by NMS auto-config.',
          '# Required for ANY UE forwarding, with or without NAT.',
          'net.ipv4.ip_forward=1',
          'net.ipv6.conf.all.forwarding=1',
          'net.ipv6.conf.default.forwarding=1',
        ].join('\n') + '\n';

        // /etc/sysctl.d/ isn't bind-mounted into this container (unlike
        // /etc/open5gs) — writeFile needs the /proc/1/root host-path prefix.
        // executeCommand doesn't (nsenter already puts it in the host's own
        // mount namespace, where the plain path is correct).
        await this.hostExecutor.writeFile('/proc/1/root/etc/sysctl.d/99-open5gs-nat.conf', sysctlContent);
        await this.hostExecutor.executeCommand('sysctl', ['-p', '/etc/sysctl.d/99-open5gs-nat.conf']);
        this.logger.info('Enabled IP forwarding (persistent via /etc/sysctl.d/99-open5gs-nat.conf)');

        // GTP-U socket buffers — same class of "required for ANY UE data path,
        // not NAT-specific" prerequisite as ip_forward above, so it lives in this
        // always-applied block rather than behind the NAT toggle. Also applied at
        // backend start (index.ts); re-asserting it here means an operator who
        // runs Apply Config after hand-editing sysctl gets it put back.
        await applyGtpuSocketBuffers(this.hostExecutor, this.logger);

        // FORWARD accept for every session pool's own TUN device, plus the
        // primary interface. Interface-scoped, so a dev that doesn't exist on
        // this host is harmless.
        const fwDevs = [...new Set(
          (input.sessionPools ?? []).map(p => p.dev).filter((d): d is string => Boolean(d)),
        )];
        const primaryDev = input.natInterface || 'ogstun';
        if (!fwDevs.includes(primaryDev)) fwDevs.push(primaryDev);
        for (const dev of fwDevs) {
          await ensureRule('iptables', ['-C', 'FORWARD', '-i', dev, '-j', 'ACCEPT'], ['-A', 'FORWARD', '-i', dev, '-j', 'ACCEPT'], `FORWARD accept in ${dev}`);
          await ensureRule('iptables', ['-C', 'FORWARD', '-o', dev, '-j', 'ACCEPT'], ['-A', 'FORWARD', '-o', dev, '-j', 'ACCEPT'], `FORWARD accept out ${dev}`);
        }

        // TCP MSS clamp on the same devices. Required for ANY UE data path for
        // the same reason as the accepts above, so it sits in this
        // always-applied block rather than behind the NAT toggle — a routed
        // deployment that NATs downstream on a core router needs it too.
        //
        // Derived from smf.yaml's own `mtu` so there is one source of truth: a
        // clamp that disagrees with the advertised MTU is worse than none,
        // because TCP would then negotiate a size the UE's own stack rejects.
        const ueMtu = configs.smf?.mtu ?? DEFAULT_UE_MTU;
        const mssResult = await applyUeMssClamp(this.hostExecutor, fwDevs, ueMtu, this.logger);

        // Tun queue depth + receive steering + keeping the UPF's single
        // forwarding thread off the NIC interrupt cores. Uses the same derived
        // device list as the accepts and the clamp, so all three agree on what
        // "a UE tunnel" is on this deployment.
        const dpResult = await applyUeDataPlaneTuning(this.hostExecutor, fwDevs, this.logger);

        // Swap policy for the traffic-carrying NFs. Same "prerequisite for any
        // UE data path" argument as the clamp and the buffers above: the UPF
        // forwards on one thread, and it had been left more than half swapped
        // out by the stock vm.swappiness=60. Applies the policy only — it never
        // runs a swap cycle, so it is safe to re-assert on every Apply Config.
        const memResult = await applyNfMemoryPolicy(this.hostExecutor, this.logger);

        // Requires iptables-persistent / netfilter-persistent (installed as a
        // prerequisite). Idempotent, so the NAT block saving again is fine.
        await this.hostExecutor.executeCommand('netfilter-persistent', ['save']);
        this.logger.info(
          {
            fwDevs, ueMtu, mss: mssResult.mss,
            txQueueLen: dpResult.txQueueLen.map(q => `${q.dev}:${q.after}`),
            rpsMask: dpResult.rps?.mask, upfCpus: dpResult.upf?.cpuList,
            nicCpus: dpResult.nicCpus,
            swappiness: memResult.swappiness.after,
            noSwapUnits: memResult.units.filter(u => u.swapMax === '0').length,
            swapReclaimHint: memResult.reclaimHint,
          },
          'Applied UE data-plane prerequisites (ip_forward + FORWARD accepts + MSS clamp + queue/CPU tuning + swap policy, persistent)',
        );
      } catch (err) {
        this.logger.error({ error: String(err) }, 'Failed to apply UE data-plane prerequisites');
        // Don't fail the whole operation.
      }

      // Step 4b: Configure NAT if requested
      if (input.configureNAT) {
        this.logger.info('Configuring NAT with iptables (persistent)');
        const natInterface = input.natInterface || 'ogstun';

        try {
          // ── iptables NAT rules ─────────────────────────────────────────────
          // Sourced from the same session pool subnets shown in the "UE IP
          // Address Pool" card above, so NAT always matches whatever pool is
          // actually configured rather than a separate, possibly-stale value.
          //
          // One rule per pool, with the family taken from the subnet and the
          // excluded device taken from the pool itself — see planUeNatRules()
          // for why index-based v4/v6 assignment silently left a second IPv4
          // pool with no NAT at all.
          const natPools: UeNatPool[] = (input.sessionPools ?? []).length > 0
            ? (input.sessionPools ?? []).map(p => ({ subnet: p.subnet, dev: p.dev }))
            : [
                { subnet: input.sessionPoolIPv4Subnet || '10.45.0.0/16', dev: natInterface },
                { subnet: input.sessionPoolIPv6Subnet || '2001:db8:cafe::/48', dev: natInterface },
              ];

          const natRules = planUeNatRules(natPools, natInterface);
          for (const rule of natRules) {
            await ensureRule(
              rule.bin,
              ueNatRuleArgs('-C', rule),
              ueNatRuleArgs('-A', rule),
              `IPv${rule.family} NAT ${rule.subnet} (! -o ${rule.dev})`,
            );
          }

          // Allow inbound from tunnel interface (both address families)
          await ensureRule(
            'iptables',
            ['-C', 'INPUT', '-i', natInterface, '-j', 'ACCEPT'],
            ['-I', 'INPUT', '-i', natInterface, '-j', 'ACCEPT'],
            'IPv4 tunnel INPUT accept',
          );
          await ensureRule(
            'ip6tables',
            ['-C', 'INPUT', '-i', natInterface, '-j', 'ACCEPT'],
            ['-I', 'INPUT', '-i', natInterface, '-j', 'ACCEPT'],
            'IPv6 tunnel INPUT accept',
          );

          this.logger.info(
            { natInterface, rules: natRules.map(r => `${r.subnet} ! -o ${r.dev}`) },
            'Configured UE pool source NAT',
          );

          await writeUpfSessionPoolAddressFix(this.hostExecutor, input.sessionPools ?? [], this.logger);

          // ── Persist iptables rules across reboots ─────────────────────────
          // Requires iptables-persistent / netfilter-persistent (installed as prerequisite)
          await this.hostExecutor.executeCommand('netfilter-persistent', ['save']);
          this.logger.info('iptables rules saved (will survive reboot via netfilter-persistent)');

        } catch (err) {
          this.logger.error({ error: String(err) }, 'Failed to configure NAT');
          // Don't fail the whole operation if NAT config fails
        }
      }

      // Step 5: Restart services — only ones whose config file was actually
      // touched, so unchecking a card doesn't force an unrelated NF restart
      // (e.g. NAT-only changes need zero NF restarts at all).
      const FILE_TO_SERVICE: Record<string, string> = {
        'mme.yaml': 'open5gs-mmed',
        'sgwc.yaml': 'open5gs-sgwcd',
        'sgwu.yaml': 'open5gs-sgwud',
        'amf.yaml': 'open5gs-amfd',
        'upf.yaml': 'open5gs-upfd',
        'smf.yaml': 'open5gs-smfd',
        // Restarting the NRF makes every other NF re-register, which they do
        // by themselves on their own retry timer — so this does not need the
        // whole core restarted alongside it.
        'nrf.yaml': 'open5gs-nrfd',
      };
      const servicesToRestart = dedupedFiles
        .map(f => FILE_TO_SERVICE[f])
        .filter((s): s is string => Boolean(s));

      this.logger.info({ servicesToRestart }, 'Restarting Open5GS services');
      // IHostExecutor.executeCommand() RESOLVES on a failed command — it
      // returns { exitCode } rather than throwing (see LocalHostExecutor's
      // catch block, which maps the error to a result). So a bare
      // try/catch around it is dead code for command failure, and the only
      // way to know a restart failed is to read exitCode. This loop used to
      // do neither, which is how an apply reported
      // "Restarted: open5gs-mmed, open5gs-sgwud, ..." with those units dead
      // (reproduced on a clean host 2026-11-07, 4 of 6 NFs down).
      const failedServices: Array<{ service: string; error: string }> = [];
      for (const service of servicesToRestart) {
        try {
          const r = await this.hostExecutor.executeCommand('systemctl', ['restart', service]);
          if (r.exitCode !== 0) {
            const error = (r.stderr || r.stdout || `exit code ${r.exitCode}`).trim();
            failedServices.push({ service, error });
            this.logger.error({ service, exitCode: r.exitCode, error }, 'Failed to restart service');
          } else {
            this.logger.info({ service }, 'Restarted service');
          }
        } catch (err) {
          // Retained for a genuine transport/spawn fault, which does reject.
          failedServices.push({ service, error: String(err) });
          this.logger.error({ service, error: String(err) }, 'Failed to restart service');
        }
      }

      // Step 6: Log the action
      const plmnSummary = `4G: ${input.plmn4g.map(p => `${p.mcc}/${p.mnc}`).join(', ')} | 5G: ${input.plmn5g.map(p => `${p.mcc}/${p.mnc}`).join(', ')}`;
      await this.auditLogger.log({
        user,
        action: 'config_apply',
        target: 'auto_config',
        details: failedServices.length > 0
          ? `Auto-configuration applied with ${failedServices.length} failed restart(s): ${plmnSummary}`
          : `Auto-configuration applied: ${plmnSummary}`,
        success: failedServices.length === 0,
      });

      // The config files ARE written either way, so a partial failure must
      // say so rather than read as "nothing happened" — the operator needs
      // to know both that the YAML changed and which NFs did not come back.
      if (failedServices.length > 0) {
        const restarted = servicesToRestart.filter(s => !failedServices.some(f => f.service === s));
        this.logger.error(
          { backupDir, updatedFiles: dedupedFiles, failedServices },
          'Auto-configuration wrote config but one or more NFs failed to restart',
        );
        return {
          success: false,
          message:
            `Configuration was written (${dedupedFiles.join(', ')}) but ` +
            `${failedServices.length} of ${servicesToRestart.length} service(s) failed to restart: ` +
            `${failedServices.map(f => f.service).join(', ')}. ` +
            `${restarted.length > 0 ? `Restarted successfully: ${restarted.join(', ')}. ` : ''}` +
            `Check \`journalctl -u <unit>\` — a bind to an address this host does not hold is the ` +
            `usual cause. Backup to roll back to: ${backupDir}`,
          backupCreated: backupDir,
          updatedFiles: dedupedFiles,
          errors: failedServices.map(f => `${f.service}: ${f.error}`),
        };
      }

      // A changed or new session pool needs its tun device addressed and
      // persisted; upfd never does that itself. See ue-tun-persistence.ts.
      if (dedupedFiles.includes('upf.yaml')) await ensureUpfTunDevices(this.hostExecutor, this.logger);

      // Routed (OSPF) host: a core address that sits on a dummy (S1AP, NGAP,
      // GTP-U, PFCP) is advertised by itself, and a moved one withdrawn —
      // passive, incremental vtysh, no restart. A no-op on an L2 host, where
      // these are NIC addresses, and for loopback. See service-ospf.ts.
      if (input.applyInterfaces !== false || input.applyPfcp !== false) {
        const coreAddrs: Array<[string, string | undefined]> = [
          ['s1mme', input.s1mmeIP], ['sgwu-gtpu', input.sgwuGtpIP], ['amf-ngap', input.amfNgapIP],
          ['upf-gtpu', input.upfGtpIP], ['smf-pfcp', input.smfPfcpIP], ['upf-pfcp', input.localUpfPfcpIP],
          ['sgwc-pfcp', input.sgwcPfcpIP],
        ];
        for (const [service, ip] of coreAddrs) {
          if (ip) await syncServiceAddressOspf(service, ip);
        }
      }

      this.logger.info({ backupDir, updatedFiles: dedupedFiles }, 'Auto-configuration completed successfully');

      return {
        success: true,
        message: servicesToRestart.length > 0
          ? `Auto-configuration applied successfully. Restarted: ${servicesToRestart.join(', ')}.`
          : 'Auto-configuration applied successfully. No NF restart was needed for the selected steps.',
        backupCreated: backupDir,
        updatedFiles: dedupedFiles,
      };

    } catch (error) {
      this.logger.error({ error }, 'Auto-configuration failed');
      
      await this.auditLogger.log({
        user,
        action: 'config_apply',
        target: 'auto_config',
        details: `Auto-configuration failed: ${errText(error)}`,
        success: false,
      });

      return {
        success: false,
        message: `Auto-configuration failed: ${errText(error)}`,
        updatedFiles,
        errors: [String(error)],
      };
    }
  }

}
