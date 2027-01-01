import { IConfigRepository, Open5gsDaemonName } from '../../domain/interfaces/config-repository';
import { IAuditLogger } from '../../domain/interfaces/audit-logger';
import { AllConfigsDto } from '../dto';
import { ConfigMapper } from './config-mapper';
import pino from 'pino';

export class LoadConfigUseCase {
  constructor(
    private readonly configRepo: IConfigRepository,
    private readonly auditLogger: IAuditLogger,
    private readonly logger: pino.Logger,
  ) {}

  async execute(): Promise<AllConfigsDto> {
    this.logger.info('Loading all configurations');

    const configs = await this.configRepo.loadAll();

    await this.auditLogger.log({
      action: 'config_load',
      user: 'system',
      target: 'all',
      success: true,
    });

    return ConfigMapper.toAllDto(configs);
  }

  /**
   * One NF's parsed document, the same shape GET /config returns per key.
   *
   * This used to switch over five NFs only and fall off the end for the other
   * twelve, so GET /api/config/mme (or hss, sgwc, sepp1, ...) answered
   * `{ success: true }` with no data at all -- a success that carried nothing.
   */
  async executeForService(service: Open5gsDaemonName): Promise<Record<string, unknown>> {
    this.logger.info({ service }, 'Loading configuration for service');
    const loaders: Record<Open5gsDaemonName, () => Promise<{ rawYaml?: Record<string, unknown> }>> = {
      nrf: () => this.configRepo.loadNrf(),
      amf: () => this.configRepo.loadAmf(),
      smf: () => this.configRepo.loadSmf(),
      upf: () => this.configRepo.loadUpf(),
      ausf: () => this.configRepo.loadAusf(),
      scp: () => this.configRepo.loadScp(),
      udm: () => this.configRepo.loadUdm(),
      udr: () => this.configRepo.loadUdr(),
      pcf: () => this.configRepo.loadPcf(),
      nssf: () => this.configRepo.loadNssf(),
      bsf: () => this.configRepo.loadBsf(),
      sepp1: () => this.configRepo.loadSepp1(),
      mme: () => this.configRepo.loadMme(),
      hss: () => this.configRepo.loadHss(),
      pcrf: () => this.configRepo.loadPcrf(),
      sgwc: () => this.configRepo.loadSgwc(),
      sgwu: () => this.configRepo.loadSgwu(),
    };
    return (await loaders[service]()).rawYaml ?? {};
  }
}
