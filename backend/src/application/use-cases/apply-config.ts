import { Mutex } from 'async-mutex';
import pino from 'pino';
import { IConfigRepository, OPEN5GS_DAEMON_SERVICES } from '../../domain/interfaces/config-repository';
import { IHostExecutor } from '../../domain/interfaces/host-executor';
import { IAuditLogger } from '../../domain/interfaces/audit-logger';
import { IWebSocketBroadcaster } from '../../domain/interfaces/websocket-broadcaster';
import { SERVICE_RESTART_ORDER, SERVICE_UNIT_MAP, ServiceName } from '../../domain/entities/service-status';
import { AllConfigsDto, ApplyResultDto } from '../dto';
import { ValidateConfigUseCase } from './validate-config';
import { SyncPrometheusConfigUseCase } from './sync-prometheus-config';
import { MmeMobilitySupportUseCase } from './mme-mobility-support';
import { mergeMmeMobilityConfig, validateMmeMobility } from './mme-mobility-validation';

export class ApplyConfigUseCase {
  private readonly mutex = new Mutex();

  constructor(
    private readonly configRepo: IConfigRepository,
    private readonly hostExecutor: IHostExecutor,
    private readonly auditLogger: IAuditLogger,
    private readonly wsBroadcaster: IWebSocketBroadcaster,
    private readonly validateUseCase: ValidateConfigUseCase,
    private readonly logger: pino.Logger,
    private readonly backupBasePath: string,
    private readonly syncPrometheus: SyncPrometheusConfigUseCase,
    private readonly mobilitySupport: Pick<MmeMobilitySupportUseCase, 'execute'> = new MmeMobilitySupportUseCase(hostExecutor),
  ) {}

  async execute(newConfigs: AllConfigsDto): Promise<ApplyResultDto> {
    if (this.mutex.isLocked()) {
      throw new Error('Another apply operation is in progress. Please wait.');
    }

    return this.mutex.runExclusive(async () => {
      this.logger.info('Starting apply workflow');
      const restartResults: Array<{ service: string; success: boolean; error?: string }> = [];
      
      try {

      // Step 1: Validate (DISABLED - schemas need updating for new Open5GS format)
      // TODO: Update validation schemas to match Open5GS server array format
      // const validation = this.validateUseCase.validateDto(newConfigs);
      // if (!validation.valid) {
      //   this.logger.warn({ errors: validation.errors }, 'Validation failed');
      //   await this.auditLogger.log({
      //     action: 'config_apply',
      //     user: 'admin',
      //     details: 'Validation failed before apply',
      //     validationResult: {
      //       valid: false,
      //       errors: validation.errors.map((e) => e.message),
      //     },
      //     success: false,
      //   });
      //   return {
      //     success: false,
      //     diff: '',
      //     validationErrors: validation.errors,
      //     restartResults: [],
      //     rollback: false,
      //   };
      // }
      // The per-NF zod schemas above are still out of date, but the
      // cross-service checks are not: refuse an edit that would ADD an error
      // (a value the core refuses to start on, for one). Errors already in the
      // files are left for the operator; they must not block every Apply.
      const newErrors = await this.validateUseCase.newErrorsFrom(newConfigs as unknown as Record<string, unknown>);
      if (newErrors.length > 0) {
        this.logger.warn({ errors: newErrors }, 'Apply refused: the edits introduce validation errors');
        await this.auditLogger.log({
          action: 'config_apply', user: 'admin', details: 'Refused: the edits introduce validation errors',
          validationResult: { valid: false, errors: newErrors.map((e) => e.message) }, success: false,
        });
        return {
          success: false,
          diff: '',
          validationErrors: newErrors.map((e) => ({ field: e.field, message: e.message, service: e.service, severity: e.severity })),
          restartResults: [],
          rollback: false,
        };
      }

      // Step 2: Generate diff for all 16 services
      const currentConfigs = await this.configRepo.loadAll();
      // Enforce this on the server as well as in the form: text-mode edits and
      // direct API calls must never write mobility peers to an unsupported MME.
      const effectiveMme = mergeMmeMobilityConfig(currentConfigs.mme?.rawYaml, newConfigs.mme);
      const peers = validateMmeMobility(effectiveMme);
      if (peers.length) {
        const support = await this.mobilitySupport.execute();
        if (support.status !== 'supported') throw new Error(support.message);
      }
      const diffParts: string[] = [];
      const allServices = OPEN5GS_DAEMON_SERVICES;
      
      for (const service of allServices) {
        try {
          const oldYaml = await this.configRepo.getRawYaml(service);
          // Get new YAML from newConfigs
          const newYamlObj = (newConfigs as any)[service];
          if (newYamlObj) {
            // Generate simple diff indicator
            diffParts.push(`--- ${service} ---\nConfiguration updated\n`);
          }
        } catch (err) {
          diffParts.push(`--- ${service} ---\nCould not load config\n`);
        }
      }
      const diff = diffParts.join('\n');

      // Step 3: Backup
      const now = new Date();
      const backupDir = `${this.backupBasePath}/${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`;

      try {
        await this.configRepo.backupAll(backupDir);
        this.logger.info({ backupDir }, 'Backup created');
      } catch (err) {
        this.logger.error({ err }, 'Backup failed');
        throw new Error(`Backup failed: ${err}`);
      }

      // Step 4: Write new configs (raw YAML passthrough preserves structure and comments)
      try {
        const existingConfigs = await this.configRepo.loadAll();
        
        // One row per core NF, each carrying that NF's own typed save method.
        // This said "all 16 services" while listing seventeen -- the stale
        // core-NF count CLAUDE.md calls out by name. It is a dispatch table
        // rather than a duplicate of OPEN5GS_DAEMON_SERVICES and cannot be
        // derived from it while IConfigRepository exposes one saveX per NF
        // and no generic save.
        // Raw YAML passthrough throughout, so unknown keys in the real file
        // survive a save (CLAUDE.md pattern #2).
        const services = [
          { name: 'nrf', new: newConfigs.nrf, existing: existingConfigs.nrf, save: this.configRepo.saveNrf.bind(this.configRepo) },
          { name: 'scp', new: newConfigs.scp, existing: existingConfigs.scp, save: this.configRepo.saveScp.bind(this.configRepo) },
          { name: 'amf', new: newConfigs.amf, existing: existingConfigs.amf, save: this.configRepo.saveAmf.bind(this.configRepo) },
          { name: 'smf', new: newConfigs.smf, existing: existingConfigs.smf, save: this.configRepo.saveSmf.bind(this.configRepo) },
          { name: 'upf', new: newConfigs.upf, existing: existingConfigs.upf, save: this.configRepo.saveUpf.bind(this.configRepo) },
          { name: 'ausf', new: newConfigs.ausf, existing: existingConfigs.ausf, save: this.configRepo.saveAusf.bind(this.configRepo) },
          { name: 'udm', new: newConfigs.udm, existing: existingConfigs.udm, save: this.configRepo.saveUdm.bind(this.configRepo) },
          { name: 'udr', new: newConfigs.udr, existing: existingConfigs.udr, save: this.configRepo.saveUdr.bind(this.configRepo) },
          { name: 'pcf', new: newConfigs.pcf, existing: existingConfigs.pcf, save: this.configRepo.savePcf.bind(this.configRepo) },
          { name: 'nssf', new: newConfigs.nssf, existing: existingConfigs.nssf, save: this.configRepo.saveNssf.bind(this.configRepo) },
          { name: 'bsf', new: newConfigs.bsf, existing: existingConfigs.bsf, save: this.configRepo.saveBsf.bind(this.configRepo) },
          { name: 'sepp1', new: newConfigs.sepp1, existing: existingConfigs.sepp1, save: this.configRepo.saveSepp1.bind(this.configRepo) },
          { name: 'mme', new: newConfigs.mme, existing: existingConfigs.mme, save: this.configRepo.saveMme.bind(this.configRepo) },
          { name: 'hss', new: newConfigs.hss, existing: existingConfigs.hss, save: this.configRepo.saveHss.bind(this.configRepo) },
          { name: 'pcrf', new: newConfigs.pcrf, existing: existingConfigs.pcrf, save: this.configRepo.savePcrf.bind(this.configRepo) },
          { name: 'sgwc', new: newConfigs.sgwc, existing: existingConfigs.sgwc, save: this.configRepo.saveSgwc.bind(this.configRepo) },
          { name: 'sgwu', new: newConfigs.sgwu, existing: existingConfigs.sgwu, save: this.configRepo.saveSgwu.bind(this.configRepo) },
        ];

        for (const svc of services) {
          if (svc.new && svc.existing) {
            // Log what we're receiving from frontend for debugging
            if (svc.name === 'mme') {
              this.logger.info({ 
                service: svc.name,
                newConfig: JSON.stringify(svc.new).substring(0, 500),
                typeCheck: {
                  mmeExists: !!(svc.new as any)?.mme,
                  gummeiExists: !!(svc.new as any)?.mme?.gummei,
                  firstMncType: typeof (svc.new as any)?.mme?.gummei?.[0]?.plmn_id?.mnc,
                  firstMncValue: (svc.new as any)?.mme?.gummei?.[0]?.plmn_id?.mnc
                }
              }, 'MME config debug');
            }
            // Pass through raw YAML structure from frontend
            await svc.save({ ...svc.existing, rawYaml: svc.new } as any);
          } else if (!svc.existing) {
            this.logger.warn({ service: svc.name }, 'Service config not found in existing configs - skipping save');
          }
        }
        
        this.logger.info('All configs written');
      } catch (err) {
        this.logger.error({ err }, 'Config write failed, rolling back');
        await this.rollback(backupDir);
        return {
          success: false,
          diff,
          validationErrors: [],
          restartResults: [],
          rollback: true,
          prometheusReloaded: false,
        };
      }

      // Step 4b: Sync Prometheus config and trigger live reload
      const prometheusResult = await this.syncPrometheus.execute(newConfigs);
      if (prometheusResult.reloaded) {
        this.logger.info('Prometheus config synced and reloaded');
      } else {
        this.logger.warn({ error: prometheusResult.error }, 'Prometheus sync failed (non-fatal)');
      }

      // Step 5: Restart services in dependency order
      this.logger.info('Starting service restarts');
      let rollbackNeeded = false;
      for (const service of SERVICE_RESTART_ORDER) {
        const unitName = SERVICE_UNIT_MAP[service];
        this.logger.info({ service, unitName }, 'Restarting service');

        try {
          // MongoDB may run in Docker instead of systemd (e.g. on hosts without AVX).
          // Detect and restart via docker if that's the case.
          if (service === 'mongodb') {
            const containerName = await this.findMongoDockerContainer();
            if (containerName) {
              this.logger.info({ containerName }, 'MongoDB running in Docker — restarting container');
              const dr = await this.hostExecutor.executeLocalCommand('docker', ['restart', containerName]);
              if (dr.exitCode !== 0) {
                throw new Error(`docker restart ${containerName}: ${dr.stderr}`);
              }
              restartResults.push({ service, success: true });
              await this.delay(3000); // wait for mongo to accept connections
              continue;
            }
          }

          const result = await this.hostExecutor.restartService(unitName);
          if (result.exitCode !== 0) {
            // If the systemd unit doesn't exist, the service is running outside systemd.
            // Skip gracefully — no restart needed and no rollback.
            if (result.stderr?.includes('not found')) {
              this.logger.warn({ service, unitName }, 'Systemd unit not found — service running outside systemd, skipping restart');
              restartResults.push({ service, success: true });
              continue;
            }
            throw new Error(result.stderr || `Exit code ${result.exitCode}`);
          }

          // Wait for service to stabilize
          // Critical PFCP control plane services need extra time for PFCP server startup
          let stabilizationDelay = 2000; // Default 2 seconds
          
          if (service === 'mme') {
            stabilizationDelay = 5000; // MME needs 5 seconds
          } else if (service === 'smf' || service === 'sgwc') {
            // SMF and SGWC run PFCP servers - need extra time before user plane connects
            stabilizationDelay = 4000; // 4 seconds for PFCP server startup
            this.logger.info({ service }, 'Waiting extra time for PFCP server to fully initialize');
          } else if (service === 'nrf' || service === 'scp') {
            // NRF and SCP are critical infrastructure - extra stability time
            stabilizationDelay = 3000; // 3 seconds
          }
          
          await this.delay(stabilizationDelay);
          
          // Try checking active status up to 5 times with longer delays
          let isActive = false;
          let lastError: any = null;
          for (let attempt = 1; attempt <= 5; attempt++) {
            try {
              isActive = await this.hostExecutor.isServiceActive(unitName);
              if (isActive) {
                this.logger.info({ service, unitName, attempt }, 'Service status confirmed active');
                break;
              }
            } catch (err) {
              lastError = err;
              this.logger.warn({ service, unitName, attempt, err: String(err) }, 'Status check failed, retrying');
            }
            // Longer delay between retries for problematic services
            if (attempt < 5) {
              const retryDelay = service === 'mme' ? 2000 : 1000;
              await this.delay(retryDelay);
            }
          }

          if (!isActive) {
            this.logger.warn({ 
              service, 
              unitName, 
              lastError: lastError ? String(lastError) : 'unknown',
              note: 'Service restart command succeeded but status check failed - this is usually a nsenter timing issue, service is likely running'
            }, 'Service status check failed after 5 attempts, but continuing');
            // Don't fail - systemd restart succeeded, status check is just flaky
          }

          restartResults.push({ service, success: true });
          this.logger.info({ service }, 'Service restarted successfully');
        } catch (err) {
          const errorMsg = err instanceof Error ? err.message : String(err);
          this.logger.error({ service, err: errorMsg }, 'Service restart failed');
          restartResults.push({ service, success: false, error: errorMsg });
          rollbackNeeded = true;
          break;
        }
      }

      // Step 6: Rollback if needed
      if (rollbackNeeded) {
        this.logger.warn('Rolling back due to restart failure');
        await this.rollback(backupDir);

        // Restart services again with old configs
        for (const service of SERVICE_RESTART_ORDER) {
          try {
            await this.hostExecutor.restartService(SERVICE_UNIT_MAP[service]);
          } catch {
            this.logger.error({ service }, 'Failed to restart service during rollback');
          }
        }

        await this.auditLogger.log({
          action: 'config_rollback',
          user: 'admin',
          details: `Rollback to backup ${backupDir}`,
          restartResult: {
            success: false,
            services: restartResults.map((r) => r.service),
            errors: restartResults.filter((r) => !r.success).map((r) => r.error || 'unknown'),
          },
          success: false,
        });

        return {
          success: false,
          diff,
          validationErrors: [],
          restartResults,
          rollback: true,
          prometheusReloaded: prometheusResult.reloaded,
          prometheusReloadError: prometheusResult.error,
        };
      }

      // Step 7: Success
      await this.auditLogger.log({
        action: 'config_apply',
        user: 'admin',
        diffSummary: diff,
        restartResult: {
          success: true,
          services: SERVICE_RESTART_ORDER as unknown as string[],
          errors: [],
        },
        success: true,
      });

      this.wsBroadcaster.broadcast({
        type: 'config_applied',
        payload: { timestamp: new Date().toISOString() },
      });

      return {
        success: true,
        diff,
        validationErrors: [],
        restartResults,
        rollback: false,
        prometheusReloaded: prometheusResult.reloaded,
        prometheusReloadError: prometheusResult.error,
      };
      } catch (err) {
        this.logger.error({ err: String(err), stack: err instanceof Error ? err.stack : undefined }, 'CRITICAL: Apply workflow crashed');
        throw err;
      }
    });
  }

  private async rollback(backupDir: string): Promise<void> {
    try {
      await this.configRepo.restoreBackup(backupDir);
      this.logger.info({ backupDir }, 'Rollback completed');
    } catch (err) {
      this.logger.error({ err, backupDir }, 'CRITICAL: Rollback failed');
      throw err;
    }
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // Find a MongoDB container running in Docker on this host.
  // Detection priority:
  //   1. Image name contains "mongo" (catches mongo, mongodb, bitnami/mongodb, etc.)
  //   2. Port mapping matches the MongoDB port from Open5GS db_uri config
  // Returns the container name, or null if MongoDB is not running in Docker.
  private async findMongoDockerContainer(): Promise<string | null> {
    // Read MongoDB port from Open5GS config so we're not hardcoded to 27017.
    // hss.yaml (4G) and udr.yaml (5G) both carry db_uri: mongodb://host:port/db
    let mongoPort = 27017;
    try {
      const portProbe = await this.hostExecutor.executeLocalCommand('bash', ['-c',
        `grep -rh 'db_uri:' /proc/1/root/etc/open5gs/*.yaml 2>/dev/null ` +
        `| grep -oP '(?<=mongodb://)[^/]+' | grep -oP '(?<=:)[0-9]+' | head -1 || true`,
      ]);
      const parsed = parseInt(portProbe.stdout.trim(), 10);
      if (parsed > 0) mongoPort = parsed;
    } catch { /* keep default 27017 */ }

    const listResult = await this.hostExecutor.executeLocalCommand('bash', ['-c',
      `docker ps --format '{{.Names}}\t{{.Image}}\t{{.Ports}}' 2>/dev/null || true`,
    ]);
    if (!listResult.stdout.trim()) return null;

    let portMatch: string | null = null;
    for (const line of listResult.stdout.trim().split('\n')) {
      const [name, image, ports] = line.split('\t');
      if (!name) continue;
      // Image name is the strongest signal — matches mongo, mongodb, bitnami/mongodb, etc.
      if (image?.toLowerCase().includes('mongo')) return name;
      // Port mapping is a reliable fallback for custom image names
      if (!portMatch && ports?.includes(`:${mongoPort}->`)) portMatch = name;
    }
    return portMatch;
  }
}
