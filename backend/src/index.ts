import { CellBroadcastUseCase } from './application/use-cases/cell-broadcast';
import { createCellBroadcastRouters } from './interfaces/rest/cell-broadcast-controller';
import { createImsAudioLookup } from './application/use-cases/ue-ims-audio';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import { WebSocketServer } from 'ws';
import pino from 'pino';
import { loadAppConfig } from './config';
import { LocalHostExecutor } from './infrastructure/system/local-host-executor';
import { YamlConfigRepository } from './infrastructure/yaml/yaml-config-repository';
import { MongoSubscriberRepository } from './infrastructure/mongodb/mongo-subscriber-repository';
import { FileAuditLogger } from './infrastructure/logging/file-audit-logger';
import { WssBroadcaster } from './infrastructure/websocket/wss-broadcaster';
import { LoadConfigUseCase } from './application/use-cases/load-config';
import { ConfigMapper } from './application/use-cases/config-mapper';
import { ValidateConfigUseCase } from './application/use-cases/validate-config';
import { ApplyConfigUseCase } from './application/use-cases/apply-config';
import { MmeMobilitySupportUseCase } from './application/use-cases/mme-mobility-support';
import { HighAvailabilityUseCase } from './application/use-cases/high-availability';
import { createHighAvailabilityRouter } from './interfaces/rest/high-availability-controller';
import { createEasycoreRouter, easycoreAutoMigrateDeps } from './interfaces/rest/easycore-controller';
import { EasycoreAutoMigrator } from './application/use-cases/easycore/easycore-auto-migrate';
import { buildMmeDupReleaseAccessBearersPatchScript } from './application/use-cases/mme-dup-release-access-bearers-patch';
import { ServiceMonitorUseCase } from './application/use-cases/service-monitor';
import { SubscriberManagementUseCase } from './application/use-cases/subscriber-management';
import { TopologyUseCase } from './application/use-cases/topology';
import { BackupRestoreUseCase } from './application/use-cases/backup-restore';
import { FreshHostBootstrapUseCase } from './application/use-cases/fresh-host-bootstrap-usecase';
import { AutoconfigOrchestrator } from './application/use-cases/autoconfig/autoconfig-orchestrator';
import { createAutoconfigRouter } from './interfaces/rest/autoconfig-controller';
import { BackupRestartUseCase } from './application/use-cases/backup-restart-usecase';
import { FullRestoreOrchestratorUseCase } from './application/use-cases/full-restore-orchestrator-usecase';
import { DnsMigrationUseCase } from './application/use-cases/dns-migration-usecase';
import { PlmnMigrationUseCase } from './application/use-cases/plmn-migration-usecase';
import { PcapUseCase } from './application/use-cases/pcap';
import { RestoreDefaultsUseCase } from './application/use-cases/restore-defaults';
import { AutoConfigUseCase } from './application/use-cases/auto-config';
import { LogStreamingUseCase } from './application/use-cases/log-streaming';
import { DockerLogStreamingUseCase } from './application/use-cases/docker-log-streaming';
import { DockerLogExecutor } from './infrastructure/docker/docker-log-executor';
import { LogStreamHandler } from './infrastructure/websocket/log-stream-handler';
import { SqliteAuthRepository, createLucia } from './infrastructure/auth/sqlite-auth-repository';
import { seedAdminUser } from './infrastructure/auth/seed-admin';
import { AuthLoginUseCase } from './application/use-cases/auth-login';
import { AuthLogoutUseCase } from './application/use-cases/auth-logout';
import { createAuthRouter } from './interfaces/rest/auth-controller';
import { createAuthMiddleware } from './interfaces/rest/middleware/auth-middleware';
import { UserManagementUseCase } from './application/use-cases/user-management';
import { createUsersRouter } from './interfaces/rest/users-controller';
import { createConfigRouter } from './interfaces/rest/config-controller';
import { createSeppRouter } from './interfaces/rest/sepp-controller';
import { createBackupRouter } from './interfaces/rest/backup-controller';
import { createDnsMigrationRouter } from './interfaces/rest/dns-migration-controller';
import { createPlmnMigrationRouter } from './interfaces/rest/plmn-migration-controller';
import { createUeDiagnosticsRouter } from './interfaces/rest/ue-diagnostics-controller';
import { UeDiagnosticsUseCase } from './application/use-cases/ue-diagnostics';
import { createPcapRouter } from './interfaces/rest/pcap-controller';
import { EsimGeneratorUseCase } from './application/use-cases/esim-generator';
import { createEsimRouter } from './interfaces/rest/esim-controller';
import { createFemtoRouter } from './interfaces/rest/femto-controller';
import { createRfPlanningRouter } from './interfaces/rest/rf-planning-controller';
import { createRfSimulationRouter } from './interfaces/rest/rf-simulation-controller';
import { createRfPlanningProjectsRouter } from './interfaces/rest/rf-planning-projects-controller';
import { createApnProfileRouter } from './interfaces/rest/apn-profile-controller';
import { createRfPlanningReportsRouter } from './interfaces/rest/rf-planning-reports-controller';
import { MongoRfPlanningProjectRepository } from './infrastructure/mongodb/mongo-rf-project-repository';
import { MongoApnProfileRepository } from './infrastructure/mongodb/mongo-apn-profile-repository';
import { ApnProfileUseCase } from './application/use-cases/apn-profile-usecase';
import { createAutoConfigRouter } from './interfaces/rest/auto-config-controller';
import { createServiceRouter } from './interfaces/rest/service-controller';
import { createSubscriberRouter } from './interfaces/rest/subscriber-controller';
import { createAuditRouter } from './interfaces/rest/audit-controller';
import { createTunRouter } from './interfaces/rest/tun-controller';
import { TunManagementUseCase } from './application/use-cases/tun-management';
import { FramedRoutingReconcileService } from './application/use-cases/framed-routing-reconcile-service';
import { createInterfaceRouter } from './interfaces/rest/interface-controller';
import { GetInterfaceStatus } from './application/use-cases/interface-status/get-interface-status';
import { GtpBandwidthMonitor } from './application/use-cases/interface-status/gtp-bandwidth';
import { ImsCallStatsMonitor } from './application/use-cases/ims/call-stats-monitor';
import { createImsSmsMetricsRegistry } from './application/use-cases/ims/ims-sms-metrics';
import { SgsSmsMetricsMonitor } from './application/use-cases/sms/sgs-sms-metrics-monitor';
import { createSgsSmsMetricsRegistry } from './application/use-cases/sms/sgs-sms-metrics';
import { KamailioStatsMonitor } from './application/use-cases/ims/kamailio-stats-monitor';
import { createImsKamailioMetricsRegistry } from './application/use-cases/ims/ims-kamailio-metrics';
import { RtpengineStatsMonitor } from './application/use-cases/ims/rtpengine-stats-monitor';
import { createImsRtpengineMetricsRegistry } from './application/use-cases/ims/ims-rtpengine-metrics';
import { IpsecSaCleanup } from './application/use-cases/ims/ipsec-sa-cleanup';
import { PyhssDiameterGuard } from './application/use-cases/ims/pyhss-diameter-guard';
import { CdrSyncMonitor } from './application/use-cases/cdr/cdr-sync-monitor';
import {
  applyGtpuSocketBuffers, applyUeDataPlaneTuning, applyNfMemoryPolicy,
} from './application/use-cases/host-tuning';
import { ensureUePoolReturnPath } from './application/use-cases/ue-return-path';
import { ensureUpfTunDevices } from './application/use-cases/ue-tun-persistence';
import { ensureHostAptLockWait } from './infrastructure/system/host-apt-lock';
import { ensureHostArping } from './infrastructure/network/secondary-address';
import { checkMongoBootGate, installMongoBootGate } from './application/use-cases/mongo-boot-gate';
import { OcsReservationGuard } from './application/use-cases/ocs/ocs-reservation-guard';
import { EigrpHealthGuard } from './application/use-cases/frr/eigrp-health-guard';
import { createOcsReservationGuardMetricsRegistry } from './application/use-cases/ocs/ocs-reservation-guard-metrics';
import { OcsStatsMonitor } from './application/use-cases/ocs/ocs-stats-monitor';
import { createOcsMetricsRegistry } from './application/use-cases/ocs/ocs-metrics';
import { AsteriskStatsMonitor } from './application/use-cases/asterisk/asterisk-stats-monitor';
import { createAsteriskMetricsRegistry } from './application/use-cases/asterisk/asterisk-metrics';
import { CdrMetricsMonitor } from './application/use-cases/cdr/cdr-metrics-monitor';
import { createCdrMetricsRegistry } from './application/use-cases/cdr/cdr-metrics';
import { ensureCdrIndexes } from './application/use-cases/cdr/cdr-store';
import { createCdrRouter, readCdrSettings } from './interfaces/rest/cdr-controller';
import { HepCollector } from './application/use-cases/sip-trace/hep-collector';
import { ensureSipTraceIndexes } from './application/use-cases/sip-trace/sip-trace-store';
import { createSipTraceRouter, readSipTraceSettings } from './interfaces/rest/sip-trace-controller';
import { CallDebugSessionManager } from './application/use-cases/sip-trace/call-debug-session';
import { ensureCallDebugIndexes } from './application/use-cases/sip-trace/call-debug-store';
import { ActiveSessionsUseCase } from './application/use-cases/active-sessions';
import { SuciManagementUseCase } from './application/use-cases/suci-management';
import { SyncSDUseCase } from './application/use-cases/sync-sd-usecase';
import { AutoAssignIPsUseCase } from './application/use-cases/auto-assign-ips-usecase';
import { SyncPrometheusConfigUseCase } from './application/use-cases/sync-prometheus-config';
import { SyncGenieacsProvisionsUseCase } from './application/use-cases/sync-genieacs-provisions';
import { refreshStaleLandCoverTiles } from './domain/rf/landcover-provider';
import { createSuciRouter } from './interfaces/rest/suci-controller';
import { createDockerRouter } from './interfaces/rest/docker-controller';
import { SqliteRadioTagRepository } from './infrastructure/auth/sqlite-radio-tag-repository';
import { createRadioTagsRouter } from './interfaces/rest/radio-tags-controller';
import { SqliteRadioBlockRepository } from './infrastructure/auth/sqlite-radio-block-repository';
import { RadioBlockService } from './application/use-cases/ran/radio-block-service';
import { createRadioBlockRouter } from './interfaces/rest/radio-block-controller';
import { SqliteGnbBlockRepository } from './infrastructure/auth/sqlite-gnb-block-repository';
import { GnbBlockService } from './application/use-cases/ran/gnb-block-service';
import { createGnbBlockRouter } from './interfaces/rest/gnb-block-controller';
import { SqliteHnbBlockRepository } from './infrastructure/auth/sqlite-hnb-block-repository';
import { HnbBlockService } from './application/use-cases/ran/hnb-block-service';
import { createHnbBlockRouter } from './interfaces/rest/hnb-block-controller';
import { createQciHwTestRouter } from './interfaces/rest/qci-hw-test-controller';
import { SqliteUeBlockRepository } from './infrastructure/auth/sqlite-ue-block-repository';
import { UeBlockService } from './application/use-cases/ran/ue-block-service';
import { createUeBlockRouter } from './interfaces/rest/ue-block-controller';
import { UeDeregisterUseCase } from './application/use-cases/ran/ue-deregister';
import { createUeDeregisterRouter } from './interfaces/rest/ue-deregister-controller';
import { createLogDownloadRouter } from './interfaces/rest/log-download-controller';
import { createGenieacsRouter } from './interfaces/rest/genieacs-controller';
import { createChronyRouter } from './interfaces/rest/chrony-controller';
import { createSyslogRouter } from './interfaces/rest/syslog-controller';
import { createDhcpRouter } from './interfaces/rest/dhcp-controller';
import { createSpeedtestRouter } from './interfaces/rest/speedtest-controller';
import { createIpPlanRouter } from './interfaces/rest/ip-plan-controller';
import { IpPlanApplyUseCase } from './application/use-cases/ip-plan-apply-usecase';
import { createFrrRouter } from './interfaces/rest/frr-controller';
import { createFrrSourceBuildRouter } from './interfaces/rest/frr-source-build-controller';
import { createKamailioSourceBuildRouter } from './interfaces/rest/kamailio-source-build-controller';
import { createRtpengineSourceBuildRouter } from './interfaces/rest/rtpengine-source-build-controller';
import { createSmsRouter } from './interfaces/rest/sms-controller';
import { createGsmRouter } from './interfaces/rest/gsm-controller';
import { createMmsRouter, MmsMsisdnMapRefresher } from './interfaces/rest/mms-controller';
import { createVectorcoreSmscRouter } from './interfaces/rest/vectorcore-smsc-controller';
import { createImsRouter, readCurrentImsConfig, getSmsDeliveryMode, getSipTracingEnabled, setSipTracingEnabled } from './interfaces/rest/ims-controller';
import { createVowifiRouter } from './interfaces/rest/vowifi-controller';
import { createSecgwRouter } from './interfaces/rest/secgw-controller';
import { createSwuEmulatorRouter } from './interfaces/rest/swu-emulator-controller';
import { createPstnRouter, readPstnState } from './interfaces/rest/pstn-controller';
import { createAsterisk2gRouter } from './interfaces/rest/asterisk-2g-controller';
import { createHnbgwRouter, loadHnbgwState } from './interfaces/rest/hnbgw-controller';
import { createOcsRouter } from './interfaces/rest/ocs-controller';
import { realignOcsAfterRealmChange } from './application/use-cases/ocs/ocs-realm-realign';
import { createChargingPlansRouter } from './interfaces/rest/charging-plans-controller';
import { createBindRouter } from './interfaces/rest/bind-controller';
import { createValidationRouter } from './interfaces/rest/validation-controller';
import { createVolteValidationRouter } from './interfaces/rest/volte-validation-controller';
import { ImsTestNumberManager, createImsTestNumberRouter } from './interfaces/rest/ims-test-number-controller';
import { createVowifiValidationRouter } from './interfaces/rest/vowifi-validation-controller';
import { createQciValidationRouter } from './interfaces/rest/qci-validation-controller';
import { spawn } from 'child_process';
import { createSasRouter } from './interfaces/rest/sas-controller';
import { createSercommNRRouter } from './interfaces/rest/sercomm-nr-controller';
import { createSubscriberGroupsRouter } from './interfaces/rest/subscriber-groups-controller';
import { SubscriberIpAccounting } from './application/use-cases/traffic-history/subscriber-ip-accounting';
import { createTrafficMetricsRegistry } from './application/use-cases/traffic-history/prometheus-metrics';
import { createTrafficHistoryRouter } from './interfaces/rest/traffic-history-controller';
import * as promClient from 'prom-client';
import { TwampMonitor } from './application/use-cases/twamp/twamp-monitor';
import { TwampReflectorMonitor } from './application/use-cases/twamp/twamp-reflector-monitor';
import { createTwampMetricsRegistry } from './application/use-cases/twamp/twamp-metrics';
import { createGsmMetricsRegistry } from './application/use-cases/gsm/gsm-metrics';
import { createGsm2gTrafficMetricsRegistry } from './application/use-cases/gsm/gsm2g-traffic-metrics';
import { RadioSessionCache } from './application/use-cases/traffic-history/radio-session-cache';
import { createRadioInfoMetricsRegistry } from './application/use-cases/traffic-history/radio-info-metrics';
import { createTwampRouter } from './interfaces/rest/twamp-controller';
import { createModulesRouter } from './interfaces/rest/modules-controller';
import { ModuleFixAllUseCase } from './application/use-cases/module-fixall-usecase';
import { BaicellsUeCountsUseCase } from './application/use-cases/baicells-ue-counts';
import { createRadioSignalRouter } from './interfaces/rest/radio-signal-controller';
import { createSnmpRouter } from './interfaces/rest/snmp-controller';

async function main() {
  // Load configuration
  const config = loadAppConfig();

  // Initialize logger
  const logger = pino({
    level: config.logLevel,
    transport:
      process.env.NODE_ENV === 'production'
        ? undefined
        : {
            target: 'pino-pretty',
            options: {
              colorize: true,
              translateTime: 'SYS:standard',
              ignore: 'pid,hostname',
            },
          },
  });

  // Redact credentials before logging the config. This object is logged
  // wholesale at startup and the log stream is readable from the UI, so any
  // secret added to AppConfig has to be masked here too.
  logger.info(
    {
      config: {
        ...config,
        sasbenchPassword: config.sasbenchPassword ? '***' : '',
        simlesslyAccessKey: config.simlesslyAccessKey ? '***' : '',
        simlesslySecretKey: config.simlesslySecretKey ? '***' : '',
        firstRunPassword: config.firstRunPassword ? '***' : null,
      },
    },
    'Starting Open5GS NMS Backend',
  );

  // Initialize infrastructure components
  const hostExecutor = new LocalHostExecutor(logger, config.systemctlPath);
  const configRepo = new YamlConfigRepository(hostExecutor, config.configPath, logger);
  const subscriberRepo = new MongoSubscriberRepository(config.mongodbUri, logger);
  const rfPlanningProjectRepo = new MongoRfPlanningProjectRepository(config.mongodbUri, logger);
  const apnProfileRepo = new MongoApnProfileRepository(config.mongodbUri, logger);
  const auditLogger = new FileAuditLogger(config.logDir, logger);

  // Initialize audit logger
  await auditLogger.initialize();
  logger.info('Audit logger initialized');

  // Connect to MongoDB
  await subscriberRepo.connect();
  await rfPlanningProjectRepo.connect();
  await apnProfileRepo.connect();
  logger.info('MongoDB connected');

  const apnProfileUseCase = new ApnProfileUseCase(apnProfileRepo, configRepo, logger);

  // ── Traffic History ──
  // Per-subscriber nftables byte counters + a Prometheus exporter — storage,
  // retention, and rate computation are all owned by the Prometheus instance
  // already running in this stack (see prometheus-metrics.ts header comment).
  const subscriberIpAccounting = new SubscriberIpAccounting(hostExecutor, subscriberRepo, logger);
  subscriberIpAccounting.start();

  // Keeps the MM1 MSISDN header-injection proxy's UE-IP -> MSISDN map fresh
  // (see mms-controller.ts) so a new subscriber or a reassigned Framed Route
  // IP doesn't require a manual MMS Configure re-run.
  const mmsMsisdnMapRefresher = new MmsMsisdnMapRefresher(subscriberRepo, logger);
  mmsMsisdnMapRefresher.start();
  const trafficMetricsGtpMonitor = new GtpBandwidthMonitor(hostExecutor, configRepo, logger);
  const trafficMetricsRegistry = createTrafficMetricsRegistry(trafficMetricsGtpMonitor, subscriberIpAccounting);

  // TWAMP reflector testing (Nokia radios + any other configured target) —
  // background poller caches the latest result per target; both the
  // Prometheus exporter and GET /api/twamp/targets read from it.
  const twampMonitor = new TwampMonitor(subscriberRepo.getDb(), hostExecutor, logger);
  const { registry: twampMetricsRegistry, removeTargetSeries: removeTwampTargetMetrics } = createTwampMetricsRegistry(twampMonitor, hostExecutor);

  // The reverse direction — devices testing INBOUND against the reflector
  // this host optionally runs. Started unconditionally like the client-side
  // monitor above; it no-ops per tick until a reflector is actually
  // installed and configured, so there is nothing to gate it on here.
  new TwampReflectorMonitor(subscriberRepo.getDb(), hostExecutor, logger);

  // 2G UE signal — no monitor/executor dependency, reads gsm-controller.ts's
  // own module-scoped cache (getCachedGsmSignalSamples) directly.
  const gsmMetricsRegistry = createGsmMetricsRegistry();

  // ── IMS call stats ──
  // Background sampler for the Dashboard's IMS Status card — live active-call
  // count plus a durable cumulative "total calls placed" counter (S-CSCF's own
  // dialog_ng:processed stat resets on every kamailio-scscf restart, which
  // happens often; see call-stats-monitor.ts header for the accumulation scheme).
  const imsCallStatsMonitor = new ImsCallStatsMonitor(hostExecutor, logger);
  const imsSmsMetricsRegistry = createImsSmsMetricsRegistry(imsCallStatsMonitor, getSmsDeliveryMode);
  const sgsSmsMetricsMonitor = new SgsSmsMetricsMonitor(logger);
  sgsSmsMetricsMonitor.start();
  const sgsSmsMetricsRegistry = createSgsSmsMetricsRegistry(sgsSmsMetricsMonitor);
  imsCallStatsMonitor.start();

  // Kamailio (all 4 instances) + rtpengine Prometheus exporters — same
  // background-poller-feeds-a-registry shape as every other sibling above.
  const kamailioStatsMonitor = new KamailioStatsMonitor(hostExecutor, logger);
  kamailioStatsMonitor.start();
  const imsKamailioMetricsRegistry = createImsKamailioMetricsRegistry(kamailioStatsMonitor);

  const rtpengineStatsMonitor = new RtpengineStatsMonitor(() => readCurrentImsConfig()?.rtpEngineIp ?? null, logger);
  rtpengineStatsMonitor.start();
  const imsRtpengineMetricsRegistry = createImsRtpengineMetricsRegistry(rtpengineStatsMonitor);

  // Workaround for a real bug in ims_ipsec_pcscf (kamailio-ims-modules,
  // third-party, not part of this repo): its own stale-SA cleanup
  // (delete_unused_sa()) never actually finds anything to delete, so a
  // UE's old IPsec SA quadruplet survives every re-registration and piles
  // up without bound — see ipsec-sa-cleanup.ts header for the full
  // investigation. Runs unconditionally like the other pollers above;
  // it's a safe no-op on any host where IMS isn't configured.
  const ipsecSaCleanup = new IpsecSaCleanup(hostExecutor, logger);
  ipsecSaCleanup.start();

  // Mitigates a real, recurring pyhss-diameter hang (found live 2026-10-01)
  // where PyHSS's Diameter Cx peer stays I_Open while silently dropping all
  // processing — see pyhss-diameter-guard.ts header for the full
  // investigation and why its detection signal (Kamailio's own cdp:timeout
  // counter) was chosen over journal-silence/py-spy, both of which turned
  // out not to reliably distinguish "healthy idle" from "stuck" for this
  // service. Source-level hardening also now lives in diameterService.py/
  // messagingAsync.py themselves (ims-controller.ts's POST /api/ims/install),
  // but that fix is defense-in-depth, not guaranteed — this guard is the
  // actual stability backstop, same "detect the symptom, mitigate
  // operationally" shape as ocsReservationGuard above. On by default, like
  // that guard — a safe no-op on any host where IMS isn't configured.
  const pyhssDiameterGuard = new PyhssDiameterGuard(logger, auditLogger);
  pyhssDiameterGuard.start();

  // ── CDR sync ──
  // Background poller tailing Asterisk's own CDR CSVs (PSTN Gateway today;
  // Asterisk-2G once its own missing cdr-csv directory is fixed) into
  // nms_cdr — see cdr-sync-monitor.ts header. Index/retention setup runs
  // once at startup using whatever retention the operator last configured
  // (defaults to DEFAULT_CDR_RETENTION_DAYS on a fresh deployment).
  const cdrSyncMonitor = new CdrSyncMonitor(subscriberRepo.getDb(), subscriberRepo, logger);
  ensureCdrIndexes(subscriberRepo.getDb(), readCdrSettings().retentionDays)
    .catch(err => logger.warn({ err: String(err) }, 'CDR: failed to ensure indexes at startup'));
  cdrSyncMonitor.start();

  // HEP collector for SIP tracing. Started unconditionally even when tracing
  // is switched off: it is three idle loopback sockets, and having it already
  // listening means enabling tracing from the UI needs no backend restart and
  // cannot race Kamailio's first duplicated message.
  const hepCollector = new HepCollector(subscriberRepo.getDb(), logger);
  const sipTraceSettings = readSipTraceSettings();
  // Keepalive suppression is a persisted setting, so it has to be re-applied
  // to the collector at every boot -- the default is "suppress", and without
  // this an operator who deliberately turned suppression OFF would find it
  // silently back on after a backend restart.
  hepCollector.setStoreKeepalives(sipTraceSettings.storeKeepalives === true);
  ensureSipTraceIndexes(subscriberRepo.getDb(), sipTraceSettings.retentionHours)
    .catch(err => logger.warn({ err: String(err) }, 'SIP trace: index setup failed'));
  ensureCallDebugIndexes(subscriberRepo.getDb())
    .catch(err => logger.warn({ err: String(err) }, 'Call debug: index setup failed'));
  hepCollector.start().catch(err => logger.warn({ err: String(err) }, 'SIP trace: HEP collector failed to start'));

  // GTP-U socket buffer tuning. Open5GS sets SO_RCVBUF/SO_SNDBUF nowhere, so every
  // GTP-U socket inherits net.core.*mem_default and the stock 208 KB silently drops
  // uplink packets under real load — see host-tuning.ts for the full measurement.
  // Applied here, on every backend start, so an existing deployment picks it up from
  // a plain `git pull && docker compose build && docker compose up -d` without having
  // to run Apply Config. Idempotent, and it never restarts an NF by itself.
  applyGtpuSocketBuffers(hostExecutor, logger)
    .catch(err => logger.warn({ err: String(err) }, 'GTP-U buffer tuning failed'));

  // Queue depth and CPU placement for the UE data plane. Same reasoning as the
  // socket buffers above, and same class of problem: measured 25,651 downlink
  // packets dropped at ogstun's TX queue (the kernel unable to hand them to
  // upfd), and all NIC receive processing pinned to a single core because the
  // virtio device has one queue. Re-applied on every start because ogstun is
  // recreated by upfd and these are per-netdev attributes. Never restarts an NF.
  applyUeDataPlaneTuning(hostExecutor, ['ogstun', 'ogstun2'], logger)
    .catch(err => logger.warn({ err: String(err) }, 'UE data-plane tuning failed'));

  // Every UE pool needs a return path, routed or host-NAT; with neither, UEs
  // attach and no reply ever comes back. A fresh install had neither unless
  // the wizard's (default-off) NAT box was ticked. Pools the live routing
  // process advertises are left alone. See ue-return-path.ts.
  // Auto-Configuration's ARP probe runs on the host; a host not built by
  // bootstrap-fresh-host.sh may lack arping. Installing it here is what makes
  // a plain git pull + compose up leave the probe whole.
  // The apt lock wait goes first, so this install (and every later one) waits
  // for unattended-upgrades instead of failing. See host-apt-lock.ts.
  ensureHostAptLockWait()
    .then(r => { if (r !== 'present') logger.info({ aptLockWait: r }, 'Host apt lock-wait drop-in'); })
    .catch(() => undefined)
    .then(() => ensureHostArping())
    .then(r => { if (r !== 'present') logger.info({ arping: r }, 'Host arping for Auto-Configuration duplicate detection'); })
    .catch(() => undefined);
  // Each UPF session device needs an address and an UP link; EasyCore ships
  // no networkd files for them. See ue-tun-persistence.ts.
  ensureUpfTunDevices(hostExecutor, logger)
    .catch(err => logger.warn({ err: String(err) }, 'UE tun device reconcile failed'));
  ensureUePoolReturnPath(hostExecutor, logger)
    .catch(err => logger.warn({ err: String(err) }, 'UE pool return path failed'));

  // Keeps the user plane out of swap. Measured on this deployment: upfd held
  // MORE memory in swap (24,096 kB) than resident (20,956 kB) under the stock
  // vm.swappiness=60, and the UPF forwards on one thread — so a major fault on
  // a cold session-table page stalls the whole data plane for an SSD round
  // trip. Applies the policy only; it never runs a swap cycle and never
  // restarts an NF (see applyNfMemoryPolicy's own note on why).
  applyNfMemoryPolicy(hostExecutor, logger)
    .then(r => { if (r.reclaimHint) logger.warn({ hint: r.reclaimHint }, 'Swap still held by NFs'); })
    .catch(err => logger.warn({ err: String(err) }, 'NF memory policy failed'));

  // MongoDB boot-race gate. Twice on this deployment a power loss came back
  // with exactly the four DB-backed NFs (udr/pcf/hss/pcrf) stopped and the
  // other 13 healthy: they started before MongoDB was accepting connections,
  // and Open5GS exits with status 0 on a failed DB connect — so systemd
  // records Result=success, the stock Restart=on-failure never fires,
  // NRestarts stays 0, and reset-failed has nothing to reset. A permanent
  // outage from a transient condition. Installed here, on every backend
  // start, for the same reason as the tuning above: an existing deployment
  // picks it up from a plain `git pull && docker compose build && docker
  // compose up -d` without having to run anything. Idempotent and rev-gated,
  // and the check includes the per-NF drop-ins so a host whose Open5GS
  // packages were not installed yet on the first pass self-heals on the next
  // start. Never restarts an NF by itself.
  (async (): Promise<void> => {
    if (checkMongoBootGate().installed) return;
    const r = await installMongoBootGate();
    logger.info({ units: r.units, skipped: r.skipped, orderAfter: r.orderAfter },
      'Installed MongoDB boot-race gate (open5gs-mongo-ready.service)');
  })().catch(err => logger.warn({ err: String(err) }, 'MongoDB boot-race gate install failed'));

  // Periodically clears stuck Gy/Ro reservations leaked by a real,
  // still-unresolved OCS rating-engine crash (ocs_rating:charge2 on session
  // termination) — see ocs-reservation-guard.ts header and memory
  // sigscale_ocs_module_progress.md. On by default (explicit user request,
  // not gated behind a settings toggle) — a no-op on any deployment that
  // hasn't configured OCS.
  const ocsReservationGuard = new OcsReservationGuard(logger, auditLogger);
  ocsReservationGuard.start();

  // EIGRP forwarding-health guard (CLAUDE.md pattern #7). Watches the KERNEL
  // route table for the two signatures that actually drop traffic — a nexthop
  // in use with no gateway, and a required radio prefix EIGRP knows but has
  // not installed — and restarts frr to repair them. Seven confirmed
  // occurrences of this outage were each found by an operator noticing the
  // network was down, twice at around 02:30, and fixed with that same command.
  //
  // On by default, and a no-op on a deployment that doesn't run FRR (the first
  // check sees frr inactive and returns). It deliberately will not act on a
  // corrupt topology alone, nor on an eigrpd missing the crash-guard patch —
  // see the guard's own header for both reasons.
  const eigrpHealthGuard = new EigrpHealthGuard(logger, auditLogger, hostExecutor);
  eigrpHealthGuard.start();
  const ocsReservationGuardMetricsRegistry = createOcsReservationGuardMetricsRegistry(ocsReservationGuard);

  // SigScale OCS Prometheus exporter — same background-poller-feeds-a-
  // registry shape as kamailioStatsMonitor/rtpengineStatsMonitor above, but
  // reached over Erlang RPC (runOcsEval) rather than a control socket, since
  // that's the only real data path OCS exposes (its REST API is 401-gated
  // with no stored credential anywhere in this codebase). See ocs-stats-
  // monitor.ts header for the 30s-interval rationale and the real,
  // reproduced-live orphaned-process bug in runOcsEval's own nsenter helper
  // that had to be fixed before this monitor could safely poll that often.
  const ocsStatsMonitor = new OcsStatsMonitor(logger);
  ocsStatsMonitor.start();
  const ocsMetricsRegistry = createOcsMetricsRegistry(ocsStatsMonitor);

  // Asterisk (PSTN Gateway + Asterisk-2G) Prometheus exporter — same
  // background-poller-feeds-a-registry shape as the others above, reached
  // via each instance's own read-only CLI (asterisk -rx / -C ... -rx) —
  // see asterisk-stats-monitor.ts header for why AMI isn't used (a real,
  // unfixed port collision leaves Asterisk-2G's AMI permanently unable to
  // bind) and for the same nsenter-orphaned-process risk class OCS's own
  // monitor above had to be hardened against.
  const asteriskStatsMonitor = new AsteriskStatsMonitor(logger);
  asteriskStatsMonitor.start();
  const asteriskMetricsRegistry = createAsteriskMetricsRegistry(asteriskStatsMonitor);

  // CDR-derived call-volume Prometheus exporter — reads the EXISTING
  // nms_cdr collection (see cdr-sync-monitor.ts above), a genuinely new
  // pattern for this codebase (every other registry reads a live host/RPC
  // cache, this one reads a periodic Mongo aggregation). See cdr-metrics-
  // monitor.ts header for the disposition/sourceSystem filtering this data
  // needs to avoid two real, confirmed-live wrong-data traps.
  const cdrMetricsMonitor = new CdrMetricsMonitor(subscriberRepo.getDb(), logger);
  cdrMetricsMonitor.start();
  const cdrMetricsRegistry = createCdrMetricsRegistry(cdrMetricsMonitor);

  // ── SAS ──
  // The CBRS SAS is SASBench, running as its own container and owning the
  // SAS-CBSD protocol ports directly. Nothing here implements, proxies or
  // terminates TLS for that protocol; the NMS only reads SASBench's REST API.
  const sasLogger = logger.child({ module: 'sas' });

  // ── Auth setup ──
  const authRepo = new SqliteAuthRepository(config.authDbPath, logger);
  await seedAdminUser(authRepo, config.firstRunPassword, logger);
  const lucia = createLucia(authRepo.getLuciaAdapter(), config.sessionMaxAge, config.cookieSecure);
  const authLoginUseCase = new AuthLoginUseCase(authRepo, lucia, logger);
  const authLogoutUseCase = new AuthLogoutUseCase(lucia, logger);
  const userManagementUseCase = new UserManagementUseCase(authRepo, lucia, logger);
  const authMiddleware = createAuthMiddleware(lucia, logger);
  logger.info({ dbPath: config.authDbPath }, 'Auth initialised');

  const radioTagRepo = new SqliteRadioTagRepository(authRepo.getDb());
  const radioBlockRepo = new SqliteRadioBlockRepository(authRepo.getDb());
  const radioBlockService = new RadioBlockService(hostExecutor, radioBlockRepo, logger);
  radioBlockService.start();
  const gnbBlockRepo = new SqliteGnbBlockRepository(authRepo.getDb());
  const gnbBlockService = new GnbBlockService(hostExecutor, gnbBlockRepo, logger);
  gnbBlockService.start();
  const hnbBlockRepo = new SqliteHnbBlockRepository(authRepo.getDb());
  const hnbBlockService = new HnbBlockService(hostExecutor, hnbBlockRepo, logger, () => loadHnbgwState().iuhLocalPort);
  hnbBlockService.start();

  // Ensure backup directories exist
  try {
    await hostExecutor.createDirectory(config.backupPath);
    await hostExecutor.createDirectory(config.mongoBackupPath);
    logger.info({ configBackup: config.backupPath, mongoBackup: config.mongoBackupPath }, 'Backup directories initialized');
  } catch (err) {
    logger.warn({ err: String(err) }, 'Failed to create backup directories (may already exist)');
  }

  // Initialize WebSocket server
  // noServer: true — we handle the HTTP upgrade manually so we can validate the
  // Lucia session cookie before handing the socket to the log stream handler.
  const wss = new WebSocketServer({ noServer: true });
  const wsBroadcaster = new WssBroadcaster(wss, logger);
  logger.info({ wsPort: config.wsPort }, 'WebSocket server started (session-authenticated)');

  // Initialize use cases
  const loadConfigUseCase = new LoadConfigUseCase(configRepo, auditLogger, logger);
  const validateConfigUseCase = new ValidateConfigUseCase(configRepo, logger);
  const syncPrometheusUseCase = new SyncPrometheusConfigUseCase(
    config.prometheusConfigPath,
    config.prometheusUrl,
    logger,
    config.port,
  );

  // Regenerate prometheus.yml on every startup, not just on "Apply Config".
  // Migration note: an existing install upgrading straight from a version
  // that predates Traffic History would otherwise keep whatever
  // prometheus.yml an earlier "Apply Config" run last wrote — missing the
  // open5gs-nms-backend scrape job added below — until the user happened to
  // click Apply Config again. Traffic History would silently show no data
  // until then. Syncing here removes that gap entirely.
  try {
    const currentConfigs = ConfigMapper.toAllDto(await configRepo.loadAll());
    const promSyncResult = await syncPrometheusUseCase.execute(currentConfigs);
    logger.info({ result: promSyncResult }, 'Prometheus config synced on startup');
  } catch (err) {
    logger.warn({ err: String(err) }, 'Prometheus config sync on startup failed (non-fatal)');
  }

  // Regenerate GenieACS's default/inform provisions on every startup, same
  // reasoning as the Prometheus sync above — see sync-genieacs-provisions.ts
  // for the full incident writeup (GenieACS's stock provisions assumed a
  // TR-098 data model none of this deployment's radios actually use, which
  // was perpetually faulting every Inform for all Baicells radios).
  const syncGenieacsProvisionsUseCase = new SyncGenieacsProvisionsUseCase(config.genieacsNbiUrl, logger);
  const genieacsSyncResult = await syncGenieacsProvisionsUseCase.execute();
  logger.info({ result: genieacsSyncResult }, 'GenieACS provisions synced on startup');

  // Re-checks whatever ESA WorldCover land-cover tiles a previous run
  // already cached against the live S3 ETag — a no-op on a fresh install
  // (nothing cached yet) or once every cached tile is already current, and
  // never blocks startup on a network issue (see landcover-provider.ts).
  try {
    const landCoverRefreshResult = await refreshStaleLandCoverTiles(logger);
    logger.info({ result: landCoverRefreshResult }, 'Land-cover tile cache freshness check completed on startup');
  } catch (err) {
    logger.warn({ err: String(err) }, 'Land-cover tile freshness check on startup failed (non-fatal)');
  }

  const mmeMobilitySupport = new MmeMobilitySupportUseCase(hostExecutor);
  const applyConfigUseCase = new ApplyConfigUseCase(
    configRepo,
    hostExecutor,
    auditLogger,
    wsBroadcaster,
    validateConfigUseCase,
    logger,
    config.backupPath,
    syncPrometheusUseCase,
    mmeMobilitySupport,
  );
  // FIXED: Correct parameter order for ServiceMonitorUseCase
  // constructor(hostExecutor, wsBroadcaster, auditLogger, logger)
  const serviceMonitorUseCase = new ServiceMonitorUseCase(
    hostExecutor,
    wsBroadcaster,
    auditLogger,
    logger,
  );
  const tunUseCase = new TunManagementUseCase(hostExecutor, logger, configRepo);
  const subscriberManagementUseCase = new SubscriberManagementUseCase(
    subscriberRepo,
    auditLogger,
    logger,
    tunUseCase,
    configRepo,
    subscriberRepo.getDb(),
  );
  const topologyUseCase = new TopologyUseCase(configRepo, logger);
  const framedRoutingReconcileService = new FramedRoutingReconcileService(
    subscriberRepo, tunUseCase, configRepo, logger,
  );
  framedRoutingReconcileService.start();
  const backupRestoreUseCase = new BackupRestoreUseCase(
    hostExecutor,
    configRepo,
    logger,
    config.backupPath,
    config.mongoBackupPath,
  );
  const restoreDefaultsUseCase = new RestoreDefaultsUseCase(
    hostExecutor,
    configRepo,
    auditLogger,
    logger,
    config.backupPath,
  );
  const dnsMigrationUseCase = new DnsMigrationUseCase(
    hostExecutor,
    configRepo,
    auditLogger,
    logger,
    realignOcsAfterRealmChange,
  );
  const plmnMigrationUseCase = new PlmnMigrationUseCase(
    hostExecutor,
    configRepo,
    dnsMigrationUseCase,
    auditLogger,
    logger,
  );
  const moduleFixAllUseCase = new ModuleFixAllUseCase(
    subscriberRepo,
    hostExecutor,
    config.mongodbUri,
    logger,
    auditLogger,
  );
  const freshHostBootstrapUseCase = new FreshHostBootstrapUseCase(logger, auditLogger);
  const backupRestartUseCase = new BackupRestartUseCase(
    hostExecutor,
    subscriberRepo,
    config.mongodbUri,
    logger,
    auditLogger,
    subscriberRepo.getDb(),
  );
  const fullRestoreOrchestratorUseCase = new FullRestoreOrchestratorUseCase(
    freshHostBootstrapUseCase,
    backupRestoreUseCase,
    backupRestartUseCase,
    logger,
  );
  const pcapUseCase = new PcapUseCase(hostExecutor, configRepo, logger);

  // Call Debug sessions: a SIP trace scoped to two numbers, paired with a real
  // packet capture of the same call. Dependencies are injected as functions
  // rather than imported inside the manager -- pcap.ts already statically
  // imports ims-controller/sms-controller/vowifi-controller, so a manager that
  // imported those AND was imported back by pcap.ts would be a genuine
  // load-time cycle (CLAUDE.md pattern #16's rule).
  const callDebugManager = new CallDebugSessionManager(
    subscriberRepo.getDb(),
    hepCollector,
    pcapUseCase,
    {
      imsAddresses: () => {
        const ims = readCurrentImsConfig();
        return ims
          ? { pcscfIp: ims.pcscfIp, icscfIp: ims.icscfIp, scscfIp: ims.scscfIp, rtpEngineIp: ims.rtpEngineIp }
          : {};
      },
      asteriskAddress: () => readPstnState()?.asteriskIp,
      externalTrunk: () => {
        const t = readPstnState()?.externalTrunk;
        return t?.enabled ? { providerHost: t.providerHost, bindIp: t.bindIp } : undefined;
      },
      tracingEnabled: () => getSipTracingEnabled(),
      setTracingEnabled: async (on: boolean) => {
        const r = await setSipTracingEnabled(on);
        return { needsConfigure: r.needsConfigure, instances: r.instances };
      },
    },
    logger,
  );
  // A session's scope filter lives in memory while setSipTracingEnabled()
  // persists tracing ON to the host IMS state, so a restart mid-session would
  // otherwise resume with tracing on and nothing scoping it.
  callDebugManager.reconcile().catch(err => logger.warn({ err: String(err) }, 'Call debug: reconcile failed'));
  const esimGeneratorUseCase = new EsimGeneratorUseCase(
    config.simlesslyAccessKey,
    config.simlesslySecretKey,
    logger,
  );
  const autoConfigUseCase = new AutoConfigUseCase(
    hostExecutor,
    configRepo,
    auditLogger,
    logger,
    config.backupPath,
  );
  const ipPlanApplyUseCase = new IpPlanApplyUseCase(
    configRepo,
    autoConfigUseCase,
    subscriberRepo,
    hostExecutor,
    config.mongodbUri,
    logger,
    auditLogger,
  );
  // Auto-Configuration (env-driven): allocates an operator-declared address
  // range, binds it on the single L2 interface, pushes it into every module's
  // config and migrates the core onto FQDNs. Drives ipPlanApplyUseCase and
  // freshHostBootstrapUseCase rather than duplicating either.
  const autoconfigOrchestrator = new AutoconfigOrchestrator(
    ipPlanApplyUseCase,
    freshHostBootstrapUseCase,
    dnsMigrationUseCase,
    subscriberRepo,
    hostExecutor,
    config.mongodbUri,
    logger,
    auditLogger,
  );
  const logStreamingUseCase = new LogStreamingUseCase(hostExecutor, logger);
  const dockerLogExecutor = new DockerLogExecutor(logger);
  const dockerLogStreamingUseCase = new DockerLogStreamingUseCase(dockerLogExecutor, logger);
  const activeSessionsUseCase = new ActiveSessionsUseCase(
    hostExecutor,
    configRepo,
    subscriberRepo,
    logger,
  );
  // Traffic History unification (2G+4G+5G, radio + RAN-type filters) —
  // radioSessionCache wraps activeSessionsUseCase's own existing 4G/5G
  // radio-attribution logic on a dedicated poll loop (collect() must never
  // call it directly, same reasoning as every other cache-backed registry
  // here). radio-info's own registry also reads gsm-controller.ts's 2G GPRS
  // traffic cache directly (module-level, no extra instance needed).
  const radioSessionCache = new RadioSessionCache(activeSessionsUseCase, logger);
  radioSessionCache.start();
  const gsm2gTrafficMetricsRegistry = createGsm2gTrafficMetricsRegistry();
  const radioInfoMetricsRegistry = createRadioInfoMetricsRegistry(radioSessionCache, ip => radioTagRepo.getAll()[ip]);
  const baicellsUeCounts = new BaicellsUeCountsUseCase(
    config.genieacsNbiUrl,
    hostExecutor,
    configRepo,
    logger,
  );
  const suciManagementUseCase = new SuciManagementUseCase(
    hostExecutor,
    configRepo,
    logger,
  );
  const syncSDUseCase = new SyncSDUseCase(
    configRepo,
    subscriberRepo,
    logger,
  );
  const autoAssignIPsUseCase = new AutoAssignIPsUseCase(
    subscriberRepo,
    configRepo,
    logger,
    apnProfileRepo,
  );

  // Initialize log streaming WebSocket handler
  const logStreamHandler = new LogStreamHandler(
    logStreamingUseCase,
    dockerLogStreamingUseCase,
    logger,
  );
  // The wss itself handles connections — the authenticated upgrade
  // is wired onto the HTTP server after app.listen() below.
  logger.info('Log streaming handler initialized');

  // Start service monitoring
  serviceMonitorUseCase.startPolling(5000);
  logger.info('Service monitoring started');

  // Create Express app
  const app = express();

  // Trust the nginx reverse proxy — required for express-rate-limit to
  // correctly identify client IPs from X-Forwarded-For headers
  app.set('trust proxy', 1);

  // Middleware
  app.use(helmet());
  app.use(cors());
  app.use(compression());
  app.use(express.json({ limit: '10mb' }));

  // Health check (public — no auth)
  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      wsConnections: wsBroadcaster.getConnectionCount(),
    });
  });

  // Traffic History Prometheus exporter (public, unauthenticated — scraped
  // directly by the host-networked Prometheus container, same trust model as
  // each NF's own :9090/metrics endpoint). Deliberately outside /api so it's
  // never caught by the auth middleware below.
  // Registry.merge() throws synchronously on a metric-NAME collision across
  // registries (confirmed against prom-client's own registry.js) — caught
  // below into a bare 500, which means a future name collision in any one
  // of these would take the other two's metrics down too, not just its
  // own. Each registry's own file uses a distinct name prefix
  // (open5gs_gtp_/open5gs_subscriber_, open5gs_twamp_, open5gs_gsm2g_,
  // open5gs_ims_kamailio_/open5gs_ims_rtpengine_, open5gs_ocs_,
  // open5gs_asterisk_, open5gs_cdr_, open5gs_radio_info) — keep it that way
  // when adding a new gauge anywhere. open5gs_radio_info's own label names
  // deliberately avoid `generation`/`instance`/`nf`/`job` — those collide
  // with labels Prometheus itself attaches at scrape time to every metric
  // on this job (see radio-info-metrics.ts's own header comment).
  app.get('/metrics', async (_req, res) => {
    try {
      const merged = promClient.Registry.merge([trafficMetricsRegistry, twampMetricsRegistry, gsmMetricsRegistry, imsKamailioMetricsRegistry, imsRtpengineMetricsRegistry, ocsMetricsRegistry, ocsReservationGuardMetricsRegistry, asteriskMetricsRegistry, cdrMetricsRegistry, gsm2gTrafficMetricsRegistry, radioInfoMetricsRegistry, imsSmsMetricsRegistry, sgsSmsMetricsRegistry]);
      res.set('Content-Type', merged.contentType);
      res.send(await merged.metrics());
    } catch (err) {
      logger.error({ err: String(err) }, 'Failed to render /metrics');
      res.status(500).send('');
    }
  });

  // Auth routes (public — login endpoint must be reachable before auth)
  app.use('/api/auth', createAuthRouter(authLoginUseCase, authLogoutUseCase, logger, authMiddleware));

  // ── Auth middleware ── all routes below this line are protected
  const cellBroadcastRouters = createCellBroadcastRouters(new CellBroadcastUseCase(authRepo.getDb(), hostExecutor, configRepo), auditLogger);
  app.use('/api/cell-broadcast/v1', cellBroadcastRouters.external);
  app.use('/api', authMiddleware);
  app.use('/api/cell-broadcast', cellBroadcastRouters.admin);
  app.use('/api/high-availability', createHighAvailabilityRouter(new HighAvailabilityUseCase(authRepo.getDb(), hostExecutor, configRepo), auditLogger));

  // API Routes — GET routes open to all authenticated users.
  //
  // requireAdmin is applied PER ROUTE inside each controller, not here: a
  // router-level guard would also block the GETs that authenticated viewers
  // are meant to reach. This comment used to say the opposite, describing a
  // design that was replaced -- and index.ts still imported requireAdmin
  // without using it. Because the guard is per route across sixty-odd files
  // it holds only if whoever adds a route remembers, so
  // write-route-admin-guard.test.ts holds the whole set and its exemptions.
  app.use('/api/users', createUsersRouter(userManagementUseCase, logger));
  app.use('/api/config', createConfigRouter(loadConfigUseCase, validateConfigUseCase, applyConfigUseCase, topologyUseCase, serviceMonitorUseCase, syncSDUseCase, logger, mmeMobilitySupport));
  app.use('/api/sepp', createSeppRouter(hostExecutor, auditLogger, logger));
  app.use('/api/services', createServiceRouter(serviceMonitorUseCase, logger));
  app.use('/api/subscribers', createSubscriberRouter(subscriberManagementUseCase, autoAssignIPsUseCase, logger));
  app.use('/api/audit', createAuditRouter(auditLogger, logger));
  app.use('/api/backup', createBackupRouter(backupRestoreUseCase, restoreDefaultsUseCase, logger, fullRestoreOrchestratorUseCase, backupRestartUseCase));
  app.use('/api/dns-migration', createDnsMigrationRouter(dnsMigrationUseCase));
  app.use('/api/plmn-migration', createPlmnMigrationRouter(plmnMigrationUseCase));
  app.use('/api/pcap', createPcapRouter(pcapUseCase, auditLogger, logger));
  app.use('/api/ue-diagnostics', createUeDiagnosticsRouter(new UeDiagnosticsUseCase(pcapUseCase, activeSessionsUseCase, subscriberRepo, hostExecutor, createImsAudioLookup(subscriberRepo.getDb())), auditLogger));
  app.use('/api/esim', createEsimRouter(esimGeneratorUseCase, auditLogger, logger));
  app.use('/api/femto', createFemtoRouter(logger));
  app.use('/api/rf-planning', createRfPlanningRouter(logger));
  // Simulate-driven workflow: ray tracing, radio quality, coverage gaps,
  // azimuth optimisation, site ranking and measurement validation.
  app.use('/api/rf-planning', createRfSimulationRouter(logger));
  app.use('/api/rf-planning/projects', createRfPlanningProjectsRouter(rfPlanningProjectRepo, logger));
  app.use('/api/rf-planning/projects', createRfPlanningReportsRouter(rfPlanningProjectRepo, logger));
  app.use('/api/apn-profiles', createApnProfileRouter(apnProfileUseCase, logger, auditLogger));
  app.use('/api/femto/nr', createSercommNRRouter(config.genieacsNbiUrl, logger, auditLogger, config.backupPath));
  app.use('/api/auto-config', createAutoConfigRouter(autoConfigUseCase));
  app.use('/api/autoconfig', createAutoconfigRouter(autoconfigOrchestrator, logger));
  app.use('/api/tun-interfaces', createTunRouter(tunUseCase, logger));

  app.use('/api/interface-status', createInterfaceRouter(hostExecutor, logger, activeSessionsUseCase, configRepo, baicellsUeCounts));
  app.use('/api/suci', createSuciRouter(suciManagementUseCase, logger));
  app.use('/api/radio-tags', createRadioTagsRouter(radioTagRepo, logger));
  // Separate instance from interface-controller.ts's own — this lightweight use case has
  // no state worth sharing, and it avoids threading a pre-built instance through that
  // router's constructor just for this.
  const getInterfaceStatusForBlock = new GetInterfaceStatus(hostExecutor, logger, activeSessionsUseCase, configRepo, baicellsUeCounts);
  app.use('/api/radio-block', createRadioBlockRouter(radioBlockService, getInterfaceStatusForBlock, auditLogger, logger));
  app.use('/api/gnb-block', createGnbBlockRouter(gnbBlockService, getInterfaceStatusForBlock, auditLogger, logger));
  app.use('/api/hnb-block', createHnbBlockRouter(hnbBlockService, auditLogger, logger));
  const ueBlockRepo = new SqliteUeBlockRepository(authRepo.getDb());
  const ueBlockService = new UeBlockService(hostExecutor, ueBlockRepo, getInterfaceStatusForBlock, logger);
  ueBlockService.start();
  app.use('/api/ue-block', createUeBlockRouter(ueBlockService, auditLogger, logger));
  // Bounce (force re-attach) — deliberately its own namespace, not under
  // /api/ue-block: it installs no block. See the controller's own comment.
  app.use('/api/ue', createUeDeregisterRouter(
    new UeDeregisterUseCase(activeSessionsUseCase, logger), auditLogger, logger));
  app.use('/api/docker', createDockerRouter(dockerLogStreamingUseCase, logger));
  app.use('/api/logs', createLogDownloadRouter(hostExecutor, config, logger));
  app.use('/api/genieacs', createGenieacsRouter(config.genieacsNbiUrl, logger, auditLogger, config.backupPath, baicellsUeCounts));
  app.use('/api/chrony',   createChronyRouter(logger, auditLogger));
  app.use('/api/syslog',   createSyslogRouter(logger, auditLogger));
  app.use('/api/dhcp',     createDhcpRouter(logger, auditLogger));
  app.use('/api/speedtest', createSpeedtestRouter(logger, auditLogger));
  app.use('/api/ip-plan',  createIpPlanRouter(logger, auditLogger, configRepo, ipPlanApplyUseCase));
  app.use('/api/frr/source-build', createFrrSourceBuildRouter(logger, auditLogger));
  app.use('/api/kamailio/source-build', createKamailioSourceBuildRouter(logger, auditLogger));
  app.use('/api/rtpengine/source-build', createRtpengineSourceBuildRouter(logger, auditLogger));
  app.use('/api/frr',      createFrrRouter(logger, auditLogger));
  app.use('/api/sms',        createSmsRouter(subscriberRepo, logger, auditLogger));
  app.use('/api/gsm',        createGsmRouter(subscriberRepo, logger, auditLogger));
  app.use('/api/mms',        createMmsRouter(subscriberRepo, logger, auditLogger));
  app.use('/api/vectorcore-smsc', createVectorcoreSmscRouter(logger, auditLogger));
  app.use('/api/ims',        createImsRouter(subscriberRepo, logger, auditLogger, imsCallStatsMonitor));
  app.use('/api/vowifi',     createVowifiRouter(logger, auditLogger));
  // The automatic legacy -> EasyCore migration. Created here so its status
  // route works from the first request; STARTED after app.listen() below.
  // The cutover waits for the startup MME patcher (which can copy an upstream
  // binary over /usr/bin/open5gs-mmed) to finish first.
  let mmePatchSettled: () => void = () => {};
  const mmePatchDone = new Promise<void>(resolve => { mmePatchSettled = resolve; });
  const easycoreMigrator = new EasycoreAutoMigrator(
    easycoreAutoMigrateDeps(hostExecutor, { coreStackEnv: process.env.CORE_STACK, beforeCutover: () => mmePatchDone }),
    logger.child({ task: 'easycore-auto-migrate' }),
  );
  app.use('/api/easycore',   createEasycoreRouter(logger, auditLogger, easycoreMigrator));
  app.use('/api/secgw',      createSecgwRouter(logger, auditLogger));
  app.use('/api/pstn',       createPstnRouter(subscriberRepo, config.mongodbUri, logger, auditLogger, hostExecutor));
  app.use('/api/asterisk-2g', createAsterisk2gRouter(subscriberRepo, config.mongodbUri, logger, auditLogger));
  app.use('/api/hnbgw',      createHnbgwRouter(logger, auditLogger));
  app.use('/api/ocs',        createOcsRouter(subscriberRepo, subscriberRepo.getDb(), logger, auditLogger));
  app.use('/api/charging-plans', createChargingPlansRouter(subscriberRepo, subscriberRepo.getDb(), logger, auditLogger));
  app.use('/api/cdr',        createCdrRouter(subscriberRepo.getDb(), logger, auditLogger, cdrSyncMonitor));
  app.use('/api/sip-trace', createSipTraceRouter(subscriberRepo.getDb(), hepCollector, logger, auditLogger, callDebugManager));
  app.use('/api/swu-emulator', createSwuEmulatorRouter(subscriberRepo, logger, auditLogger));
  app.use('/api/bind', createBindRouter(logger, auditLogger));
  app.use('/api/validation/volte', createVolteValidationRouter(logger, auditLogger));
  const imsTestNumberManager = new ImsTestNumberManager(logger);
  app.use('/api/validation/ims-test-numbers', createImsTestNumberRouter(imsTestNumberManager, auditLogger));
  await imsTestNumberManager.reconcile().catch((err) => logger.warn({ err: String(err) }, 'ims-test-number: reconcile failed at startup'));
  app.use('/api/validation/qci-hw-test', createQciHwTestRouter(getInterfaceStatusForBlock, imsTestNumberManager, auditLogger, logger));
  app.use('/api/validation/vowifi', createVowifiValidationRouter(subscriberRepo, logger, auditLogger));
  app.use('/api/validation/qci', createQciValidationRouter(subscriberRepo, logger, auditLogger));
  app.use('/api/validation', createValidationRouter(subscriberRepo, logger));
  app.use('/api/subscriber-groups', createSubscriberGroupsRouter(subscriberRepo.getDb(), logger));
  app.use('/api/traffic-history', createTrafficHistoryRouter(config.prometheusUrl, subscriberRepo, logger));
  app.use('/api/twamp', createTwampRouter(subscriberRepo.getDb(), hostExecutor, twampMonitor, logger, auditLogger, removeTwampTargetMetrics));
  app.use('/api/modules', createModulesRouter(moduleFixAllUseCase, logger));
  app.use('/api/radio-signal', createRadioSignalRouter(authRepo.getDb(), subscriberRepo, activeSessionsUseCase, logger));
  app.use('/api/snmp', createSnmpRouter(activeSessionsUseCase, hostExecutor, configRepo, auditLogger, logger));

  // SAS — a read-only view of SASBench for the SAS page and the dashboard
  // card, including which EasySASBench revision is pinned and whether upstream
  // has moved past it. Radios never touch this: they talk to EasySASBench
  // directly. POST /update (admin) records a new pin in .env and rebuilds only
  // the sasbench container.
  app.use('/api/sas', createSasRouter({
    apiUrl: config.sasbenchApiUrl,
    uiPort: config.sasbenchUiPort,
    user: config.sasbenchUser,
    password: config.sasbenchPassword,
    dir: config.sasbenchDir,
    context: config.sasbenchContext,
    releaseContext: config.sasbenchReleaseContext,
  }, sasLogger, hostExecutor, auditLogger));

  // Error handler
  app.use(
    (
      err: Error,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      logger.error({ err }, 'Unhandled error');
      // A streaming endpoint has already sent its headers (CLAUDE.md pattern
      // #5: every module's /install chunks apt-get output), and calling
      // res.status() after that throws ERR_HTTP_HEADERS_SENT from inside this
      // very handler. Express would then fall back to its default handler and
      // destroy the socket, so the client's symptom would be a dropped
      // connection and the real error would be buried under a second one.
      // Ending the response is all that is left to do, and the error is
      // already logged above.
      if (res.headersSent) {
        res.end();
        return;
      }
      res.status(500).json({
        success: false,
        error: 'Internal server error',
      });
    },
  );

  // Start HTTP server
  const httpServer = app.listen(config.port, () => {
    logger.info({ port: config.port }, 'HTTP server started');
  });

  // Fire-and-forget: build+install the MME duplicate-release-access-bearers
  // patch (see mme-dup-release-access-bearers-patch.ts for the full root
  // cause) on every backend startup. MME is a core, always-on NF — not an
  // optional module with its own Install button — so this is the one place
  // guaranteed to run on both a fresh install (first boot) and an existing
  // deployment (its next backend restart, already this project's standard
  // "redeploy backend" step) without requiring a manual trigger anywhere in
  // the UI. Non-blocking: never delays HTTP readiness. The script itself is
  // idempotent (marker-file short-circuit), so every startup after the
  // first is an instant no-op.
  {
    const mmePatchLogger = logger.child({ task: 'mme-dup-release-access-bearers-patch' });
    mmePatchLogger.info('Checking Open5GS MME duplicate-release-access-bearers patch');
    const child = spawn('nsenter', ['-t', '1', '-m', '-u', '-i', '-p', '--',
      'bash', '-c', buildMmeDupReleaseAccessBearersPatchScript()], { stdio: ['ignore', 'pipe', 'pipe'] });
    const logLine = (line: string) => { if (line.trim()) mmePatchLogger.info(line.trim()); };
    let stdoutBuf = '';
    child.stdout.on('data', (d: Buffer) => {
      stdoutBuf += d.toString();
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() ?? '';
      lines.forEach(logLine);
    });
    let stderrBuf = '';
    child.stderr.on('data', (d: Buffer) => {
      stderrBuf += d.toString();
      const lines = stderrBuf.split('\n');
      stderrBuf = lines.pop() ?? '';
      lines.forEach(logLine);
    });
    child.on('close', (code) => {
      mmePatchSettled();
      if (stdoutBuf.trim()) logLine(stdoutBuf);
      if (stderrBuf.trim()) logLine(stderrBuf);
      if (code === 0) {
        mmePatchLogger.info('MME patch check complete');
      } else {
        mmePatchLogger.warn({ exitCode: code }, 'MME patch check exited non-zero — see log lines above, will retry on next backend restart');
      }
    });
    child.on('error', (err) => {
      mmePatchSettled();
      mmePatchLogger.warn({ err: String(err) }, 'Failed to spawn MME patch check');
    });
  }

  // Auto-Configuration (env-driven), fire-and-forget after listen().
  //
  // Deliberately NOT awaited before the server is reachable: on a host that
  // has to build Open5GS and Kamailio from source this run takes well over an
  // hour, and blocking startup would leave the NMS unreachable -- and showing
  // no progress at all -- for that whole time. Starting it here means
  // GET /api/autoconfig/status answers from the first second.
  //
  // A no-op unless AUTOCONFIG_ENABLED=true, and idempotent after that: the
  // manifest pins the allocation, so a later `docker compose up` re-binds the
  // same addresses rather than probing and re-allocating different ones.
  {
    const started = autoconfigOrchestrator.start('autoconfig-startup');
    if (started.started) {
      logger.info('Auto-Configuration: run started (track it at GET /api/autoconfig/status)');
    } else {
      logger.info({ reason: started.reason }, 'Auto-Configuration: not starting');
    }
  }

  // Automatic legacy -> EasyCore migration, fire-and-forget after listen().
  //
  // An NMS update is all an existing host needs: on a legacy host with an
  // Open5GS core this builds and verifies every EasyCore component while the
  // legacy core keeps serving, then does the short cutover (rolling itself
  // back on any failure), deploys the EasyCore IMS/VoWiFi configuration and
  // unregisters the stock packages. On an EasyCore host it only removes the
  // stock packages and leftovers, which restarts nothing. CORE_STACK=legacy
  // switches all of it off. Progress: GET /api/easycore/status.
  {
    const started = easycoreMigrator.start();
    logger.info(started.started ? {} : { reason: started.reason },
      started.started ? 'EasyCore auto-migration: checking this host (track it at GET /api/easycore/status)' : 'EasyCore auto-migration: not starting');
  }

  // ── Authenticated WebSocket upgrade ──────────────────────────────────────────
  // The WebSocket server uses noServer:true so we can validate the Lucia session
  // cookie on the HTTP upgrade request BEFORE the socket is accepted.
  // Unauthenticated upgrades are rejected with 401 and the socket is destroyed.
  httpServer.on('upgrade', async (req, socket, head) => {
    try {
      const cookieHeader = req.headers.cookie ?? '';
      const sessionId = lucia.readSessionCookie(cookieHeader);

      if (!sessionId) {
        logger.warn({ ip: req.socket.remoteAddress }, 'WS upgrade rejected: no session cookie');
        socket.write('HTTP/1.1 401 Unauthorized\r\nContent-Type: text/plain\r\n\r\nUnauthorized');
        socket.destroy();
        return;
      }

      const { session } = await lucia.validateSession(sessionId);

      if (!session) {
        logger.warn({ ip: req.socket.remoteAddress }, 'WS upgrade rejected: invalid or expired session');
        socket.write('HTTP/1.1 401 Unauthorized\r\nContent-Type: text/plain\r\n\r\nUnauthorized');
        socket.destroy();
        return;
      }

      // Session valid — hand off to the WS server
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
        logStreamHandler.handleConnection(ws);
      });
    } catch (err) {
      logger.error({ err: String(err) }, 'WS upgrade error');
      socket.write('HTTP/1.1 500 Internal Server Error\r\n\r\n');
      socket.destroy();
    }
  });
  logger.info({ port: config.port }, 'Authenticated WebSocket upgrade handler registered');

  // Graceful shutdown
  const shutdown = async (): Promise<void> => {
    logger.info('Shutting down gracefully...');
    // try/finally so process.exit(0) runs even if one of the disconnects
    // below rejects. Without it a rejected await skipped the exit entirely,
    // the handler's rejection went unhandled, and the container sat until
    // Docker's stop timeout escalated to SIGKILL -- a slow restart rather
    // than a crash, but on every `docker compose up -d` of a running stack.
    try {
      serviceMonitorUseCase.stopPolling();
      logStreamHandler.cleanup();
      subscriberIpAccounting.stop();
      radioBlockService.stop();
      gnbBlockService.stop();
      hnbBlockService.stop();
      ueBlockService.stop();
      framedRoutingReconcileService.stop();
      mmsMsisdnMapRefresher.stop();
      cdrSyncMonitor.stop();
      ocsReservationGuard.stop();
      ocsStatsMonitor.stop();
      asteriskStatsMonitor.stop();
      cdrMetricsMonitor.stop();
      await imsTestNumberManager.stopAll();
      await subscriberRepo.disconnect();
      await rfPlanningProjectRepo.disconnect();
      await apnProfileRepo.disconnect();
      httpServer.close();
      wss.close();
    } catch (err) {
      logger.error({ err: String(err) }, 'Error during shutdown; exiting anyway');
    } finally {
      process.exit(0);
    }
  };

  // `void`: process.on wants a void-returning listener, and shutdown cannot
  // reject now that its body is wrapped above.
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}

main().catch((err) => {
  console.error('Fatal error during startup:', err);
  process.exit(1);
});
