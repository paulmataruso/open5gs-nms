/**
 * Auto-Configuration (env-driven) — status, dry-run and manual trigger.
 *
 * NOT the same thing as `/api/auto-config`, which is the manual
 * Auto-Configuration Wizard the operator drives from a form. This one is the
 * `AUTOCONFIG_*` env-var feature: the operator declares an address range in
 * `.env`, runs `docker compose up`, and the whole deployment addresses and
 * configures itself.
 */

import { Router, Request, Response } from 'express';
import type pino from 'pino';
import { requireAdmin } from './middleware/auth-middleware';
import type { AutoconfigOrchestrator } from '../../application/use-cases/autoconfig/autoconfig-orchestrator';
import { readManifest } from '../../application/use-cases/autoconfig/autoconfig-orchestrator';
import {
  readAutoconfigEnv, buildAutoconfigContext, allocateAddresses, describePlan,
} from '../../domain/services/autoconfig-plan';
import { probeAddresses, describeProbe, LivenessProbeResult } from '../../domain/services/address-liveness';
import {
  modulesToInstall, unknownModuleNames, ipPlanEntriesFor, allocateWithLazyProbe,
  excludeKnownAddresses,
} from '../../domain/services/autoconfig-apply';
import { HostLivenessRunner, ensureHostArping, listBoundAddresses } from '../../infrastructure/network/secondary-address';
import { detectMainInterface } from '../../infrastructure/network/main-interface';
import { asyncRoute } from './middleware/async-route';
import { readAutoconfigMode, readAutoconfigL3Env } from '../../domain/services/autoconfig-l3';
import { previewL3 } from '../../application/use-cases/autoconfig/autoconfig-l3-network';
import { hostL3ReadPort } from '../../application/use-cases/autoconfig/autoconfig-l3-host-port';
import { parseAutoconfigOverrides, mergeOverrides } from '../../domain/services/autoconfig-overrides';
import type { L3ReadPort } from '../../application/use-cases/autoconfig/autoconfig-l3-network';

/** A body with at least one field means "use these settings"; none means ".env". */
function hasBody(body: unknown): boolean {
  return !!body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).length > 0;
}

export interface AutoconfigRouterDeps {
  /** The env `.env` provides. Injected for tests; never written. */
  env?: Record<string, string | undefined>;
  /** The host read port for the L3 preview. Injected for tests. */
  l3ReadPort?: () => L3ReadPort;
}

export function createAutoconfigRouter(
  orchestrator: AutoconfigOrchestrator,
  logger: pino.Logger,
  deps: AutoconfigRouterDeps = {},
): Router {
  const router = Router();
  const baseEnv = (): Record<string, string | undefined> => deps.env ?? process.env;
  const l3Port = deps.l3ReadPort ?? ((): L3ReadPort => hostL3ReadPort(readManifest));

  /**
   * The page's preview: the same read-only L3 dry run as GET /plan, with the
   * settings from the body merged over `.env` for this request only.
   */
  router.post('/plan', requireAdmin, asyncRoute(async (req: Request, res: Response) => {
    const parsed = parseAutoconfigOverrides(req.body);
    if (!parsed.ok) return res.status(400).json({ error: 'Invalid Auto-Configuration settings', errors: parsed.errors });
    try {
      const env = mergeOverrides(baseEnv(), parsed.overrides);
      const preview = await previewL3(env, l3Port());
      return res.status(preview.ok ? 200 : 400).json({
        ...preview,
        ipPlanEntries: preview.plan ? ipPlanEntriesFor(preview.plan) : undefined,
        modules: modulesToInstall(env),
      });
    } catch (err) {
      logger.error({ err: String(err) }, 'autoconfig: dry run (page settings) failed');
      return res.status(500).json({ error: String(err) });
    }
  }));

  router.get('/status', (_req: Request, res: Response) => {
    const env = readAutoconfigEnv(process.env);
    const mode = readAutoconfigMode(process.env);
    const l3 = readAutoconfigL3Env(process.env);
    res.json({
      enabled: env.enabled,
      mode: mode.mode,
      ...(mode.error ? { modeError: mode.error } : {}),
      // The routed settings, reported only in L3 mode so an L2 status is not
      // cluttered with fields that do nothing there.
      ...(mode.mode === 'l3' ? {
        l3Request: {
          serviceSubnet: l3.serviceSubnet,
          transitInterface: l3.transitInterface ?? (l3.singleNic ? '(the management interface)' : null),
          transitAddress: l3.transitAddress,
          singleNic: l3.singleNic,
          ospfArea: l3.ospfArea,
          ospfPriority: l3.ospfPriority,
          ospfRouterId: l3.ospfRouterId ?? '(the transit address)',
          secgwPoolSize: l3.secgwPoolSize,
          collisionCheck: 'routes+ospf+local-interfaces',
        },
      } : {}),
      request: {
        interfaceName: env.interfaceName,
        startIp: env.startIp,
        gateway: env.gateway,
        subnet: env.subnet,
        secgwPoolSize: env.secgwPoolSize,
        collisionCheck: env.skipIpCheck ? 'skipped' : 'ping+arp',
      },
      modules: modulesToInstall(process.env),
      unknownModules: unknownModuleNames(process.env),
      run: orchestrator.getRunState(),
      // Names the module currently installing, so the longest phase is not an
      // opaque wait.
      active: orchestrator.getSubState(),
      // Says plainly why an ENABLED feature is not running, rather than
      // leaving an operator to wonder at an idle status.
      bootRun: orchestrator.bootRunSkippable(),
      manifest: readManifest(),
    });
  });

  /**
   * Dry run: probe and allocate, change nothing.
   *
   * Worth having as its own route rather than only as a side effect of a real
   * run — an operator can see exactly which addresses would be taken, and
   * which are already occupied, before enabling anything.
   */
  router.get('/plan', asyncRoute(async (_req: Request, res: Response) => {
    try {
      const mode = readAutoconfigMode(process.env);
      if (mode.error) return res.status(400).json({ error: mode.error });
      if (mode.mode === 'l3') {
        // Read-only by construction: previewL3 is handed only the read port.
        const preview = await previewL3(process.env, hostL3ReadPort(readManifest));
        return res.status(preview.ok ? 200 : 400).json({
          ...preview,
          ipPlanEntries: preview.plan ? ipPlanEntriesFor(preview.plan) : undefined,
          modules: modulesToInstall(process.env),
        });
      }
      const env = readAutoconfigEnv(process.env);
      let iface = env.interfaceName;
      if (!iface) {
        const main = await detectMainInterface();
        if (!main) {
          return res.status(400).json({
            error: 'No interface owns the default IPv4 route, and AUTOCONFIG_INTERFACE is not set.',
          });
        }
        iface = main.name;
      }

      const ctxRes = buildAutoconfigContext({ ...env, interfaceName: iface });
      if (!ctxRes.ok) {
        return res.status(400).json({ error: 'Invalid Auto-Configuration settings', errors: ctxRes.errors });
      }

      // This mirrors a real run exactly -- the same exclusion of addresses
      // already on the interface, and the same collision-check opt-out. A
      // preview that probed when the run would not (or vice versa) would show
      // the operator addresses they are not going to get, and one without the
      // exclusion would offer them the management address.
      const ctx = excludeKnownAddresses(
        ctxRes.context,
        await listBoundAddresses(iface).catch(() => [] as string[]),
      );

      if (!env.skipIpCheck) await ensureHostArping();
      const runner = new HostLivenessRunner(iface);
      const merged = new Map<string, LivenessProbeResult>();
      let probed = 0;
      let alloc: ReturnType<typeof allocateAddresses>;

      if (env.skipIpCheck) {
        alloc = allocateAddresses(ctx, () => false);
      } else {
        const outcome = await allocateWithLazyProbe(
          ctx.candidates,
          ctx.minimumNeeded,
          {
            probe: async ips => {
              const results = await probeAddresses(runner, ips);
              return { taken: new Set([...results.values()].filter(r => r.taken).map(r => r.ip)), results };
            },
            allocate: isTaken => allocateAddresses(ctx, isTaken),
            ok: r => r.ok,
          },
        );
        for (const batch of outcome.probeResults) for (const [ip, r] of batch) merged.set(ip, r);
        probed = outcome.windowProbed;
        alloc = outcome.result;
      }

      if (!alloc.ok) {
        return res.status(400).json({
          error: 'Not enough free addresses in the given range',
          errors: alloc.errors,
          collisionCheck: env.skipIpCheck ? 'skipped' : 'ping+arp',
          probeReport: env.skipIpCheck ? undefined : describeProbe(merged),
          probeMethodsUnavailable: [...runner.unavailable],
        });
      }

      res.json({
        mode: 'l2',
        interfaceName: iface,
        plan: alloc.plan,
        ipPlanEntries: ipPlanEntriesFor(alloc.plan),
        modules: modulesToInstall(process.env),
        collisionCheck: env.skipIpCheck ? 'skipped' : 'ping+arp',
        addressesProbed: probed,
        candidatesAvailable: ctx.candidates.length,
        probeReport: env.skipIpCheck
          ? 'AUTOCONFIG_SKIP_IP_CHECK=true — no address was confirmed free.'
          : describeProbe(merged),
        probeMethodsUnavailable: [...runner.unavailable],
        report: describePlan(alloc.plan),
        dryRun: true,
      });
    } catch (err) {
      logger.error({ err: String(err) }, 'autoconfig: dry run failed');
      res.status(500).json({ error: String(err) });
    }
  }));

  /**
   * Manual trigger.
   *
   * Forces past `AUTOCONFIG_ENABLED`, which governs the boot-time run only --
   * so an operator can preview with /plan and then run it, without editing
   * .env and restarting the backend, and without arming it for every future
   * boot. The addressing settings are still required.
   */
  // requireAdmin: the highest-blast-radius route in the application. It
  // forces past AUTOCONFIG_ENABLED and runs the whole orchestrator -- probing
  // addresses, binding secondary addresses on the real NIC, writing a netplan
  // drop-in, installing thirteen modules over roughly an hour, configuring
  // them and restarting the core. It was the only destructive
  // module-lifecycle route in the codebase with no admin guard, against 340
  // write routes that had one.
  router.post('/start', requireAdmin, (req: Request, res: Response) => {
    const user = req.user?.username ?? 'unknown';
    // An optional body carries the page's settings (routed mode only). They
    // are validated here and applied to this run alone; with no body the run
    // uses .env exactly as before.
    let overrides: Record<string, string> | undefined;
    if (hasBody(req.body)) {
      const parsed = parseAutoconfigOverrides(req.body);
      if (!parsed.ok) return res.status(400).json({ error: 'Invalid Auto-Configuration settings', errors: parsed.errors });
      overrides = parsed.overrides;
    }
    const started = orchestrator.start(user, { force: true, ...(overrides ? { overrides } : {}) });
    if (!started.started) return res.status(409).json({ error: started.reason });
    res.json({ started: true, run: orchestrator.getRunState() });
  });

  return router;
}
