/**
 * EasyCore stack: status, the automatic migration, and the two NMS-side steps
 * of the cutover.
 *
 * The host-side steps (backup, stopping the stack, swapping the core,
 * Kamailio, pyHSS and ePDG builds, rollback, stock cleanup) live in
 * backup-restore/easycore/migrate-host.sh, driven after an NMS update by
 * auto-migrate.sh through EasycoreAutoMigrator. What only the NMS can do —
 * render and deploy its own IMS and VoWiFi configuration for the EasyCore
 * stack — is exposed here, and both refuse unless
 * /etc/open5gs-nms/stack.json already says easycore, so neither can put
 * EasyCore files onto a legacy host.
 */
import { Router, Request, Response } from 'express';
import * as fs from 'fs';
import pino from 'pino';
import { IAuditLogger } from '../../domain/interfaces/audit-logger';
import { requireAdmin } from './middleware/auth-middleware';
import { asyncRoute } from './middleware/async-route';
import { readStack } from '../../domain/services/easycore-stack';
import { EASYCORE_PINS } from '../../config/easycore-pins';
import { deployEasycoreIms, readCurrentImsConfig } from './ims-controller';
import { configureVowifi } from './vowifi-controller';
import { IHostExecutor } from '../../domain/interfaces/host-executor';
import { hostRepoDir } from '../../infrastructure/system/host-repo-dir';
import { AutoMigrateDeps, EasycoreAutoMigrator } from '../../application/use-cases/easycore/easycore-auto-migrate';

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

interface SavedVowifi {
  configured?: boolean; epdgIp?: string | null; aaaListenIp?: string | null;
  epdgInterfaceMode?: 'dummy' | 'existing' | null;
}

function readSavedVowifi(): SavedVowifi | null {
  try {
    const state = JSON.parse(fs.readFileSync(VOWIFI_STATE, 'utf-8')) as SavedVowifi;
    return state.configured && state.epdgIp && state.aaaListenIp ? state : null;
  } catch {
    return null;
  }
}

/**
 * Deploy the EasyCore VoWiFi configuration from the saved settings.
 * configureVowifi() restarts AAA then the ePDG itself, so the new config is
 * running when this returns. Refuses unless stack.json says easycore.
 */
export async function deployEasycoreVowifi(): Promise<Awaited<ReturnType<typeof configureVowifi>>> {
  if (readStack().stack !== 'easycore') throw new Error('stack.json does not say easycore — write it first');
  const state = readSavedVowifi();
  if (!state) throw new Error('VoWiFi has no saved configuration to deploy');
  return configureVowifi({
    epdgIp: state.epdgIp!,
    aaaListenIp: state.aaaListenIp!,
    interfaceMode: state.epdgInterfaceMode === 'existing' ? 'existing' : 'dummy',
  });
}

/** Pins that define one migration: a release that moves any of them is a new migration. */
export const EASYCORE_PINS_KEY = [EASYCORE_PINS.CORE_REF, EASYCORE_PINS.PYHSS_REF, EASYCORE_PINS.EPDG_REF, EASYCORE_PINS.EASYIMS_REF]
  .map(r => r.slice(0, 12)).join(':');

function tailFile(file: string, lines: number): string[] {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 128 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const out = buf.toString('utf-8').split('\n');
    if (out[out.length - 1] === '') out.pop();
    if (len < size) out.shift(); // first line is partial
    return out.slice(-lines);
  } catch {
    return [];
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/** The real host wiring for EasycoreAutoMigrator. */
export function easycoreAutoMigrateDeps(
  hostExecutor: IHostExecutor,
  opts: { coreStackEnv: string | undefined; beforeCutover: () => Promise<void> },
): AutoMigrateDeps {
  return {
    exec: (cmd, args, timeoutMs) => hostExecutor.executeCommand(cmd, args, timeoutMs ?? 30_000, { expectedFailure: true }),
    readHostFile: (p): string | null => { try { return fs.readFileSync(`${HOST}${p}`, 'utf-8'); } catch { return null; } },
    tailHostFile: (p, n) => tailFile(`${HOST}${p}`, n),
    writeHostFile: (p, content): void => {
      const tmp = `${HOST}${p}.new`;
      fs.mkdirSync(`${HOST}${p.slice(0, p.lastIndexOf('/'))}`, { recursive: true });
      fs.writeFileSync(tmp, content, { mode: 0o644 });
      fs.renameSync(tmp, `${HOST}${p}`);
    },
    hostExists: (p) => fs.existsSync(`${HOST}${p}`),
    repoDir: hostRepoDir,
    readStack: () => readStack(),
    hasImsConfig: () => readCurrentImsConfig() !== null,
    deployIms: () => deployEasycoreIms(),
    hasVowifiConfig: () => readSavedVowifi() !== null,
    deployVowifi: async (): Promise<void> => { await deployEasycoreVowifi(); },
    beforeCutover: opts.beforeCutover,
    sleep: (ms) => new Promise(r => setTimeout(r, ms)),
    coreStackEnv: opts.coreStackEnv,
    pinsKey: EASYCORE_PINS_KEY,
  };
}

export function createEasycoreRouter(logger: pino.Logger, auditLogger: IAuditLogger, migrator?: EasycoreAutoMigrator): Router {
  const router = Router();

  router.get('/status', asyncRoute(async (_req: Request, res: Response) => {
    const stages: Record<string, Record<string, string> | null> = {};
    for (const [name, file] of Object.entries(STAGES)) stages[name] = readBuildInfo(file);
    const migration = migrator ? await migrator.status() : null;
    res.json({ ...readStack(), pins: EASYCORE_PINS, stages, migration });
  }));

  // Start (or retry) the automatic migration by hand: the same run the
  // backend starts after an update, minus the automatic-retry limits. Refused
  // while CORE_STACK=legacy.
  router.post('/migration/start', requireAdmin, asyncRoute(async (req: Request, res: Response) => {
    const user = req.user?.username ?? 'unknown';
    if (!migrator) { res.status(503).json({ ok: false, error: 'automatic migration is not available' }); return; }
    const r = migrator.start({ force: true });
    await auditLogger.log({ action: 'easycore_migration_start', user, details: r.reason ?? 'started', success: r.started });
    res.status(r.started ? 202 : 409).json({ ok: r.started, ...(r.reason ? { error: r.reason } : {}) });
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
      const result = await deployEasycoreVowifi();
      await auditLogger.log({ action: 'easycore_deploy_vowifi', user, details: `epdgIp=${result.epdgIp}`, success: true });
      res.json({ ok: true, ...result });
    } catch (err) {
      logger.error({ err }, 'EasyCore VoWiFi deploy failed');
      await auditLogger.log({ action: 'easycore_deploy_vowifi', user, details: String(err), success: false });
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }));

  return router;
}
