import { Router, Request, Response } from 'express';
import { spawn, execFile } from 'child_process';
import { promisify } from 'util';
import pino from 'pino';
import { IHostExecutor } from '../../domain/interfaces/host-executor';
import { AppConfig } from '../../config';
import { requireAdmin } from './middleware/auth-middleware';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { classifyMajorEvent, MAJOR_EVENT_GREP_PATTERNS, parseOpen5gsTimestamp, formatOpen5gsTimestamp } from '../../application/use-cases/major-event-classifier';
import { extractEventDetails } from '../../application/use-cases/log-event-details';
import { asyncRoute } from './middleware/async-route';
import { OPEN5GS_DAEMON_SERVICES } from '../../domain/interfaces/config-repository';
import { SERVICE_UNIT_MAP, ServiceName } from '../../domain/entities/service-status';

const execFileAsync = promisify(execFile);

const ALL_OPEN5GS_SERVICES: readonly string[] = OPEN5GS_DAEMON_SERVICES;

const GENIEACS_SERVICES = ['genieacs-cwmp-access', 'genieacs-nbi-access'];
const GENIEACS_LOG_BASE = '/var/log/genieacs';

// /var/log/open5gs is mounted directly into the container — read it like any local file
const LOG_BASE = '/var/log/open5gs';

// ── Docker log helper — mirrors DockerLogExecutor.getRecentLogs ──────────────
// Uses spawn('docker',...) directly, same as the Unified Logs module.
// Works because /var/run/docker.sock is mounted into the container.
function getDockerLogs(
  containerName: string,
  options: { tail?: number; since?: string; until?: string } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = ['logs', '--timestamps'];
    if (options.tail  !== undefined) args.push('--tail',  String(options.tail));
    if (options.since !== undefined) args.push('--since', options.since);
    if (options.until !== undefined) args.push('--until', options.until);
    if (!options.tail && !options.since) args.push('--tail', '99999');
    args.push(containerName);

    const proc = spawn('docker', args);
    let out = '';
    proc.stdout.on('data', (d: Buffer) => { out += d.toString(); });
    proc.stderr.on('data', (d: Buffer) => { out += d.toString(); }); // docker logs mixes to stderr
    proc.on('close', (code) => {
      if (code === 0 || out.trim()) resolve(out);
      else reject(new Error(`docker logs exited ${code}`));
    });
    proc.on('error', reject);
  });
}

export const createLogDownloadRouter = (
  hostExecutor: IHostExecutor,
  appConfig: AppConfig,
  logger: pino.Logger,
): Router => {
  const router = Router();

  // ── Helpers ─────────────────────────────────────────────────────────────────

  const readLog = async (
    logPath: string,
    range: { type: string; lines?: number; from?: string; to?: string },
  ): Promise<string> => {
    try {
      if (range.type === 'lines') {
        // Read last N lines using Node — no shell needed
        const content = await fs.readFile(logPath, 'utf8');
        const lines   = content.split('\n');
        const n       = Math.min(range.lines || 500, 100000);
        return lines.slice(-n).join('\n');
      } else if (range.type === 'date' && range.from && range.to) {
        const content = await fs.readFile(logPath, 'utf8');
        const from    = new Date(range.from);
        const to      = new Date(range.to);
        const fmt     = (d: Date) => {
          const mm  = String(d.getMonth() + 1).padStart(2, '0');
          const dd  = String(d.getDate()).padStart(2, '0');
          const hh  = String(d.getHours()).padStart(2, '0');
          const min = String(d.getMinutes()).padStart(2, '0');
          const ss  = String(d.getSeconds()).padStart(2, '0');
          return `${mm}/${dd} ${hh}:${min}:${ss}`;
        };
        const fromStr = fmt(from);
        const toStr   = fmt(to);
        return content
          .split('\n')
          .filter(line => {
            const ts = line.slice(0, 14);
            return ts >= fromStr && ts <= toStr;
          })
          .join('\n');
      } else {
        // all — just read the whole file
        return await fs.readFile(logPath, 'utf8');
      }
    } catch {
      return ''; // file doesn't exist or isn't readable
    }
  };

  // ── POST /api/logs/download ──────────────────────────────────────────────────
  router.post('/download', requireAdmin, asyncRoute(async (req: Request, res: Response) => {
    const {
      services = ALL_OPEN5GS_SERVICES,
      source   = 'open5gs',
      range    = { type: 'lines', lines: 500 },
    } = req.body as {
      services?: string[];
      source?:   'open5gs' | 'docker' | 'genieacs';
      range?:    { type: 'lines' | 'date' | 'all'; lines?: number; from?: string; to?: string };
    };

    const ts     = new Date().toISOString().slice(0, 16).replace('T', '-').replace(/:/g, '');
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nms-logs-'));

    try {
      const validServices = source === 'open5gs'
        ? services.filter(s => ALL_OPEN5GS_SERVICES.includes(s))
        : source === 'genieacs'
        ? services.filter(s => GENIEACS_SERVICES.includes(s))
        // Docker source: allowlist container name characters to prevent injection
        // Container names: alphanumeric, hyphens, underscores, dots only
        : services.filter(s => /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(s));

      if (validServices.length === 0) {
        res.status(400).json({ error: 'No valid services specified' });
        return;
      }

      const writtenFiles: string[] = [];

      for (const service of validServices) {
        let content = '';

        if (source === 'open5gs') {
          // Direct read — /var/log/open5gs is mounted into the container
          content = await readLog(`${LOG_BASE}/${service}.log`, range);
        } else if (source === 'genieacs') {
          // Direct read — /var/log/genieacs is mounted into the container
          content = await readLog(`${GENIEACS_LOG_BASE}/${service}.log`, range);
        } else {
          // Docker logs — spawn docker directly, same as Unified Logs module
          try {
            if (range.type === 'lines') {
              content = await getDockerLogs(service, { tail: range.lines || 500 });
            } else if (range.type === 'date' && range.from && range.to) {
              content = await getDockerLogs(service, { since: range.from, until: range.to });
            } else {
              content = await getDockerLogs(service, {});
            }
          } catch (dockerErr) {
            logger.warn({ service, err: String(dockerErr) }, 'docker logs failed for service');
            content = '';
          }
        }

        if (content.trim()) {
          await fs.writeFile(path.join(tmpDir, `${service}.log`), content, 'utf8');
          writtenFiles.push(service);
        }
      }

      if (writtenFiles.length === 0) {
        res.status(404).json({ error: 'No log content found for the specified range' });
        return;
      }

      if (writtenFiles.length === 1) {
        const content = await fs.readFile(path.join(tmpDir, `${writtenFiles[0]}.log`), 'utf8');
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${writtenFiles[0]}-${ts}.log"`);
        res.send(content);
      } else {
        // Use execFile — no shell, args passed as argv, immune to injection
        const tarPath  = path.join(os.tmpdir(), `open5gs-logs-${ts}.tar.gz`);
        const fileArgs = writtenFiles.map(f => `${f}.log`);
        try {
          await execFileAsync('tar', ['-czf', tarPath, '-C', tmpDir, ...fileArgs]);
        } catch (tarErr) {
          throw new Error(`tar failed: ${tarErr}`);
        }

        const tarBuffer = await fs.readFile(tarPath);
        res.setHeader('Content-Type', 'application/gzip');
        res.setHeader('Content-Disposition', `attachment; filename="open5gs-logs-${ts}.tar.gz"`);
        res.send(tarBuffer);
        await fs.unlink(tarPath).catch(() => {});
      }
    } catch (err) {
      logger.error({ err: String(err) }, 'Log download failed');
      if (!res.headersSent) res.status(500).json({ error: 'Failed to prepare log download' });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }));

  // ── GET /api/logs/debug-bundle ───────────────────────────────────────────────
  router.get('/debug-bundle', requireAdmin, asyncRoute(async (_req: Request, res: Response) => {
    const ts         = new Date().toISOString().slice(0, 16).replace('T', '-').replace(/:/g, '');
    const bundleName = `open5gs-debug-bundle-${ts}`;
    const tmpDir     = path.join(os.tmpdir(), bundleName);

    try {
      await fs.mkdir(path.join(tmpDir, 'open5gs-logs'), { recursive: true });
      await fs.mkdir(path.join(tmpDir, 'nms-logs'),     { recursive: true });
      await fs.mkdir(path.join(tmpDir, 'configs'),      { recursive: true });
      await fs.mkdir(path.join(tmpDir, 'system'),       { recursive: true });

      // ── 1. Open5GS logs — direct read from mounted /var/log/open5gs ─────────
      logger.info('Debug bundle: collecting Open5GS logs');
      for (const service of ALL_OPEN5GS_SERVICES) {
        const content = await readLog(`${LOG_BASE}/${service}.log`, { type: 'all' });
        if (content) {
          await fs.writeFile(
            path.join(tmpDir, 'open5gs-logs', `${service}.log`),
            content, 'utf8',
          );
        }
      }

      // ── 2. NMS container logs — spawn docker directly (same as Unified Logs) ──
      logger.info('Debug bundle: collecting NMS logs');
      let nmsLogs = '';
      try {
        nmsLogs = await getDockerLogs('open5gs-nms-backend', { tail: 5000 });
      } catch {
        nmsLogs = 'Docker logs unavailable';
      }
      await fs.writeFile(path.join(tmpDir, 'nms-logs', 'nms-backend.log'), nmsLogs, 'utf8');

      // Audit log — mounted via appConfig.logDir
      const auditContent = await fs.readFile(
        path.join(appConfig.logDir, 'audit.json'), 'utf8',
      ).catch(() => '[]');
      await fs.writeFile(path.join(tmpDir, 'nms-logs', 'audit.json'), auditContent, 'utf8');

      // ── 3. Open5GS configs — /etc/open5gs is mounted into the container ──────
      logger.info('Debug bundle: collecting configs');
      for (const svc of ALL_OPEN5GS_SERVICES) {
        const cfgContent = await fs.readFile(
          path.join(appConfig.configPath, `${svc}.yaml`), 'utf8',
        ).catch(() => '');
        if (cfgContent) {
          await fs.writeFile(
            path.join(tmpDir, 'configs', `${svc}.yaml`),
            cfgContent, 'utf8',
          );
        }
      }

      // ── 4. System info — still needs nsenter for host-level info ─────────────
      logger.info('Debug bundle: collecting system info');

      const sysInfo = await hostExecutor.executeCommand('bash', ['-c',
        `echo "=== uname -a ===" && uname -a && echo && echo "=== OS Release ===" && (lsb_release -a 2>/dev/null || cat /etc/os-release) && echo && echo "=== Uptime ===" && uptime && echo && echo "=== Disk Usage ===" && df -h && echo && echo "=== Memory ===" && free -h`,
      ]);
      await fs.writeFile(path.join(tmpDir, 'system', 'os-info.txt'), sysInfo.stdout, 'utf8');

      const ifaceResult = await hostExecutor.executeCommand('bash', ['-c', 'ip addr show 2>/dev/null || true']);
      await fs.writeFile(path.join(tmpDir, 'system', 'interfaces.txt'), ifaceResult.stdout, 'utf8');

      const routeResult = await hostExecutor.executeCommand('bash', ['-c', 'ip route show 2>/dev/null || true']);
      await fs.writeFile(path.join(tmpDir, 'system', 'routes.txt'), routeResult.stdout, 'utf8');

      let statusOutput = '';
      for (const svc of ALL_OPEN5GS_SERVICES) {
        // sepp1's unit is open5gs-seppd, so use the unit map, not `open5gs-${svc}d`.
        const unit = SERVICE_UNIT_MAP[svc as ServiceName] ?? `open5gs-${svc}d`;
        const r = await hostExecutor.executeCommand('bash', ['-c',
          `echo "=== ${unit} ===" && systemctl status ${unit} 2>&1 | head -20 && echo`,
        ]);
        statusOutput += r.stdout;
      }
      await fs.writeFile(path.join(tmpDir, 'system', 'systemctl-status.txt'), statusOutput, 'utf8');

      const verResult = await hostExecutor.executeCommand('bash', ['-c',
        // The core is source-built on both stacks, so dpkg knows nothing about
        // it; ask the binary, and record which stack this host runs.
        `open5gs-nrfd -v 2>&1 | head -3; echo; echo "stack.json:"; cat /etc/open5gs-nms/stack.json 2>/dev/null || echo "(absent: legacy core)"; echo; dpkg -l 2>/dev/null | grep -E 'open5gs|kamailio' | head -20 || true`,
      ]);
      await fs.writeFile(path.join(tmpDir, 'system', 'open5gs-version.txt'), verResult.stdout, 'utf8');

      const iptResult = await hostExecutor.executeCommand('bash', ['-c',
        `iptables -t nat -L -n -v 2>/dev/null || echo "iptables not available"`,
      ]);
      await fs.writeFile(path.join(tmpDir, 'system', 'iptables-nat.txt'), iptResult.stdout, 'utf8');

      // ── 5. README ────────────────────────────────────────────────────────────
      const readme = [
        'Open5GS NMS Debug Bundle',
        `Generated: ${new Date().toISOString()}`,
        '',
        'Directory Structure:',
        '  open5gs-logs/   - Open5GS network function log files (full)',
        '  nms-logs/       - NMS backend and audit logs',
        '  configs/        - Open5GS NF configuration files',
        '  system/         - OS info, interfaces, routes, service status, iptables',
        '',
        `Services: ${ALL_OPEN5GS_SERVICES.join(', ')}`,
        '',
        'Attach this file to GitHub issues when reporting problems.',
      ].join('\n');
      await fs.writeFile(path.join(tmpDir, 'README.txt'), readme, 'utf8');

      // Use execFile — no shell, args passed as argv, immune to injection
      logger.info('Debug bundle: creating archive');
      const tarPath = path.join(os.tmpdir(), `${bundleName}.tar.gz`);
      try {
        await execFileAsync('tar', ['-czf', tarPath, '-C', os.tmpdir(), bundleName]);
      } catch (tarErr) {
        throw new Error(`tar failed: ${tarErr}`);
      }

      const tarBuffer = await fs.readFile(tarPath);
      res.setHeader('Content-Type', 'application/gzip');
      res.setHeader('Content-Disposition', `attachment; filename="${bundleName}.tar.gz"`);
      res.send(tarBuffer);

      logger.info({ file: `${bundleName}.tar.gz`, size: tarBuffer.length }, 'Debug bundle sent');
      await fs.unlink(tarPath).catch(() => {});

    } catch (err) {
      logger.error({ err: String(err) }, 'Debug bundle generation failed');
      if (!res.headersSent) res.status(500).json({ error: 'Failed to generate debug bundle' });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }));

  // Bounded read + grep, same rationale as LogStreamingUseCase.getGreppedLogs: grep must
  // scan sequentially from byte 0, which is fast only when the file is page-cached — on a
  // multi-GB log that's evicting its own older pages constantly, a cold full-file grep
  // measured 12-17s on this host. `tail -c <bytes>` seeks near the end instead (measured
  // ~0.5-1s for several hundred MB), piped into grep so only that bounded window is
  // scanned. No nsenter needed here — /var/log/open5gs is bind-mounted directly into this
  // container (see LOG_BASE above).
  const GREP_TAIL_BYTES = 300 * 1024 * 1024;
  function grepTail(logPath: string, pattern: string, tailBytes: number, timeoutMs: number): Promise<string> {
    return new Promise((resolve) => {
      const tail = spawn('tail', ['-c', String(tailBytes), logPath]);
      const grep = spawn('grep', ['-a', '-E', pattern]);
      // grep.stdin can EPIPE if grep exits before tail finishes writing — without this
      // handler that's an unhandled 'error' event, which crashes the whole process.
      grep.stdin.on('error', () => {});
      tail.stdout.pipe(grep.stdin);
      tail.on('error', () => grep.stdin.end());

      let out = '';
      grep.stdout.on('data', (d: Buffer) => { out += d.toString(); });
      const timer = setTimeout(() => { tail.kill(); grep.kill(); resolve(out); }, timeoutMs);
      grep.on('close', () => { clearTimeout(timer); resolve(out); });
      grep.on('error', () => { clearTimeout(timer); resolve(out); });
    });
  }

  // Finds one exact line (by fixed-string match, not regex) within the same bounded tail
  // window and returns it with `before`/`after` lines of surrounding context, using grep's
  // own -B/-A rather than pulling the whole window into JS — grep streams, so this stays
  // cheap even though the bounded window itself can be a few hundred MB / millions of lines.
  // -F treats the search string as literal (log messages can contain regex-special chars
  // like [ ] and .); -m 1 stops at the first match so a repeated exact line+timestamp
  // (astronomically unlikely, but not impossible) doesn't return multiple context blocks.
  function grepContext(
    logPath: string, searchLine: string, before: number, after: number, tailBytes: number, timeoutMs: number,
  ): Promise<string> {
    return new Promise((resolve) => {
      const tail = spawn('tail', ['-c', String(tailBytes), logPath]);
      const grep = spawn('grep', ['-a', '-n', '-F', '-B', String(before), '-A', String(after), '-m', '1', '--', searchLine]);
      // -m 1 means grep exits as soon as it finds the match (plus trailing -A context),
      // often well before tail is done writing — without this handler that EPIPE is an
      // unhandled 'error' event, which crashes the whole Node process, not just this request.
      grep.stdin.on('error', () => {});
      tail.stdout.pipe(grep.stdin);
      tail.on('error', () => grep.stdin.end());

      let out = '';
      grep.stdout.on('data', (d: Buffer) => { out += d.toString(); });
      const timer = setTimeout(() => { tail.kill(); grep.kill(); resolve(out); }, timeoutMs);
      grep.on('close', () => { clearTimeout(timer); resolve(out); });
      grep.on('error', () => { clearTimeout(timer); resolve(out); });
    });
  }

  // ── GET /api/logs/context ────────────────────────────────────────────────────
  // "Show me this Major Events line in its raw log file" — locates the exact line (matched
  // by reconstructing its original MM/DD HH:MM:SS.mmm prefix + message text) and returns it
  // plus surrounding context lines, with the index of the matched line so the frontend can
  // highlight it.
  router.get('/context', asyncRoute(async (req: Request, res: Response) => {
    try {
      const service = String(req.query.service || '');
      if (!(service in MAJOR_EVENT_GREP_PATTERNS)) {
        return void res.status(400).json({ error: 'Unsupported service' });
      }
      const ts = String(req.query.ts || '');
      const message = String(req.query.message || '');
      const before = Math.max(0, Math.min(300, parseInt(req.query.before as string) || 50));
      const after = Math.max(0, Math.min(300, parseInt(req.query.after as string) || 50));

      const rawPrefix = formatOpen5gsTimestamp(ts);
      if (!rawPrefix || !message) {
        return void res.status(400).json({ error: 'Invalid timestamp or message' });
      }
      const searchLine = `${rawPrefix}: ${message}`;

      const logPath = `${LOG_BASE}/${service}.log`;
      const output = await grepContext(logPath, searchLine, before, after, GREP_TAIL_BYTES, 20000);

      if (!output.trim()) {
        return void res.status(404).json({
          error: 'Could not find this line in the log — it may have rotated out of the recent window',
        });
      }

      // grep -n -B/-A prefixes each line with "LINENO:" for the match, "LINENO-" for context.
      const parsed = output.split('\n').filter(l => l.length > 0).map(l => {
        const m = l.match(/^\d+([:-])(.*)$/s);
        if (!m) return { line: l, isMatch: false };
        return { line: m[2], isMatch: m[1] === ':' };
      });

      const matchIndex = parsed.findIndex(p => p.isMatch);
      const allLines = parsed.map(p => p.line);
      const details = extractEventDetails(allLines, matchIndex);
      res.json({ service, lines: allLines, matchIndex, details });
    } catch (err) {
      logger.error({ err: String(err) }, 'Failed to get log context');
      res.status(500).json({ error: 'Failed to get log context' });
    }
  }));

  // ── GET /api/logs/recent-radios?days=3 ───────────────────────────────────────
  // Radios actually seen (via a radio_connect/radio_disconnect event) in the last N days —
  // NOT every radio ever tagged or currently live, since a radio that changed IP or hasn't
  // connected in weeks shouldn't clutter a "recent radios" picker. Reuses the same grep
  // approach as the Major Events view: scans mme.log/amf.log directly for the known
  // connect/disconnect line shapes rather than tailing a fixed line count (which would miss
  // low-traffic radios entirely on a chatty host).
  router.get('/recent-radios', asyncRoute(async (req: Request, res: Response) => {
    try {
      const days = Math.max(1, Math.min(30, parseInt(req.query.days as string) || 3));
      const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;

      const radioPatterns: Record<string, string> = {
        mme: MAJOR_EVENT_GREP_PATTERNS.mme,
        amf: MAJOR_EVENT_GREP_PATTERNS.amf,
      };

      const lastSeen = new Map<string, { lastSeen: string; lastEvent: string }>();

      // Sequential, not parallel — concurrent large reads contend for disk I/O and end up
      // slower than one-at-a-time (measured directly on this host).
      for (const [service, pattern] of Object.entries(radioPatterns)) {
        const logPath = `${LOG_BASE}/${service}.log`;
        const stdout = await grepTail(logPath, pattern, GREP_TAIL_BYTES, 20000);

        for (const line of stdout.split('\n')) {
          if (!line.trim()) continue;
          const event = classifyMajorEvent(line, service);
          if (!event || !event.radioIp) continue;
          if (event.type !== 'radio_connect' && event.type !== 'radio_disconnect') continue;

          const ts = parseOpen5gsTimestamp(line);
          if (!ts || new Date(ts).getTime() < cutoff) continue;

          const existing = lastSeen.get(event.radioIp);
          if (!existing || new Date(ts).getTime() > new Date(existing.lastSeen).getTime()) {
            lastSeen.set(event.radioIp, { lastSeen: ts, lastEvent: event.type });
          }
        }
      }

      const radios = [...lastSeen.entries()]
        .map(([ip, v]) => ({ ip, ...v }))
        .sort((a, b) => new Date(b.lastSeen).getTime() - new Date(a.lastSeen).getTime());

      res.json({ days, radios });
    } catch (err) {
      logger.error({ err: String(err) }, 'Failed to compute recent radios');
      res.status(500).json({ error: 'Failed to compute recent radios' });
    }
  }));

  return router;
};
