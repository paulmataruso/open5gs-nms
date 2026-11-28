import { Router } from 'express';
import pino from 'pino';
import { GetInterfaceStatus } from '../../application/use-cases/interface-status/get-interface-status';
import { GtpBandwidthMonitor } from '../../application/use-cases/interface-status/gtp-bandwidth';
import { IHostExecutor } from '../../domain/interfaces/host-executor';
import { IConfigRepository } from '../../domain/interfaces/config-repository';
import { ActiveSessionsUseCase } from '../../application/use-cases/active-sessions';
import { BaicellsUeCountsUseCase } from '../../application/use-cases/baicells-ue-counts';
import { asyncRoute } from './middleware/async-route';

export const createInterfaceRouter = (
  hostExecutor: IHostExecutor,
  logger: pino.Logger,
  activeSessionsUseCase: ActiveSessionsUseCase,
  configRepo: IConfigRepository,
  baicellsUeCounts: BaicellsUeCountsUseCase,
): Router => {
  const router = Router();
  const getInterfaceStatus = new GetInterfaceStatus(hostExecutor, logger, activeSessionsUseCase, configRepo, baicellsUeCounts);
  const gtpBandwidthMonitor = new GtpBandwidthMonitor(hostExecutor, configRepo, logger);
  gtpBandwidthMonitor.start();

  router.get('/', asyncRoute(async (_req, res) => {
    try {
      const status = await getInterfaceStatus.execute();
      res.json(status);
    } catch (error) {
      logger.error({ error }, 'Failed to get interface status');
      res.status(500).json({ error: 'Failed to get interface status' });
    }
  }));

  router.get('/gtp-bandwidth', (_req, res) => {
    res.json(gtpBandwidthMonitor.getLatest());
  });

  return router;
};
