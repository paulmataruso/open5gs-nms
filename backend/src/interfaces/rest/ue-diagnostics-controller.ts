import { Router } from 'express';
import type { UeDiagnosticsUseCase } from '../../application/use-cases/ue-diagnostics';
import type { AudioOptions } from '../../application/use-cases/ue-audio';
import type { IAuditLogger } from '../../domain/interfaces/audit-logger';
import { requireAdmin } from './middleware/auth-middleware';
import { asyncRoute } from './middleware/async-route';

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

export function createUeDiagnosticsRouter(diagnostics: UeDiagnosticsUseCase, audit: IAuditLogger): Router {
  const router = Router();
  // Guarded per route, like every other controller: the admin-guard test reads
  // the guard off each write route, so a router-wide use() is invisible to it.

  router.get('/dependencies', requireAdmin, asyncRoute(async (_req, res) => {
    try { res.json(await diagnostics.dependencies()); }
    catch (e) { res.status(500).json({ error: errorMessage(e) }); }
  }));

  router.post('/dependencies/install', requireAdmin, asyncRoute(async (req, res) => {
    const user = req.user?.username ?? 'unknown';
    try {
      const status = await diagnostics.installDependencies();
      await audit.log({ action: 'pcap_tools_install', user, success: true });
      res.json(status);
    } catch (e) {
      const error = errorMessage(e);
      await audit.log({ action: 'pcap_tools_install', user, success: false, details: error });
      res.status(500).json({ error });
    }
  }));

  router.get('/captures/:id/audio', requireAdmin, asyncRoute(async (req, res) => {
    try {
      res.set('Cache-Control', 'no-store');
      res.json(await diagnostics.audio(req.params.id, text(req.query.stream), Number(req.query.after ?? 0)));
    } catch (e) { res.status(400).json({ error: errorMessage(e) }); }
  }));

  // SRTP material belongs in a transient POST body, never query strings or logs.
  router.post('/captures/:id/audio', requireAdmin, asyncRoute(async (req, res) => {
    try {
      res.set('Cache-Control', 'no-store');
      const body = (req.body ?? {}) as Record<string, unknown>;
      // Only the shape is asserted here. renderAudio() rejects an unknown
      // codec or payload format, and SrtpDecoder validates the suite, key and
      // rollover counter before any of it is used.
      const options: AudioOptions = {
        codec: (body.codec ?? 'auto') as AudioOptions['codec'],
        octetAlign: (body.octetAlign ?? 'auto') as AudioOptions['octetAlign'],
        hfOnly: (body.hfOnly ?? 'auto') as AudioOptions['hfOnly'],
        srtp: body.srtp as AudioOptions['srtp'],
        autoKey: (body.autoKey ?? true) === true,
      };
      res.json(await diagnostics.audio(req.params.id, text(body.stream), Number(body.after ?? 0), options));
    } catch (e) { res.status(400).json({ error: errorMessage(e) }); }
  }));

  router.get('/overview', requireAdmin, asyncRoute(async (_req, res) => {
    try { res.json(await diagnostics.overview()); }
    catch (error) { res.status(500).json({ error: errorMessage(error) }); }
  }));

  router.post('/start', requireAdmin, asyncRoute(async (req, res) => {
    const user = req.user?.username ?? 'unknown';
    try {
      const capture = await diagnostics.start((req.body ?? {}) as Parameters<UeDiagnosticsUseCase['start']>[0]);
      await audit.log({ action: 'pcap_start', user, target: capture.id, success: true, details: capture.scopeDescription });
      res.json({ capture });
    } catch (error) {
      const message = errorMessage(error);
      await audit.log({ action: 'pcap_start', user, success: false, details: message });
      res.status(400).json({ error: message });
    }
  }));

  router.post('/captures/:id/stop', requireAdmin, asyncRoute(async (req, res) => {
    try {
      const capture = await diagnostics.stop(req.params.id);
      await audit.log({ action: 'pcap_stop', user: req.user?.username ?? 'unknown', target: capture.id, success: true });
      res.json({ capture });
    } catch (error) { res.status(400).json({ error: errorMessage(error) }); }
  }));

  router.get('/captures/:id/live', requireAdmin, asyncRoute(async (req, res) => {
    try { res.json(await diagnostics.snapshot(req.params.id, text(req.query.filter))); }
    catch (error) { res.status(400).json({ error: errorMessage(error) }); }
  }));

  return router;
}
