import { Router, Request, Response } from 'express';
import { parseMemInfo, checkBuildMemory, canResetBuildState, BUILD_STALE_AFTER_MS,
  otherActiveSourceBuilds, SOURCE_BUILD_STATE_FILES } from '../../domain/services/build-resources';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import pino from 'pino';
import { IAuditLogger } from '../../domain/interfaces/audit-logger';
import { requireAdmin } from './middleware/auth-middleware';
import {
  nsenter, DEFAULT_FRR_TAG, FRR_BUILD_STEPS, FrrBuildStep, isValidFrrTag,
  buildFrrSourceScript, restoreFrrFromSnapshot, verifyFrr, CRASH_GUARD_PATCH_TAG,
} from '../../application/use-cases/frr-source-build';
import { asyncRoute } from './middleware/async-route';

// ─── Host paths ─────────────────────────────────────────────────────────────
const HOST_STATE_FILE    = '/proc/1/root/etc/open5gs-nms/frr-source-build-state.json';
const HOST_BACKUP_ROOT   = '/proc/1/root/etc/open5gs-nms/frr-source-build-backup';
const HOST_FRR_CONF      = '/proc/1/root/etc/frr/frr.conf';
const HOST_DAEMONS       = '/proc/1/root/etc/frr/daemons';
const HOST_VTYSH_CONF    = '/proc/1/root/etc/frr/vtysh.conf';
const LOG_FILE           = '/var/log/open5gs-nms/frr-source-build.log'; // already bind-mounted, host-visible
const RUN_SCRIPT_PATH    = '/proc/1/root/opt/frr-build/run.sh';         // written from container, executed on host
const BUILD_WORKDIR      = '/opt/frr-build';                            // real host path, used by the script
// Repo-shipped patch source (COPY'd into the image by Dockerfile), and the real host path
// it gets copied to before every build so the host-side script (which runs via nsenter,
// outside this container entirely) can read it — same "ship a template in the image, write
// it out to a host path before the nsentered script needs it" idiom already used for the
// TWAMP/QCI-HW-test/UE-detach tools.
const CRASH_GUARD_PATCH_TEMPLATE = `${__dirname}/../../config/frr-patches/frr-eigrpd-crash-guard.patch`;
const CRASH_GUARD_PATCH_HOST_PATH = `${BUILD_WORKDIR}/frr-eigrpd-crash-guard.patch`; // real host path, passed to the script as-is
const CRASH_GUARD_PATCH_PROC_PATH = `/proc/1/root${CRASH_GUARD_PATCH_HOST_PATH}`;    // same file, /proc/1/root-prefixed for this container's own fs.copyFileSync

// Every eigrpd patch beyond the crash-guard one, staged identically. Add a filename here
// and to src/config/frr-patches/ and it is applied by every future build — there is no
// second code path to remember.
const EXTRA_EIGRPD_PATCH_FILES = ['frr-eigrpd-dangling-adv-router.patch'];

// ─── State ──────────────────────────────────────────────────────────────────
export type BuildStatus = 'idle' | FrrBuildStep | 'complete' | 'failed' | 'rolled_back';

export interface BuildState {
  status: BuildStatus;
  currentStepLabel: string;
  targetTag: string | null;
  startedAt: string | null;
  completedAt: string | null;
  error: string | null;
  backupPath: string | null;
  // Real host path (not /proc/1/root-prefixed) to the pre-swap snapshot for this run —
  // the only rollback source of truth now; no apt fallback.
  snapshotPath: string | null;
}

function loadState(): BuildState {
  try {
    if (fs.existsSync(HOST_STATE_FILE)) {
      return JSON.parse(fs.readFileSync(HOST_STATE_FILE, 'utf-8'));
    }
  } catch {}
  return {
    status: 'idle', currentStepLabel: '', targetTag: null,
    startedAt: null, completedAt: null, error: null, backupPath: null, snapshotPath: null,
  };
}

function saveState(state: BuildState): void {
  const dir = path.dirname(HOST_STATE_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(HOST_STATE_FILE, JSON.stringify(state, null, 2), 'utf-8');
}

function appendLog(msg: string): void {
  const dir = path.dirname(LOG_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(LOG_FILE, msg.endsWith('\n') ? msg : msg + '\n', 'utf-8');
}

function tailLog(maxLines: number): string {
  try {
    const content = fs.readFileSync(LOG_FILE, 'utf-8');
    const lines = content.split('\n');
    return lines.slice(-maxLines).join('\n');
  } catch {
    return '';
  }
}

// ─── Backup (safe, standalone, callable any time) ──────────────────────────
// This preserves the user's *live* config across a reinstall — separate from the
// pre-swap binary snapshot taken automatically during every build's "swapping" step.
async function runBackup(logger: pino.Logger): Promise<string> {
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = `${HOST_BACKUP_ROOT}/${ts}`;
  fs.mkdirSync(dir, { recursive: true });

  for (const [src, name] of [
    [HOST_FRR_CONF, 'frr.conf'],
    [HOST_DAEMONS, 'daemons'],
    [HOST_VTYSH_CONF, 'vtysh.conf'],
  ] as const) {
    if (fs.existsSync(src)) fs.copyFileSync(src, `${dir}/${name}`);
  }

  let pkgVersion = 'unknown';
  let enabled = 'unknown';
  try {
    const { stdout } = await nsenter('dpkg-query', ['-W', '-f=${Version}', 'frr']);
    pkgVersion = stdout.trim() || 'unknown';
  } catch {}
  try {
    const { stdout } = await nsenter('systemctl', ['is-enabled', 'frr']);
    enabled = stdout.trim() || 'unknown';
  } catch {}

  const manifest = { timestamp: ts, packageVersion: pkgVersion, serviceEnabled: enabled };
  fs.writeFileSync(`${dir}/manifest.json`, JSON.stringify(manifest, null, 2), 'utf-8');
  logger.info({ dir }, 'FRR config backed up');
  return `/etc/open5gs-nms/frr-source-build-backup/${ts}`;
}

async function verifyAndFinish(): Promise<void> {
  const { active, neighborUp } = await verifyFrr();
  const s = loadState();
  s.status = active ? 'complete' : 'failed';
  s.currentStepLabel = active
    ? (neighborUp ? 'Complete — EIGRP neighbor up' : 'Complete — service active, neighbor not yet confirmed')
    : 'Verification failed — service not active';
  s.completedAt = new Date().toISOString();
  if (!active) s.error = 'systemctl is-active frr did not report active after install';
  saveState(s);
  appendLog(`\n==VERIFY:active=${active} neighborUp=${neighborUp}==\n`);
}

function startBuild(targetTag: string, restoreConfigFrom: string | undefined, snapshotDir: string, logger: pino.Logger): void {
  const scriptDir = path.dirname(RUN_SCRIPT_PATH);
  fs.mkdirSync(scriptDir, { recursive: true });

  // Copy the crash-guard patch out to a real host path before the build script (which runs
  // entirely outside this container, via nsenter) needs it. Only meaningful for the one tag
  // it's verified against — buildFrrSourceScript() itself re-checks targetTag and no-ops the
  // patch step otherwise, this copy is harmless either way.
  let crashGuardPatchPath: string | undefined;
  const extraEigrpdPatchPaths: string[] = [];
  if (targetTag === CRASH_GUARD_PATCH_TAG) {
    try {
      fs.copyFileSync(CRASH_GUARD_PATCH_TEMPLATE, CRASH_GUARD_PATCH_PROC_PATH);
      crashGuardPatchPath = CRASH_GUARD_PATCH_HOST_PATH;
    } catch (err) {
      logger.warn({ err: String(err) }, 'Failed to stage eigrpd crash-guard patch — build will proceed unpatched');
    }

    // Deliberately throws rather than warning. A missing crash-guard patch above leaves a
    // daemon that crashes loudly and gets restarted by watchfrr; a missing dangling-pointer
    // patch leaves one that silently installs a gateway-less nexthop and blackholes part of
    // a prefix, which is far harder to notice. Refusing to start the build is the safer
    // failure, and the build script itself re-checks each file for the same reason.
    for (const name of EXTRA_EIGRPD_PATCH_FILES) {
      fs.copyFileSync(`${__dirname}/../../config/frr-patches/${name}`, `/proc/1/root${BUILD_WORKDIR}/${name}`);
      extraEigrpdPatchPaths.push(`${BUILD_WORKDIR}/${name}`);
    }
  }

  const script = buildFrrSourceScript({
    targetTag, restoreConfigFrom, snapshotDir, crashGuardPatchPath, extraEigrpdPatchPaths,
    // Restoring a previous config already carries forward whatever protocol daemon was
    // enabled — only need to guarantee these two, which mgmtd (mandatory as of FRR 9.0+)
    // and zebra (always required) predate on older, pre-restore daemons files.
    daemonOverrides: { mgmtd: true, zebra: true },
  });
  fs.writeFileSync(RUN_SCRIPT_PATH, script, { mode: 0o755 });

  const logFd = fs.openSync(LOG_FILE, 'a');
  const child = spawn(
    'nsenter',
    ['-t', '1', '-m', '-u', '-i', '-n', '-p', '--', 'bash', `${BUILD_WORKDIR}/run.sh`],
    { stdio: ['ignore', logFd, logFd], detached: true },
  );
  child.unref();
  fs.closeSync(logFd);

  logger.info({ pid: child.pid, targetTag }, 'FRR source build started (detached)');

  // Poll the log file for step-sentinel / terminal lines and update state accordingly.
  // Runs independently of this HTTP request and of the child process handle above.
  const poll = setInterval(() => {
    const state = loadState();
    if (state.status === 'complete' || state.status === 'failed' || state.status === 'rolled_back') {
      clearInterval(poll);
      return;
    }
    let content = '';
    try { content = fs.readFileSync(LOG_FILE, 'utf-8'); } catch { return; }

    const stepMatches = [...content.matchAll(/==STEP:([a-z_]+)==/g)];
    if (stepMatches.length > 0) {
      const lastStep = stepMatches[stepMatches.length - 1][1];
      if (lastStep === 'done') {
        clearInterval(poll);
        verifyAndFinish().catch(err => {
          const s = loadState();
          s.status = 'failed';
          s.currentStepLabel = 'Verification error';
          s.completedAt = new Date().toISOString();
          s.error = String(err);
          saveState(s);
        });
        return;
      }
      if ((FRR_BUILD_STEPS as readonly string[]).includes(lastStep)) {
        const s = loadState();
        s.status = lastStep as FrrBuildStep;
        s.currentStepLabel = lastStep;
        saveState(s);
      }
    }
  }, 3000);
}

// ─── Rollback ───────────────────────────────────────────────────────────────
// No apt fallback — restores the pre-swap binary+config snapshot taken automatically at
// the start of the "swapping" step of the most recent build attempt.
async function runRollback(snapshotPath: string | null, logger: pino.Logger): Promise<{ restored: boolean }> {
  if (!snapshotPath) {
    logger.info('Rollback requested but no snapshot exists — nothing was ever changed, nothing to roll back.');
    return { restored: false };
  }
  appendLog('\n==ROLLBACK:start==\n');
  // snapshotPath is already a real host path (not /proc/1/root-prefixed) — restoreFrrFromSnapshot
  // operates via nsenter on the actual host filesystem, same as the build script itself.
  const result = await restoreFrrFromSnapshot(snapshotPath);
  appendLog(`==ROLLBACK:done restored=${result.restored}==\n`);
  logger.info({ snapshotPath, restored: result.restored }, 'FRR rollback from snapshot complete');
  return result;
}

// ─── Startup reconciliation ─────────────────────────────────────────────────
// If the backend restarted mid-build, figure out from the log file whether the host-side
// build (which keeps running regardless — it's a real nsentered host process) has actually
// finished, rather than leaving stale "in progress" state forever.
export async function reconcileFrrSourceBuildState(logger: pino.Logger): Promise<void> {
  const state = loadState();
  const terminal: BuildStatus[] = ['idle', 'complete', 'failed', 'rolled_back'];
  if (terminal.includes(state.status)) return;

  let content = '';
  try { content = fs.readFileSync(LOG_FILE, 'utf-8'); } catch {
    state.status = 'failed';
    state.error = 'Backend restarted and no build log was found — state unknown';
    saveState(state);
    return;
  }
  if (content.includes('==STEP:done==')) {
    await verifyAndFinish();
  } else {
    logger.warn('Backend restarted while an FRR source build appears to still be in progress on the host — leaving state as-is; check /api/frr/source-build/log');
  }
}

// ─── Router ─────────────────────────────────────────────────────────────────
export function createFrrSourceBuildRouter(logger: pino.Logger, auditLogger: IAuditLogger): Router {
  const router = Router();

  router.get('/status', (_req: Request, res: Response) => {
    const state = loadState();
    res.json({ ...state, log: tailLog(200), defaultTargetTag: DEFAULT_FRR_TAG });
  });

  router.get('/log', (_req: Request, res: Response) => {
    res.type('text/plain').send(tailLog(100000));
  });

  router.get('/log/stream', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/plain');
    res.setHeader('Transfer-Encoding', 'chunked');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    res.write(tailLog(200));

    if (!fs.existsSync(LOG_FILE)) fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    if (!fs.existsSync(LOG_FILE)) fs.writeFileSync(LOG_FILE, '');
    const tail = spawn('tail', ['-f', '-n', '0', LOG_FILE]);
    tail.stdout.on('data', (d: Buffer) => res.write(d));
    tail.stderr.on('data', () => {});
    const cleanup = () => { tail.kill(); };
    _req.on('close', cleanup);
    tail.on('close', () => res.end());
  });

  router.post('/backup', requireAdmin, asyncRoute(async (req: Request, res: Response) => {
    const user = req.user?.username ?? 'unknown';
    try {
      const backupPath = await runBackup(logger);
      const state = loadState();
      state.backupPath = backupPath;
      saveState(state);
      await auditLogger.log({ action: 'frr_source_build_backup', user, details: backupPath, success: true });
      res.json({ ok: true, backupPath });
    } catch (err) {
      await auditLogger.log({ action: 'frr_source_build_backup', user, details: String(err), success: false });
      res.status(500).json({ ok: false, error: String(err) });
    }
  }));

  router.post('/start', requireAdmin, asyncRoute(async (req: Request, res: Response) => {
    const user = req.user?.username ?? 'unknown';
    const targetTag = (req.body?.targetTag && String(req.body.targetTag).trim()) || DEFAULT_FRR_TAG;
    if (!isValidFrrTag(targetTag)) {
      return res.status(400).json({ ok: false, error: 'Invalid target tag — use a plain git tag name (letters, numbers, dots, dashes, underscores only)' });
    }
    const current = loadState();
    if (!['idle', 'complete', 'failed', 'rolled_back'].includes(current.status)) {
      return res.status(409).json({ ok: false, error: `A build is already in progress (status: ${current.status})` });
    }

    // Another module's from-source build already running? They share
    // /var/lib/apt/lists/lock during their dependency step and share the
    // host's memory, and each controller only ever knew about its own build.
    // See otherActiveSourceBuilds().
    const otherBuilds = otherActiveSourceBuilds('frr', Object.fromEntries(
      Object.entries(SOURCE_BUILD_STATE_FILES).map(([n, f]) => {
        try { return [n, JSON.parse(fs.readFileSync(`/proc/1/root${f}`, 'utf-8')) as { status: string }]; }
        catch { return [n, null]; }
      }),
    ));
    if (otherBuilds.length > 0 && req.body?.force !== true) {
      return res.status(409).json({
        ok: false,
        error: `A from-source build is already running for: ${otherBuilds.join(', ')}. ` +
          `They contend for the apt lock and for memory, so run them one at a time. ` +
          `Pass force=true to override.`,
        otherBuilds,
      });
    }

    // Memory pre-flight. A build killed for memory leaves no error in its own
    // log — it stops mid-compile — so refuse up front instead of failing
    // silently ~10 minutes in. See build-resources.ts for the real incident.
    const force = req.body?.force === true;
    let memVerdict;
    try {
      memVerdict = checkBuildMemory(parseMemInfo(fs.readFileSync('/proc/1/root/proc/meminfo', 'utf-8')));
    } catch {
      memVerdict = undefined;   // cannot measure -> do not block
    }
    if (memVerdict && !memVerdict.ok && !force) {
      return res.status(507).json({
        ok: false,
        error: memVerdict.message,
        availableMb: memVerdict.availableMb,
        swapFreeMb: memVerdict.swapFreeMb,
        requiredMb: memVerdict.requiredMb,
      });
    }
    if (memVerdict?.degraded) {
      logger.warn({ availableMb: memVerdict.availableMb, swapFreeMb: memVerdict.swapFreeMb },
        'Starting a from-source build with memory only covered by swap');
    }

    try {
      let backupPath = current.backupPath;
      if (!backupPath || !fs.existsSync(`/proc/1/root${backupPath}`)) {
        backupPath = await runBackup(logger);
      }
      const restoreConfigFrom = backupPath; // real host path — the script runs via nsenter on the actual host

      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      const snapshotPath = `/etc/open5gs-nms/frr-source-build-snapshots/${ts}`; // real host path

      const state: BuildState = {
        status: 'preparing', currentStepLabel: 'preparing', targetTag,
        startedAt: new Date().toISOString(), completedAt: null, error: null,
        backupPath, snapshotPath,
      };
      saveState(state);
      appendLog(`\n==BUILD:start tag=${targetTag} ts=${state.startedAt}==\n`);

      startBuild(targetTag, restoreConfigFrom, snapshotPath, logger);
      await auditLogger.log({ action: 'frr_source_build_start', user, details: `tag=${targetTag}`, success: true });
      res.json({ ok: true, targetTag, backupPath });
    } catch (err) {
      await auditLogger.log({ action: 'frr_source_build_start', user, details: String(err), success: false });
      res.status(500).json({ ok: false, error: String(err) });
    }
  }));

  router.post('/rollback', requireAdmin, asyncRoute(async (req: Request, res: Response) => {
    const user = req.user?.username ?? 'unknown';
    try {
      const state = loadState();
      const result = await runRollback(state.snapshotPath, logger);
      state.status = 'rolled_back';
      state.completedAt = new Date().toISOString();
      saveState(state);
      await auditLogger.log({
        action: 'frr_source_build_rollback', user,
        details: result.restored ? 'restored from pre-swap snapshot' : 'no snapshot existed — nothing was ever changed',
        success: true,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      await auditLogger.log({ action: 'frr_source_build_rollback', user, details: String(err), success: false });
      res.status(500).json({ ok: false, error: String(err) });
    }
  }));

  router.post('/state/reset', requireAdmin, (req: Request, res: Response) => {
    const state = loadState();
    // A build that died without writing a terminal status used to wedge this
    // module permanently: /start refused ("already in progress") and /reset
    // refused ("cannot reset while status is ..."). See canResetBuildState().
    const verdict = canResetBuildState(state.status, state.startedAt ?? null, {
      force: (req.body as { force?: boolean } | undefined)?.force === true,
    });
    if (!verdict.allowed) {
      return res.status(409).json({
        ok: false,
        error: `Cannot reset while a build is running (status: ${state.status}, started ${state.startedAt}). ` +
          `It is treated as stale after ${Math.round(BUILD_STALE_AFTER_MS / 3600000)}h; pass force=true to reset now.`,
      });
    }
    saveState({
      status: 'idle', currentStepLabel: '', targetTag: null,
      startedAt: null, completedAt: null, error: null,
      backupPath: state.backupPath, snapshotPath: state.snapshotPath,
    });
    res.json({ ok: true });
  });

  reconcileFrrSourceBuildState(logger).catch(err =>
    logger.error({ err: String(err) }, 'FRR source-build state reconciliation failed'));

  return router;
}
