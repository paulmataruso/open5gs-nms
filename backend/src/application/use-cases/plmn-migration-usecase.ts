import pino from 'pino';
import { IHostExecutor } from '../../domain/interfaces/host-executor';
import { IConfigRepository, AllConfigs } from '../../domain/interfaces/config-repository';
import { IAuditLogger } from '../../domain/interfaces/audit-logger';
import { SERVICE_UNIT_MAP } from '../../domain/entities/service-status';
import { DnsMigrationUseCase } from './dns-migration-usecase';
import { deriveImsDomain, deriveEpcDomain, derivePubEpdgDomain } from '../../domain/services/read-plmn';
import { CrossServiceValidator } from '../../domain/services/cross-service-validator';
import { configureIms, readCurrentImsConfig } from '../../interfaces/rest/ims-controller';
import { configureSms, readCurrentSmsConfig } from '../../interfaces/rest/sms-controller';
import {
  configureVowifi, loadState as loadVowifiState, VowifiConfigureError,
} from '../../interfaces/rest/vowifi-controller';
import { configureGsm, getGsmStaleness, isGsmInstalled } from '../../interfaces/rest/gsm-controller';
import {
  configureVectorcoreSmsc, isVectorcoreSmscConfigured, readVectorcoreSmscImsDomain,
} from '../../interfaces/rest/vectorcore-smsc-controller';
import {
  configureSecgw, loadState as loadSecgwState, writeRadioConfFile,
} from '../../interfaces/rest/secgw-controller';
import { ocsIdentityDrift } from '../../interfaces/rest/ocs-controller';
// Written only by the 3G page's build-and-deploy route, so the wizard warns
// about it rather than moving it.
import { CFG_PATH as HNODEB_CFG_PATH } from './osmo-hnodeb-build';

// ─── Host paths ───────────────────────────────────────────────────────────────
const OPEN5GS_DIR   = '/etc/open5gs';
const BACKUP_ROOT    = '/etc/open5gs/backups/plmn-migration';
const STATE_FILE     = '/etc/open5gs/backups/plmn-migration/state.json';
// IMS/VoWiFi persist their own module state outside /etc/open5gs/*.yaml —
// dns-migration/config-repo backups never touch these, so this use-case's own
// backup/restore has to handle them itself.
const IMS_STATE_FILE    = '/proc/1/root/etc/open5gs/.ims-config.json';
const VOWIFI_STATE_FILE = '/proc/1/root/etc/open5gs-nms/.vowifi-state.json';

// ─── Types ────────────────────────────────────────────────────────────────────

import { ensureSeppServesHomePlmn } from '../../domain/services/sepp-serving';
export interface PlmnMigrationPlan {
  oldMcc: string; oldMnc: string;
  newMcc: string; newMnc: string;
  oldImsDomain: string; newImsDomain: string;
  oldPubDomain: string; newPubDomain: string;
  imsInstalled: boolean;
  smsConfigured: boolean;
  vowifiInstalled: boolean;
  warnings: string[];
}

export interface PhaseResult {
  phase: 'plan' | 'A' | 'B' | 'C' | 'D' | 'E';
  success: boolean;
  details: string[];
  error?: string;
}

export interface MigrationBackupInfo {
  backupId: string;
  configBackupDir: string;
  extraFiles: string[];
}

// Persisted at backup time — the only place old/new mcc/mnc survive across the
// separate HTTP calls each phase is invoked through (Phase D needs to know the
// OLD PLMN — to clean up VoWiFi's stale pub zone and SMS's stale sgsap map entry
// — but by the time Phase D runs, mme.yaml already has the NEW plmn_id written by
// Phase A, so it can no longer be read back from live config).
interface MigrationState {
  oldMcc: string; oldMnc: string;
  newMcc: string; newMnc: string;
}

// 3-digit MCC, 2-or-3-digit MNC — same convention as auto-config.ts's own input
// validation, just re-declared here since that validation isn't itself exported.
const PLMN_RE = /^\d{3}$/;
const MNC_RE = /^\d{2,3}$/;

export class PlmnMigrationUseCase {
  constructor(
    private readonly hostExecutor: IHostExecutor,
    private readonly configRepo: IConfigRepository,
    private readonly dnsMigrationUseCase: DnsMigrationUseCase,
    private readonly auditLogger: IAuditLogger,
    private readonly logger: pino.Logger,
  ) {}

  // ── Shared helpers ────────────────────────────────────────────────────────

  private async readCurrentMccMnc(): Promise<{ mcc: string; mnc: string }> {
    try {
      const raw = await this.hostExecutor.readFile(`${OPEN5GS_DIR}/mme.yaml`);
      const mccM = raw.match(/mcc:\s*['"]?(\d+)['"]?/);
      const mncM = raw.match(/mnc:\s*['"]?(\d+)['"]?/);
      return { mcc: mccM?.[1] ?? '001', mnc: mncM?.[1] ?? '01' };
    } catch {
      return { mcc: '001', mnc: '01' };
    }
  }

  private async readMigrationState(): Promise<MigrationState | null> {
    try {
      const raw = await this.hostExecutor.readFile(STATE_FILE);
      return JSON.parse(raw) as MigrationState;
    } catch {
      return null;
    }
  }

  private async writeMigrationState(state: MigrationState): Promise<void> {
    await this.hostExecutor.createDirectory(BACKUP_ROOT);
    await this.hostExecutor.writeFile(STATE_FILE, JSON.stringify(state, null, 2));
  }

  // Replaces plmn_id.mcc/mnc on every entry of an array field, preserving every
  // other field on each entry (mme_gid/mme_code/tac/etc) — this is the "simple
  // replace whatever primary PLMN is currently configured" semantics the user
  // chose, deliberately NOT trying to match/merge by old value like SMS's own
  // sgsap mergeMapEntry() does, since there's normally exactly one entry.
  private replacePlmnId<T extends { plmn_id?: { mcc?: string; mnc?: string } }>(
    entries: T[] | undefined, mcc: string, mnc: string,
  ): T[] {
    return (entries ?? []).map(e => ({ ...e, plmn_id: { ...(e.plmn_id ?? {}), mcc, mnc } }));
  }

  /**
   * Every PLMN-bearing list Phase A rewrites, declared ONCE.
   *
   * Real gap, fixed 2026-11-26: Phase A rewrites six of these, and Phase E
   * verified three -- `mme.gummei`, `amf.plmn_support` and `nrf.serving`. A
   * stale `mme.tai`, `amf.guami`, `amf.tai` or `smf.info[].tai` therefore
   * reported the migration as consistent while the network was still half on
   * the old PLMN: a stale `amf.guami` has AMF handing out 5G-GUTIs under the
   * old PLMN, and a stale `mme.tai` has MME broadcasting the old TAI. For a
   * wizard whose entire job is to say whether the migration completed, that
   * is the worst possible failure mode.
   *
   * `required` distinguishes a list the NF cannot work without from one that
   * is legitimately absent -- `smf.info[].tai` only exists when the operator
   * configured per-TAI slice selection, which Phase A's own comment notes.
   * An NF whose config is absent entirely is skipped rather than failed, so a
   * 5G-only deployment does not fail on mme.yaml.
   */
  private plmnBearingLists(configs: AllConfigs): Array<{
    label: string;
    present: boolean;
    required: boolean;
    entries: Array<{ plmn_id?: { mcc?: string; mnc?: string } }>;
  }> {
    const mme = configs.mme?.rawYaml?.mme;
    const amf = configs.amf?.rawYaml?.amf;
    const smf = configs.smf?.rawYaml?.smf;
    const nrf = configs.nrf?.rawYaml?.nrf;

    const smfTais = (smf?.info ?? []).flatMap(info => info.tai ?? []);

    return [
      { label: 'mme.yaml gummei plmn_id', present: configs.mme !== undefined, required: true, entries: mme?.gummei ?? [] },
      { label: 'mme.yaml tai plmn_id', present: configs.mme !== undefined, required: true, entries: mme?.tai ?? [] },
      { label: 'amf.yaml guami plmn_id', present: configs.amf !== undefined, required: true, entries: amf?.guami ?? [] },
      { label: 'amf.yaml tai plmn_id', present: configs.amf !== undefined, required: true, entries: amf?.tai ?? [] },
      { label: 'amf.yaml plmn_support plmn_id', present: configs.amf !== undefined, required: true, entries: amf?.plmn_support ?? [] },
      { label: 'nrf.yaml serving plmn_id', present: configs.nrf !== undefined, required: true, entries: nrf?.serving ?? [] },
      // Optional by design: only present when per-TAI slice selection is configured.
      { label: 'smf.yaml info[].tai plmn_id', present: configs.smf !== undefined, required: false, entries: smfTais },
    ];
  }

  // ── Phase "plan" — dry-run diff, writes nothing ──────────────────────────

  /**
   * Auto-Configuration's fix for a fresh SEPP that would drop every request
   * from its peer (see ensureSeppServesHomePlmn). Uses the live PLMN, writes
   * only when something changed, and restarts SEPP so it takes effect.
   * Returns a line for the run's details, or null when nothing was needed.
   */
  async ensureSeppServesLivePlmn(): Promise<string | null> {
    const { mcc, mnc } = await this.readCurrentMccMnc();
    const seppConfig = await this.configRepo.loadSepp1().catch(() => null);
    if (!seppConfig || !ensureSeppServesHomePlmn(seppConfig.rawYaml?.sepp, mcc, mnc)) return null;
    await this.configRepo.saveSepp1(seppConfig);
    const r = await this.hostExecutor.restartService('open5gs-seppd');
    if (r.exitCode !== 0) throw new Error(`sepp1.yaml now serves ${mcc}/${mnc}, but open5gs-seppd did not restart: ${r.stderr || r.exitCode}`);
    return `SEPP had a roaming peer but no serving PLMN: added ${mcc}/${mnc}`;
  }

  async computeMigrationPlan(newMcc: string, newMnc: string): Promise<PlmnMigrationPlan> {
    if (!PLMN_RE.test(newMcc)) throw new Error(`Invalid MCC "${newMcc}" — must be exactly 3 digits`);
    if (!MNC_RE.test(newMnc)) throw new Error(`Invalid MNC "${newMnc}" — must be 2 or 3 digits`);

    const { mcc: oldMcc, mnc: oldMnc } = await this.readCurrentMccMnc();
    const warnings: string[] = [
      'SAS/CBRS is entirely out of scope — no code path there references mcc/mnc/plmn.',
      'Radio/TR-069 PLMN broadcast (Baicells/Sercomm) is NOT reprovisioned by this wizard — reprovision radios yourself afterward if they broadcast the PLMN.',
      'Subscriber IMSI/Ki records are untouched. SMS\'s sgsap map entry and IMS\'s PyHSS routing config are "subscriber-adjacent" — they affect how the network routes to existing subscribers under the new PLMN, without touching subscriber records themselves.',
    ];

    if (oldMcc === newMcc && oldMnc === newMnc) {
      warnings.push(`Target PLMN (${newMcc}/${newMnc}) is identical to the current one — every phase will be a no-op re-apply, not a real migration.`);
    }

    const imsConfig = readCurrentImsConfig();
    const smsConfig = readCurrentSmsConfig();
    const vowifiState = loadVowifiState();

    if (!imsConfig) warnings.push('IMS is not configured on this host — Phase D will skip it.');
    if (!smsConfig) warnings.push('SMS (SGs) is not configured on this host — Phase D will skip it.');
    if (vowifiState.installStatus !== 'complete') warnings.push('VoWiFi is not installed on this host — Phase D will skip it.');
    else if (!vowifiState.configured) warnings.push('VoWiFi is installed but not yet configured — Phase D will skip it.');
    if (loadSecgwState().configured) {
      warnings.push('SecGW: Phase D moves the gateway identity to secgw.<new EPC realm> and re-issues its server certificate (the CA and per-radio certificates are kept). Radios that pin the gateway identity — every Nokia radio does — must be updated to the new name.');
    }
    if (await this.hostExecutor.fileExists(`/proc/1/root${HNODEB_CFG_PATH}`).catch(() => false)) {
      warnings.push('The 3G virtual HNB (osmo-hnodeb) is not migrated by this wizard — it keeps the old PLMN in osmo-hnodeb.cfg until it is redeployed from the 3G page.');
    }

    return {
      oldMcc, oldMnc, newMcc, newMnc,
      oldImsDomain: deriveImsDomain(oldMcc, oldMnc), newImsDomain: deriveImsDomain(newMcc, newMnc),
      oldPubDomain: derivePubEpdgDomain(oldMcc, oldMnc), newPubDomain: derivePubEpdgDomain(newMcc, newMnc),
      imsInstalled: !!imsConfig, smsConfigured: !!smsConfig, vowifiInstalled: vowifiState.installStatus === 'complete' && vowifiState.configured,
      warnings,
    };
  }

  // ── Backup — delegates the 17 NF yaml + freeDiameter + BIND snapshot to the
  // proven DNS migration backup, and additionally snapshots IMS/VoWiFi's own
  // module state files (which that backup has no reason to know about), plus
  // persists old/new mcc/mnc so later phases (run via separate HTTP calls) can
  // still recover the OLD PLMN after Phase A has already overwritten mme.yaml.

  async createMigrationBackup(plan: PlmnMigrationPlan): Promise<MigrationBackupInfo> {
    const dnsBackup = await this.dnsMigrationUseCase.createMigrationBackup();
    const backupDir = dnsBackup.configBackupDir.replace(/\/config$/, '');

    const extraFiles: string[] = [];
    if (await this.hostExecutor.fileExists(IMS_STATE_FILE)) {
      await this.hostExecutor.copyFile(IMS_STATE_FILE, `${backupDir}/.ims-config.json`);
      extraFiles.push('.ims-config.json');
    }
    if (await this.hostExecutor.fileExists(VOWIFI_STATE_FILE)) {
      await this.hostExecutor.copyFile(VOWIFI_STATE_FILE, `${backupDir}/.vowifi-state.json`);
      extraFiles.push('.vowifi-state.json');
    }

    await this.writeMigrationState({ oldMcc: plan.oldMcc, oldMnc: plan.oldMnc, newMcc: plan.newMcc, newMnc: plan.newMnc });

    await this.auditLogger.log({
      action: 'plmn_migration_backup', user: 'admin',
      details: `backupId=${dnsBackup.backupId} ${plan.oldMcc}/${plan.oldMnc} -> ${plan.newMcc}/${plan.newMnc}`,
      success: true,
    });

    return { backupId: dnsBackup.backupId, configBackupDir: dnsBackup.configBackupDir, extraFiles };
  }

  // ── Phase A — write mme/smf/amf's raw plmn_id fields (zero restarts, pure
  // file writes — safe to fully reverse from backup), THEN delegate DNS (5gc +
  // epc zones) to the proven DnsMigrationUseCase, which now sees the new PLMN
  // since it re-reads mme.yaml fresh. Writing plmn_id here rather than "bundled
  // into Phase B/C" (as first sketched) is deliberate: DnsMigrationUseCase's own
  // computeMigrationPlan() derives sgcDomain/epcDomain by reading mme.yaml at
  // call time, so the rewrite MUST land before that read happens or Phase A
  // would generate zones for the OLD PLMN. The actual service restarts for
  // mme/amf/smf still happen at their normal Phase B/C point — one restart per
  // NF, not two. ──────────────────────────────────────────────────────────────

  async applyPhaseA(plan: PlmnMigrationPlan): Promise<PhaseResult> {
    const details: string[] = [];
    try {
      const mmeConfig = await this.configRepo.loadMme();
      const mmeRaw = mmeConfig.rawYaml;
      if (mmeRaw?.mme) {
        mmeRaw.mme.gummei = this.replacePlmnId(mmeRaw.mme.gummei, plan.newMcc, plan.newMnc);
        mmeRaw.mme.tai = this.replacePlmnId(mmeRaw.mme.tai, plan.newMcc, plan.newMnc);
        await this.configRepo.saveMme(mmeConfig);
        details.push(`Rewrote mme.yaml: gummei/tai plmn_id -> ${plan.newMcc}/${plan.newMnc}`);
      }

      const amfConfig = await this.configRepo.loadAmf();
      const amfRaw = amfConfig.rawYaml;
      if (amfRaw?.amf) {
        amfRaw.amf.guami = this.replacePlmnId(amfRaw.amf.guami, plan.newMcc, plan.newMnc);
        amfRaw.amf.tai = this.replacePlmnId(amfRaw.amf.tai, plan.newMcc, plan.newMnc);
        amfRaw.amf.plmn_support = this.replacePlmnId(amfRaw.amf.plmn_support, plan.newMcc, plan.newMnc);
        await this.configRepo.saveAmf(amfConfig);
        details.push(`Rewrote amf.yaml: guami/tai/plmn_support plmn_id -> ${plan.newMcc}/${plan.newMnc}`);
      }

      // SMF's plmn_id is optional (info[].tai[].plmn_id) — only present if the
      // operator previously configured per-TAI slice selection. Update in place
      // if found, add nothing if absent (per the decided default: no separate
      // manual-step branch for this).
      const smfConfig = await this.configRepo.loadSmf();
      const smfRaw = smfConfig.rawYaml;
      let smfPlmnUpdated = false;
      for (const infoEntry of (smfRaw?.smf?.info ?? [])) {
        for (const taiEntry of (infoEntry?.tai ?? [])) {
          if (taiEntry?.plmn_id) {
            taiEntry.plmn_id.mcc = plan.newMcc;
            taiEntry.plmn_id.mnc = plan.newMnc;
            smfPlmnUpdated = true;
          }
        }
      }
      if (smfPlmnUpdated) {
        await this.configRepo.saveSmf(smfConfig);
        details.push(`Rewrote smf.yaml: info[].tai[].plmn_id -> ${plan.newMcc}/${plan.newMnc}`);
      } else {
        details.push('smf.yaml has no info[].tai[].plmn_id block configured — left untouched (nothing to migrate)');
      }

      // Bug found live (2026-07-23): nrf.yaml's own nrf.serving.plmn_id list — the
      // PLMN(s) NRF will accept NF registrations/discovery for — was never touched
      // by this wizard at all, on any prior migration. Found stuck on a stale value
      // (311/435) that matched neither the pre- nor post-migration PLMN, meaning
      // it had already been silently wrong across at least one earlier migration
      // before this one. Same replacePlmnId() shape as everywhere else — nrf.serving
      // is an array of {plmn_id: {mcc, mnc}} entries, identical to amf.plmn_support.
      const nrfConfig = await this.configRepo.loadNrf();
      const nrfRaw = nrfConfig.rawYaml;
      if (nrfRaw?.nrf) {
        nrfRaw.nrf.serving = this.replacePlmnId(nrfRaw.nrf.serving, plan.newMcc, plan.newMnc);
        await this.configRepo.saveNrf(nrfConfig);
        details.push(`Rewrote nrf.yaml: serving plmn_id -> ${plan.newMcc}/${plan.newMnc}`);
      }

      // SEPP's `serving` list names the home PLMN(s) it relays inbound N32
      // requests for; an entry left on the old PLMN drops every request from
      // the roaming peer. Unlike the lists above it can legitimately carry
      // several home PLMNs, so only entries equal to the OLD PLMN are moved —
      // collapsing the list to one entry would drop the others. Usually
      // absent (the stock sepp1.yaml has none), in which case nothing is
      // written.
      const migrationState = await this.readMigrationState();
      const fromMcc = migrationState?.oldMcc ?? plan.oldMcc;
      const fromMnc = migrationState?.oldMnc ?? plan.oldMnc;
      const seppConfig = await this.configRepo.loadSepp1().catch(() => null);
      let seppMoved = 0;
      for (const entry of (seppConfig?.rawYaml?.sepp?.serving ?? [])) {
        if (entry?.plmn_id && entry.plmn_id.mcc === fromMcc && entry.plmn_id.mnc === fromMnc) {
          entry.plmn_id.mcc = plan.newMcc;
          entry.plmn_id.mnc = plan.newMnc;
          seppMoved++;
        }
      }
      const seppAdded = ensureSeppServesHomePlmn(seppConfig?.rawYaml?.sepp, plan.newMcc, plan.newMnc);
      if (seppConfig && (seppAdded || (seppMoved > 0 && (fromMcc !== plan.newMcc || fromMnc !== plan.newMnc)))) {
        await this.configRepo.saveSepp1(seppConfig);
        if (seppMoved > 0) details.push(`Rewrote sepp1.yaml: ${seppMoved} serving plmn_id entr${seppMoved === 1 ? 'y' : 'ies'} ${fromMcc}/${fromMnc} -> ${plan.newMcc}/${plan.newMnc}`);
        if (seppAdded) details.push(`sepp1.yaml had a roaming peer but no serving PLMN: added ${plan.newMcc}/${plan.newMnc}`);
      }

      const dnsPlan = await this.dnsMigrationUseCase.computeMigrationPlan();
      const dnsResult = await this.dnsMigrationUseCase.applyPhaseA(dnsPlan);
      details.push(...dnsResult.details);
      if (!dnsResult.success) throw new Error(dnsResult.error ?? 'DNS phase A failed');

      await this.auditLogger.log({ action: 'plmn_migration_phase_a', user: 'admin', details: details.join('; '), success: true });
      return { phase: 'A', success: true, details };
    } catch (err) {
      const error = String(err);
      this.logger.error({ err: error }, 'plmn-migration: Phase A failed');
      await this.auditLogger.log({ action: 'plmn_migration_phase_a', user: 'admin', details: error, success: false });
      return { phase: 'A', success: false, details, error };
    }
  }

  // ── Phase B — EPC/Diameter mesh (freeDiameter Identity/Realm/ConnectPeer for
  // mme/hss/pcrf/smf), reusing DnsMigrationUseCase's proven applyPhaseB verbatim.
  // Restarting mme/smf here also picks up Phase A's already-written plmn_id —
  // one restart, not two. ────────────────────────────────────────────────────

  async applyPhaseB(_plan: PlmnMigrationPlan): Promise<PhaseResult> {
    const details: string[] = [];
    try {
      const dnsPlan = await this.dnsMigrationUseCase.computeMigrationPlan();
      const dnsResult = await this.dnsMigrationUseCase.applyPhaseB(dnsPlan);
      details.push(...dnsResult.details);
      if (!dnsResult.success) throw new Error(dnsResult.error ?? 'DNS phase B failed');

      await this.auditLogger.log({ action: 'plmn_migration_phase_b', user: 'admin', details: details.join('; '), success: true });
      return { phase: 'B', success: true, details };
    } catch (err) {
      const error = String(err);
      this.logger.error({ err: error }, 'plmn-migration: Phase B failed');
      await this.auditLogger.log({ action: 'plmn_migration_phase_b', user: 'admin', details: error, success: false });
      return { phase: 'B', success: false, details, error };
    }
  }

  // ── Phase C — 5GC SBI mesh (advertise/client-uri for 11 NFs), reusing
  // DnsMigrationUseCase's proven applyPhaseC verbatim. Restarting AMF here also
  // picks up Phase A's already-written guami/tai/plmn_support. ────────────────

  async applyPhaseC(_plan: PlmnMigrationPlan): Promise<PhaseResult> {
    const details: string[] = [];
    try {
      const dnsPlan = await this.dnsMigrationUseCase.computeMigrationPlan();
      // The superseded PLMN's zones stay serving past Phase C here: the
      // application modules (IMS, VoWiFi, SecGW ...) only move in Phase D.
      const dnsResult = await this.dnsMigrationUseCase.applyPhaseC(dnsPlan, { deferZoneCleanup: true });
      details.push(...dnsResult.details);
      if (!dnsResult.success) throw new Error(dnsResult.error ?? 'DNS phase C failed');

      await this.auditLogger.log({ action: 'plmn_migration_phase_c', user: 'admin', details: details.join('; '), success: true });
      return { phase: 'C', success: true, details };
    } catch (err) {
      const error = String(err);
      this.logger.error({ err: error }, 'plmn-migration: Phase C failed');
      await this.auditLogger.log({ action: 'plmn_migration_phase_c', user: 'admin', details: error, success: false });
      return { phase: 'C', success: false, details, error };
    }
  }

  // ── Phase D — Application layer, strict order: IMS -> SMS -> 2G GSM ->
  // VectorCore SMSC -> VoWiFi -> SecGW. Each module is independently
  // skippable-with-a-note if not installed, not an error that blocks the rest.
  // Reads the OLD PLMN from the state file written at backup time, since
  // mme.yaml no longer has it by this point.
  //
  // A module that FAILS no longer stops the modules after it, and no longer
  // hides either: every failure is collected, the remaining modules still
  // run (they do not depend on each other's success, only on Phases A-C),
  // and the phase reports success:false naming each one. ───────────────────

  async applyPhaseD(plan: PlmnMigrationPlan): Promise<PhaseResult> {
    const details: string[] = [];
    const failures: string[] = [];
    // One module's step. A throw is recorded against that module and the
    // phase carries on to the next.
    const step = async (label: string, fn: () => Promise<void>): Promise<void> => {
      try {
        await fn();
      } catch (err) {
        const msg = `${label} FAILED: ${err instanceof Error ? err.message : String(err)}`;
        details.push(msg);
        failures.push(msg);
      }
    };
    // configureSms()/configureVowifi() write config but leave their daemons
    // running on the old identity, so Phase D restarts them itself. A failed
    // restart used to be swallowed (`.catch(() => {})`) — the daemon then
    // kept presenting the OLD PLMN while the phase reported success.
    const restartAll = async (units: string[]): Promise<void> => {
      const failed: string[] = [];
      for (const unit of units) {
        const r = await this.hostExecutor.restartService(unit)
          .catch((err: unknown) => ({ exitCode: 1, stderr: String(err), stdout: '' }));
        if (r.exitCode !== 0) failed.push(`${unit} (${r.stderr.trim() || `exit ${r.exitCode}`})`);
      }
      if (failed.length > 0) throw new Error(`restart failed: ${failed.join(', ')}`);
    };

    try {
      const migrationState = await this.readMigrationState();
      const oldMcc = migrationState?.oldMcc ?? plan.oldMcc;
      const oldMnc = migrationState?.oldMnc ?? plan.oldMnc;

      // 1. IMS — safe to run any time, its own /configure-equivalent takes an
      // explicit mcc/mnc override and cleans up its own previous domain via
      // .ims-config.json's own persisted state (already fixed to cover a
      // primary-domain change, not just additionalPlmns removal).
      const imsConfig = readCurrentImsConfig();
      if (imsConfig) {
        await step('IMS', async () => {
          const { imsDomain } = await configureIms({ ...imsConfig, mcc: plan.newMcc, mnc: plan.newMnc });
          details.push(`IMS reconfigured: ${imsDomain}`);
        });
      } else {
        details.push('IMS not configured on this host — skipped');
      }

      // 2. SMS — has no override; always re-reads mme.yaml, so must run after
      // Phase A/B have already landed the new plmn_id. previousMcc/previousMnc
      // clean up the stale sgsap map entry for the old PLMN.
      //
      // configureSms() only restarts open5gs-mmed — it writes fresh
      // osmo-stp/hlr/msc.cfg to disk but never restarts those daemons
      // themselves (that's normally a separate manual "Start" click). Found
      // live (2026-07-19): the same gap on VoWiFi's side left osmo-epdg
      // running with its stale in-memory identity, presenting the OLD PLMN's
      // Origin-Host in its S6b CER and failing GTP-C session setup with
      // ELECTION_LOST — restart explicitly here so Phase D actually takes
      // effect, not just writes new files that nothing reads until later.
      const smsConfig = readCurrentSmsConfig();
      if (smsConfig) {
        await step('SMS', async () => {
          const { mcc, mnc, tac } = await configureSms({ ...smsConfig, previousMcc: oldMcc, previousMnc: oldMnc });
          await restartAll(['osmo-stp', 'osmo-hlr', 'osmo-msc']);
          details.push(`SMS reconfigured: mcc=${mcc} mnc=${mnc} tac=${tac} (osmo-stp/hlr/msc restarted)`);
        });
      } else {
        details.push('SMS not configured on this host — skipped');
      }

      // 3. 2G GSM — osmo-bsc.cfg carries `network country code` / `mobile
      // network code`, which every BTS broadcasts. Found live on a fresh host:
      // the SMS step above moved osmo-msc to the new PLMN and osmo-bsc kept the
      // old one, so a real BTS would have broadcast a PLMN the MSC no longer
      // serves. configureGsm() re-reads mme.yaml (new by now), regenerates its
      // own configs and restarts osmo-mgw/osmo-bsc (re-applying BTS locks).
      if (isGsmInstalled() && (await getGsmStaleness()).configured) {
        await step('2G GSM', async () => {
          await configureGsm({});
          details.push(`2G GSM reconfigured: osmo-bsc.cfg network code -> ${plan.newMcc}/${plan.newMnc} (osmo-mgw/osmo-bsc restarted)`);
        });
      } else {
        details.push('2G GSM not configured on this host — skipped');
      }

      // 4. VectorCore SMSC — smsc.yaml's fqdn/local_fqdn/local_realm are built
      // from the IMS domain, which step 1 just moved; configureVectorcoreSmsc()
      // reads it back from IMS's own state. Found live: without this the SMSC
      // kept `smsc.ims.mnc070.mcc999...` after IMS was on the new domain.
      if (isVectorcoreSmscConfigured()) {
        await step('VectorCore SMSC', async () => {
          const r = await configureVectorcoreSmsc();
          if (!r.success) throw new Error(r.error ?? 'Configure failed');
          details.push(`VectorCore SMSC reconfigured: realm ${r.imsDomain ?? '(unknown)'}`);
        });
      } else {
        details.push('VectorCore SMSC not configured on this host — skipped');
      }

      // 5. VoWiFi — derives its S6b realm from smf.conf's freeDiameter Identity
      // (already updated by Phase B) and its pub-zone domain from mme.yaml
      // (already updated by Phase A) — both internally, no override needed.
      // previousPubDomain cleans up the stale mnc/mcc.pub BIND zone.
      const vowifiState = loadVowifiState();
      if (vowifiState.installStatus === 'complete' && vowifiState.configured &&
          vowifiState.epdgIp && vowifiState.epdgInterfaceMode && vowifiState.aaaListenIp) {
        const { epdgIp, aaaListenIp, epdgInterfaceMode } = vowifiState;
        await step('VoWiFi', async () => {
          try {
            const result = await configureVowifi({
              epdgIp,
              aaaListenIp,
              interfaceMode: epdgInterfaceMode,
              // Derived from the PERSISTED old mcc/mnc (migrationState), not
              // plan.oldPubDomain — computeMigrationPlan() always re-reads
              // mme.yaml fresh, which by Phase D already has the NEW plmn_id
              // (written back in Phase A), so a freshly-recomputed plan's own
              // oldMcc/oldMnc would already equal newMcc/newMnc and silently
              // skip this cleanup (found live during 2026-07-19 verification —
              // the stale zone was left behind on the very first test run).
              previousPubDomain: (oldMcc !== plan.newMcc || oldMnc !== plan.newMnc)
                ? derivePubEpdgDomain(oldMcc, oldMnc) : undefined,
            });
            // configureVowifi() writes fresh epdg.yaml/aaa.config but never restarts
            // vowifi-vectorcore-epdg/vowifi-vectorcore-aaa themselves (same gap as SMS
            // above, and the same bug class the manual /start route already fixed for
            // itself) — without this, the running ePDG/AAA processes keep presenting
            // the OLD PLMN's identity to SMF/HSS, which their Diameter peers reject.
            await restartAll(['vowifi-vectorcore-aaa', 'vowifi-vectorcore-epdg']);
            details.push(`VoWiFi reconfigured: aaaFqdn=${result.aaaFqdn} dnsConfigured=${result.dnsConfigured} (vowifi-vectorcore-epdg/aaa restarted)`);
          } catch (err) {
            throw new Error(err instanceof VowifiConfigureError ? err.message : String(err instanceof Error ? err.message : err));
          }
        });
      } else {
        details.push('VoWiFi not installed/configured on this host — skipped');
      }

      // 6. SecGW — its IKE identity and server certificate name are
      // `secgw.<EPC realm>`, derived from the PLMN at Configure time.
      await step('SecGW', () => this.migrateSecgw(oldMcc, oldMnc, plan, details));

      // Every module has now moved, so the old PLMN's 5gc/epc zones — kept
      // serving since Phase A so nothing lost resolution mid-migration — have
      // nothing left to serve. Kept when a module failed: it may still hold an
      // old name, and a re-run of Phase D removes them once it succeeds.
      if (failures.length === 0) {
        details.push(...await this.dnsMigrationUseCase.removeSupersededZones());
      } else {
        const pending = await this.dnsMigrationUseCase.pendingSupersededZones();
        if (pending.length > 0) details.push(`Kept previous zone(s) ${pending.join(', ')} serving because a module did not migrate — re-run Phase D to remove them`);
      }

      const ok = failures.length === 0;
      await this.auditLogger.log({ action: 'plmn_migration_phase_d', user: 'admin', details: details.join('; '), success: ok });
      return ok
        ? { phase: 'D', success: true, details }
        : { phase: 'D', success: false, details, error: `${failures.length} module(s) did not migrate: ${failures.join('; ')}` };
    } catch (err) {
      const error = String(err);
      this.logger.error({ err: error }, 'plmn-migration: Phase D failed');
      await this.auditLogger.log({ action: 'plmn_migration_phase_d', user: 'admin', details: error, success: false });
      return { phase: 'D', success: false, details, error };
    }
  }

  /**
   * Moves the SecGW identity with the PLMN, but only when it is the one
   * Configure derived from the OLD PLMN.
   *
   * configureSecgw() names the gateway `secgw.<EPC realm>` and issues the
   * server certificate for that name, so after a migration it would otherwise
   * keep presenting `secgw.epc.<old plmn>` (found live on a fresh host). A
   * value that is neither the old nor the new default was not produced by
   * this NMS, so it is left alone with a warning rather than overwritten.
   *
   * What is regenerated, and what deliberately is not: configureSecgw()
   * re-issues only the SERVER certificate (its script re-issues exactly when
   * the certificate no longer covers the name) and creates the CA only if it
   * is missing, so the CA and every per-radio client certificate survive —
   * those are installed on radios and cannot be recreated from here. The
   * per-radio swanctl files carry the gateway identity (`id = ...`), so they
   * are rewritten from state and reloaded, as a restore does.
   */
  private async migrateSecgw(oldMcc: string, oldMnc: string, plan: PlmnMigrationPlan, details: string[]): Promise<void> {
    const state = loadSecgwState();
    if (!state.configured || !state.gatewayIp || !state.poolCidr) {
      details.push('SecGW not configured on this host — skipped');
      return;
    }
    const oldDefault = `secgw.${deriveEpcDomain(oldMcc, oldMnc)}`;
    const newDefault = `secgw.${deriveEpcDomain(plan.newMcc, plan.newMnc)}`;
    if (state.gatewayFqdn === newDefault) {
      details.push(`SecGW identity already ${newDefault} — nothing to move`);
      return;
    }
    if (state.gatewayFqdn !== oldDefault) {
      details.push(`WARNING: SecGW identity ${state.gatewayFqdn ?? '(none)'} is not the default derived from the old PLMN (${oldDefault}) — left unchanged; re-run Configure on the Security Gateway page if it should follow the new PLMN`);
      return;
    }

    const r = await configureSecgw({
      gatewayIp: state.gatewayIp,
      interfaceMode: state.interfaceMode ?? 'dummy',
      poolCidr: state.poolCidr,
    });
    if (!r.success) throw new Error(r.error ?? 'Configure failed');

    const after = loadSecgwState();
    const radios = after.radios.filter(radio => radio.status !== 'revoked');
    for (const radio of radios) writeRadioConfFile(radio, after);
    if (radios.length > 0) {
      const load = await this.hostExecutor.executeCommand('swanctl', ['--load-all'], 15000);
      if (load.exitCode !== 0) throw new Error(`swanctl --load-all failed: ${load.stderr.trim() || `exit ${load.exitCode}`}`);
    }
    details.push(`SecGW identity moved: ${oldDefault} -> ${r.gatewayFqdn ?? newDefault}; server certificate re-issued for the new name (CA and per-radio certificates unchanged); ${radios.length} radio tunnel config(s) rewritten`);
    if (radios.length > 0) {
      details.push(`WARNING: ${radios.length} SecGW radio(s) may pin the old gateway identity ${oldDefault} (a Nokia radio always does, as its peer IKE identity) — update each radio to ${r.gatewayFqdn ?? newDefault}`);
    }
  }

  // ── Phase E — verification only, no writes. ──────────────────────────────

  async applyPhaseE(plan: PlmnMigrationPlan): Promise<PhaseResult> {
    const details: string[] = [];
    let consistent = true;
    try {
      const allConfigs = await this.configRepo.loadAll();
      const expectedEpcDomain = deriveEpcDomain(plan.newMcc, plan.newMnc);

      // General cross-service checks (NRF/PFCP/slice/topology + the PLMN
      // cross-check extended in cross-service-validator.ts for this feature).
      const validation = new CrossServiceValidator().validate(allConfigs);
      for (const issue of validation.allIssues) {
        details.push(`[${issue.severity}] ${issue.field}: ${issue.message}`);
        if (issue.severity === 'error') consistent = false;
      }

      // Every PLMN-bearing list Phase A rewrites, from the one declaration in
      // plmnBearingLists() -- so this can no longer check a subset of what was
      // written. Compared as STRINGS: mcc/mnc width is significant (70 and 070
      // are different networks), and loadRaw() recovers them from the raw text
      // as strings for exactly that reason.
      for (const list of this.plmnBearingLists(allConfigs)) {
        if (!list.present) {
          details.push(`${list.label}: skipped (NF not configured)`);
          continue;
        }
        if (list.entries.length === 0) {
          // An absent optional list is fine; an absent required one is not,
          // and reporting it as OK is what let a half-migration pass.
          details.push(`${list.label}: ${list.required ? 'MISSING' : 'none configured'}`);
          if (list.required) consistent = false;
          continue;
        }
        const ok = list.entries.every(e => e.plmn_id?.mcc === plan.newMcc && e.plmn_id?.mnc === plan.newMnc);
        details.push(`${list.label}: ${ok ? 'OK' : 'MISMATCH'}`);
        if (!ok) consistent = false;
      }

      // Zones kept for the superseded PLMN: expected to be gone once Phase D
      // has succeeded. Reported, not failed — serving an extra zone breaks
      // nothing, and removing it is Phase D's job, not a verifier's.
      const pendingZones = await this.dnsMigrationUseCase.pendingSupersededZones().catch(() => [] as string[]);
      if (pendingZones.length > 0) {
        details.push(`Previous PLMN zone(s) still served: ${pendingZones.join(', ')} — removed when Phase D completes without a failed module`);
      }

      // SEPP serving: may hold several home PLMNs, so the check is "none left
      // on the old PLMN" rather than "all equal the new one".
      const migState = await this.readMigrationState();
      const seppServing = allConfigs.sepp1?.rawYaml?.sepp?.serving ?? [];
      if (migState?.oldMcc && migState.oldMnc && seppServing.length > 0 &&
          (migState.oldMcc !== plan.newMcc || migState.oldMnc !== plan.newMnc)) {
        const stale = seppServing.some(e => e.plmn_id?.mcc === migState.oldMcc && e.plmn_id?.mnc === migState.oldMnc);
        details.push(`sepp1.yaml serving plmn_id: ${stale ? 'MISMATCH (still lists the old PLMN)' : 'OK'}`);
        if (stale) consistent = false;
      }

      // freeDiameter Identity for the EPC mesh — the real source of truth for
      // mme/hss/pcrf/smf's PLMN, since none of their yaml schemas carry it directly.
      for (const svc of ['mme', 'hss', 'pcrf', 'smf'] as const) {
        try {
          const raw = await this.hostExecutor.readFile(`/proc/1/root/etc/freeDiameter/${svc}.conf`);
          const identity = raw.match(/^Identity\s*=\s*"([^"]+)"/m)?.[1] ?? '';
          const ok = identity.endsWith(expectedEpcDomain);
          details.push(`${svc}.conf Identity: ${identity || '(none)'} ${ok ? '[OK]' : '[MISMATCH]'}`);
          if (!ok) consistent = false;
        } catch {
          details.push(`${svc}.conf: not found`);
        }
      }

      // IMS/VoWiFi — subscriber-adjacent modules, checked directly against their
      // own persisted state rather than AllConfigs (they're not part of the
      // 17-NF config schema).
      const imsConfig = readCurrentImsConfig();
      if (imsConfig) {
        const imsOk = imsConfig.mcc === plan.newMcc && imsConfig.mnc === plan.newMnc;
        details.push(`IMS config: mcc=${imsConfig.mcc} mnc=${imsConfig.mnc} ${imsOk ? '[OK]' : '[MISMATCH]'}`);
        if (!imsOk) consistent = false;
      }
      const vowifiState = loadVowifiState();
      if (vowifiState.configured && vowifiState.aaaFqdn) {
        const vowifiOk = vowifiState.aaaFqdn.endsWith(expectedEpcDomain);
        details.push(`VoWiFi aaaFqdn: ${vowifiState.aaaFqdn} ${vowifiOk ? '[OK]' : '[MISMATCH]'}`);
        if (!vowifiOk) consistent = false;
      }

      // The modules Phase D moves beyond IMS/VoWiFi. Each is checked only when
      // it is configured on this host, against what it actually runs with.
      for (const check of await this.optionalModuleChecks(plan)) {
        details.push(`${check.label}: ${check.value} ${check.ok ? '[OK]' : '[MISMATCH]'}`);
        if (!check.ok) consistent = false;
      }

      for (const svc of ['mme', 'hss', 'pcrf', 'amf', 'smf'] as const) {
        const unit = SERVICE_UNIT_MAP[svc];
        const active = await this.hostExecutor.isServiceActive(unit);
        details.push(`${unit}: ${active ? 'active' : 'INACTIVE'}`);
        if (!active) consistent = false;
      }

      await this.auditLogger.log({ action: 'plmn_migration_verify', user: 'admin', details: details.join('; '), success: consistent });
      return { phase: 'E', success: consistent, details, error: consistent ? undefined : 'One or more services report a PLMN mismatch or are inactive — see details' };
    } catch (err) {
      const error = String(err);
      this.logger.error({ err: error }, 'plmn-migration: Phase E failed');
      await this.auditLogger.log({ action: 'plmn_migration_verify', user: 'admin', details: error, success: false });
      return { phase: 'E', success: false, details, error };
    }
  }

  /**
   * Phase E's checks for 2G GSM, VectorCore SMSC, SecGW and SigScale OCS —
   * every module found still on 999/70 after a "successful" migration of a
   * fresh host. A module that is not configured yields no check at all.
   */
  private async optionalModuleChecks(plan: PlmnMigrationPlan): Promise<Array<{ label: string; value: string; ok: boolean }>> {
    const checks: Array<{ label: string; value: string; ok: boolean }> = [];

    if (isGsmInstalled()) {
      try {
        const raw = await this.hostExecutor.readFile('/proc/1/root/etc/osmocom/osmo-bsc.cfg');
        const mcc = raw.match(/^\s*network country code\s+(\d+)/m)?.[1] ?? '';
        const mnc = raw.match(/^\s*mobile network code\s+(\d+)/m)?.[1] ?? '';
        checks.push({
          label: 'osmo-bsc.cfg network code', value: `${mcc || '?'}/${mnc || '?'}`,
          ok: mcc === plan.newMcc && mnc === plan.newMnc,
        });
      } catch {
        // Installed but never configured: no osmo-bsc.cfg, nothing broadcast.
      }
    }

    if (isVectorcoreSmscConfigured()) {
      const domain = readVectorcoreSmscImsDomain() ?? '';
      checks.push({ label: 'VectorCore SMSC realm', value: domain || '(none)', ok: domain === deriveImsDomain(plan.newMcc, plan.newMnc) });
    }

    const secgw = loadSecgwState();
    if (secgw.configured && secgw.gatewayFqdn) {
      // Only an NMS-derived identity is expected to follow the PLMN; Phase D
      // leaves anything else alone, so Phase E does not fail it either.
      const derived = /^secgw\.epc\.mnc\d{3}\.mcc\d{3}\.3gppnetwork\.org$/.test(secgw.gatewayFqdn);
      if (derived) {
        checks.push({
          label: 'SecGW identity', value: secgw.gatewayFqdn,
          ok: secgw.gatewayFqdn === `secgw.${deriveEpcDomain(plan.newMcc, plan.newMnc)}`,
        });
      }
    }

    // OCS follows SMF's Diameter realm, not the PLMN directly (Phase B's
    // re-align); a drift means its running identity and SMF disagree.
    const drift = ocsIdentityDrift();
    if (drift) checks.push({ label: 'SigScale OCS identity', value: `${drift.from}, SMF expects ${drift.to}`, ok: false });

    return checks;
  }

  // ── Rollback — mirrors DnsMigrationUseCase.rollbackMigration, plus restoring
  // IMS/VoWiFi's own module state files and restarting their services too (the
  // DNS-only rollback never had to touch those). ──────────────────────────────

  async rollbackMigration(backupId: string): Promise<PhaseResult> {
    const details: string[] = [];
    try {
      const dnsResult = await this.dnsMigrationUseCase.rollbackMigration(backupId);
      details.push(...dnsResult.details);
      if (!dnsResult.success) throw new Error(dnsResult.error ?? 'DNS/core rollback failed');

      const backupDir = `/etc/open5gs/backups/dns-migration/${backupId}`;
      const imsBackup = `${backupDir}/.ims-config.json`;
      const vowifiBackup = `${backupDir}/.vowifi-state.json`;

      let imsRestored = false;
      if (await this.hostExecutor.fileExists(imsBackup)) {
        await this.hostExecutor.copyFile(imsBackup, IMS_STATE_FILE);
        details.push('Restored .ims-config.json');
        imsRestored = true;
      }
      let vowifiRestored = false;
      if (await this.hostExecutor.fileExists(vowifiBackup)) {
        await this.hostExecutor.copyFile(vowifiBackup, VOWIFI_STATE_FILE);
        details.push('Restored .vowifi-state.json');
        vowifiRestored = true;
      }

      // The rolled-back state files describe the OLD config — re-run each
      // module's own configure so its live Kamailio/PyHSS/osmo-epdg/BIND config
      // actually matches what the JSON now (again) says, rather than leaving
      // stale on-disk config from the migration attempt.
      if (imsRestored) {
        const imsConfig = readCurrentImsConfig();
        if (imsConfig) {
          const { imsDomain } = await configureIms(imsConfig);
          details.push(`IMS reconfigured from rolled-back state: ${imsDomain}`);
        }
      }
      const smsConfig = readCurrentSmsConfig();
      if (smsConfig) {
        const { mcc, mnc } = await configureSms(smsConfig);
        details.push(`SMS reconfigured from rolled-back state: mcc=${mcc} mnc=${mnc}`);
      }
      if (vowifiRestored) {
        const vowifiState = loadVowifiState();
        if (vowifiState.installStatus === 'complete' && vowifiState.configured &&
            vowifiState.epdgIp && vowifiState.epdgInterfaceMode && vowifiState.aaaListenIp) {
          const result = await configureVowifi({
            epdgIp: vowifiState.epdgIp, aaaListenIp: vowifiState.aaaListenIp,
            interfaceMode: vowifiState.epdgInterfaceMode,
          });
          details.push(`VoWiFi reconfigured from rolled-back state: aaaFqdn=${result.aaaFqdn}`);
        }
      }

      await this.hostExecutor.createDirectory(BACKUP_ROOT).catch(() => {});
      await this.hostExecutor.writeFile(STATE_FILE, JSON.stringify({}, null, 2)).catch(() => {});

      await this.auditLogger.log({ action: 'plmn_migration_rollback', user: 'admin', details: details.join('; '), success: true });
      return { phase: 'plan', success: true, details };
    } catch (err) {
      const error = String(err);
      this.logger.error({ err: error }, 'plmn-migration: rollback failed');
      await this.auditLogger.log({ action: 'plmn_migration_rollback', user: 'admin', details: error, success: false });
      return { phase: 'plan', success: false, details, error };
    }
  }
}
