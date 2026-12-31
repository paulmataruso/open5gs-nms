/**
 * EasyCore stack: status and the two NMS-side steps of the cutover.
 *
 * The host-side steps (backup, stopping the stack, swapping the core,
 * Kamailio, pyHSS and ePDG builds, rollback) live in
 * backup-restore/easycore/migrate-host.sh. What only the NMS can do — render
 * and deploy its own IMS and VoWiFi configuration for the EasyCore stack —
 * is exposed here, and both refuse unless /etc/open5gs-nms/stack.json already
 * says easycore, so neither can put EasyCore files onto a legacy host.
 */
import { Router, Request, Response } from 'express';
import * as fs from 'fs';
import pino from 'pino';
import { IAuditLogger } from '../../domain/interfaces/audit-logger';
import { requireAdmin } from './middleware/auth-middleware';
import { asyncRoute } from './middleware/async-route';
import { readStack } from '../../domain/services/easycore-stack';
import { EASYCORE_PINS } from '../../config/easycore-pins';
import { deployEasycoreIms } from './ims-controller';
import { configureVowifi } from './vowifi-controller';

const HOST = '/proc/1/root';
const STAGES: Record<string, string> = {
  core: '/opt/easycore-stage/core/BUILD_INFO',
  kamailio: '/opt/easycore-stage/kamailio/BUILD_INFO',
  pyhss: '/opt/easycore-stage/pyhss/BUILD_INFO',
  epdg: '/opt/easycore-stage/epdg/BUILD_INFO',
};
const VOWIFI_STATE = `${HOST}/etc/open5gs-nms/.vowifi-state.json`;

function readBuildInfo(file: string): Record<string, string> | null {
  try {
    const out: Record<string, string> = {};
    for (const line of fs.readFileSync(`${HOST}${file}`, 'utf-8').split('\n')) {
      const eq = line.indexOf('=');
      if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
    }
    return out;
  } catch {
    return null;
  }
}

export function createEasycoreRouter(logger: pino.Logger, auditLogger: IAuditLogger): Router {
  const router = Router();

  router.get('/status', asyncRoute((_req: Request, res: Response) => {
    const stages: Record<string, Record<string, string> | null> = {};
    for (const [name, file] of Object.entries(STAGES)) stages[name] = readBuildInfo(file);
    res.json({ ...readStack(), pins: EASYCORE_PINS, stages });
  }));

  router.post('/deploy-ims', requireAdmin, asyncRoute(async (req: Request, res: Response) => {
    const user = req.user?.username ?? 'unknown';
    try {
      const result = await deployEasycoreIms();
      await auditLogger.log({ action: 'easycore_deploy_ims', user, details: `domain=${result.imsDomain}`, success: true });
      res.json({ ok: true, ...result });
    } catch (err) {
      logger.error({ err }, 'EasyCore IMS deploy failed');
      await auditLogger.log({ action: 'easycore_deploy_ims', user, details: String(err), success: false });
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }));

  router.post('/deploy-vowifi', requireAdmin, asyncRoute(async (req: Request, res: Response) => {
    const user = req.user?.username ?? 'unknown';
    try {
      if (readStack().stack !== 'easycore') throw new Error('stack.json does not say easycore — write it first');
      const state = JSON.parse(fs.readFileSync(VOWIFI_STATE, 'utf-8')) as {
        configured?: boolean; epdgIp?: string | null; aaaListenIp?: string | null;
        epdgInterfaceMode?: 'dummy' | 'existing' | null;
      };
      if (!state.configured || !state.epdgIp || !state.aaaListenIp) {
        throw new Error('VoWiFi has no saved configuration to deploy');
      }
      const result = await configureVowifi({
        epdgIp: state.epdgIp,
        aaaListenIp: state.aaaListenIp,
        interfaceMode: state.epdgInterfaceMode === 'existing' ? 'existing' : 'dummy',
      });
      // configureVowifi() restarts AAA then the ePDG itself, so the new
      // config is already running here.
      await auditLogger.log({ action: 'easycore_deploy_vowifi', user, details: `epdgIp=${state.epdgIp}`, success: true });
      res.json({ ok: true, ...result });
    } catch (err) {
      logger.error({ err }, 'EasyCore VoWiFi deploy failed');
      await auditLogger.log({ action: 'easycore_deploy_vowifi', user, details: String(err), success: false });
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }));

  return router;
}
