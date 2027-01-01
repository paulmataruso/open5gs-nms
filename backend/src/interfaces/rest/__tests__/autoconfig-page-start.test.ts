// Auto-Configuration started from the NMS page: POST /start and POST /plan
// take the routed settings as a JSON body, validated strictly, merged over
// .env for that one run — and process.env is never written.
import type { Request, Response } from 'express';
import type pino from 'pino';
import { parseAutoconfigOverrides, L3_OVERRIDE_KEYS } from '../../../domain/services/autoconfig-overrides';
import type { L3ReadPort } from '../../../application/use-cases/autoconfig/autoconfig-l3-network';

// The orchestrator module pulls in every module controller; only its
// readManifest is reached here, so stub the heavy imports.
jest.mock('../frr-controller', () => ({}));
jest.mock('../../../application/use-cases/autoconfig/module-initial-config', () => ({}));
jest.mock('../bind-controller', () => ({}));
jest.mock('../../../application/use-cases/autoconfig/autoconfig-orchestrator', () => ({ readManifest: (): null => null }));

import { createAutoconfigRouter } from '../autoconfig-controller';

const GOOD = {
  mode: 'l3', serviceSubnet: '10.0.75.0/24', managementInterface: 'ens18', singleNic: true,
  ospfArea: '0', ospfPriority: '0', mcc: '001', mnc: '01',
};

describe('parseAutoconfigOverrides', () => {
  it('maps a single-NIC body onto the AUTOCONFIG_* variables', () => {
    const r = parseAutoconfigOverrides(GOOD);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.overrides).toMatchObject({
      AUTOCONFIG_MODE: 'l3', AUTOCONFIG_SERVICE_SUBNET: '10.0.75.0/24', AUTOCONFIG_INTERFACE: 'ens18',
      AUTOCONFIG_TRANSIT_INTERFACE: '', AUTOCONFIG_L3_SINGLE_NIC: 'true', AUTOCONFIG_OSPF_PRIORITY: '0',
      AUTOCONFIG_MCC: '001', AUTOCONFIG_MNC: '01',
    });
  });

  it('defines every L3 variable, so a stale .env value cannot leak into the run', () => {
    const r = parseAutoconfigOverrides({ mode: 'l3', serviceSubnet: '10.0.75.0/24', singleNic: true });
    if (!r.ok) throw new Error(r.errors.join());
    for (const k of L3_OVERRIDE_KEYS) expect(k in r.overrides).toBe(true);
    // PLMN left out means .env's still applies.
    expect('AUTOCONFIG_MCC' in r.overrides).toBe(false);
  });

  it.each([
    [{ ...GOOD, mode: 'l2' }, /mode must be "l3"/],
    [{ ...GOOD, serviceSubnet: '10.0.75.5/24' }, /not a network address/],
    [{ ...GOOD, serviceSubnet: '10.0.0.0/8' }, /out of range/],
    [{ ...GOOD, serviceSubnet: undefined }, /serviceSubnet is required/],
    [{ ...GOOD, ospfPriority: '300' }, /ospfPriority/],
    [{ ...GOOD, ospfArea: 'backbone' }, /ospfArea/],
    [{ ...GOOD, ospfRouterId: '1.2.3' }, /ospfRouterId/],
    [{ ...GOOD, managementInterface: 'eth0; rm -rf /' }, /managementInterface/],
    [{ ...GOOD, singleNic: 'yes' }, /singleNic must be true or false/],
    [{ ...GOOD, singleNic: false }, /transitInterface is required/],
    [{ ...GOOD, singleNic: false, transitInterface: 'ens18' }, /set singleNic/],
    [{ ...GOOD, transitInterface: 'ens19' }, /must be empty or ens18/],
    [{ ...GOOD, mnc: '1' }, /mnc/],
    [{ ...GOOD, mnc: undefined }, /set together/],
    [{ ...GOOD, AUTOCONFIG_MODULES: 'all' }, /unknown field: AUTOCONFIG_MODULES/],
    [{ ...GOOD, serviceSubnet: 42 }, /serviceSubnet/],
  ])('rejects %j', (body, msg) => {
    const r = parseAutoconfigOverrides(body);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join('; ')).toMatch(msg);
  });

  it('accepts a two-NIC body', () => {
    const r = parseAutoconfigOverrides({ mode: 'l3', serviceSubnet: '10.0.75.0/24', transitInterface: 'ens19', transitAddress: '192.168.253.251/24' });
    expect(r.ok && r.overrides.AUTOCONFIG_L3_SINGLE_NIC).toBe('false');
  });
});

// ── the routes ───────────────────────────────────────────────────────────────

interface Layer { route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (req: Request, res: Response, next: (e?: unknown) => void) => unknown }> } }

function fakeRes(): Response & { statusCode: number; body: unknown; done: Promise<void> } {
  let resolve!: () => void;
  const done = new Promise<void>(r => { resolve = r; });
  const res = {
    statusCode: 200, body: undefined as unknown, done,
    status(c: number): unknown { this.statusCode = c; return this; },
    json(b: unknown): unknown { this.body = b; resolve(); return this; },
  };
  return res as unknown as Response & { statusCode: number; body: unknown; done: Promise<void> };
}

interface RouteBody {
  errors?: string[];
  dryRun?: boolean;
  plan?: { services: Array<{ ip: string }>; l3: { transit: Record<string, unknown>; ospf: { routerId: string } } };
}

async function call(router: unknown, method: 'post', path: string, body: unknown, role = 'admin'): Promise<{ status: number; body: RouteBody }> {
  const layer = (router as { stack: Layer[] }).stack.find(l => l.route?.path === path && l.route.methods[method]);
  if (!layer?.route) throw new Error(`no ${method} ${path}`);
  const req = { body, user: { username: 'op', role } } as unknown as Request;
  const res = fakeRes();
  const handlers = layer.route.stack.map(s => s.handle);
  let i = 0;
  const next = (): void => { const h = handlers[i++]; if (h) void h(req, res, next); };
  next();
  await res.done;
  return { status: res.statusCode, body: res.body as RouteBody };
}

const logger = { error: jest.fn(), info: jest.fn() } as unknown as pino.Logger;

function fakeOrchestrator(): { start: jest.Mock; getRunState: jest.Mock } {
  return {
    start: jest.fn(() => ({ started: true })),
    getRunState: jest.fn(() => ({ status: 'running', phases: [], errors: [] })),
  };
}

const ONE_NIC_PORT = (): L3ReadPort => ({
  managementInterface: () => Promise.resolve('ens18'),
  interfaceExists: () => Promise.resolve(true),
  facts: () => Promise.resolve({
    addresses: [{ iface: 'ens18', ip: '172.16.0.50', prefix: 24 }],
    routes: [{ dst: 'default', gateway: '172.16.0.1', dev: 'ens18' }],
    ospfRoutes: null,
  }),
  manifest: () => null,
  planOspf: () => Promise.resolve({ method: 'fresh', refusals: [], commands: [], changes: [] }),
});

describe('POST /api/autoconfig/start with a body', () => {
  const ENV = { AUTOCONFIG_MODE: 'l2', AUTOCONFIG_TRANSIT_INTERFACE: 'ens20', AUTOCONFIG_MCC: '999', AUTOCONFIG_MNC: '70' };

  it('rejects bad input with 400 and starts nothing', async () => {
    const orch = fakeOrchestrator();
    const router = createAutoconfigRouter(orch as never, logger, { env: ENV });
    const r = await call(router, 'post', '/start', { ...GOOD, serviceSubnet: '10.0.75.9/24' });
    expect(r.status).toBe(400);
    expect((r.body.errors ?? []).join()).toMatch(/not a network address/);
    expect(orch.start).not.toHaveBeenCalled();
  });

  it('hands validated settings to the orchestrator for this run and leaves process.env untouched', async () => {
    const before = JSON.stringify(process.env);
    const orch = fakeOrchestrator();
    const router = createAutoconfigRouter(orch as never, logger, { env: ENV });
    const r = await call(router, 'post', '/start', GOOD);
    expect(r.status).toBe(200);
    expect(orch.start).toHaveBeenCalledTimes(1);
    const [user, opts] = orch.start.mock.calls[0] as [string, { force: boolean; overrides: Record<string, string> }];
    expect(user).toBe('op');
    expect(opts.force).toBe(true);
    expect(opts.overrides).toMatchObject({
      AUTOCONFIG_MODE: 'l3', AUTOCONFIG_L3_SINGLE_NIC: 'true', AUTOCONFIG_TRANSIT_INTERFACE: '',
      AUTOCONFIG_MCC: '001', AUTOCONFIG_MNC: '01',
    });
    expect(JSON.stringify(process.env)).toBe(before);
    expect(ENV.AUTOCONFIG_MODE).toBe('l2');
  });

  it('with no body, starts from .env exactly as before', async () => {
    const orch = fakeOrchestrator();
    const router = createAutoconfigRouter(orch as never, logger, { env: ENV });
    await call(router, 'post', '/start', {});
    expect(orch.start).toHaveBeenCalledWith('op', { force: true });
  });

  it('still requires admin', async () => {
    const orch = fakeOrchestrator();
    const router = createAutoconfigRouter(orch as never, logger, { env: ENV });
    const r = await call(router, 'post', '/start', GOOD, 'viewer');
    expect(r.status).toBe(403);
    expect(orch.start).not.toHaveBeenCalled();
  });
});

describe('POST /api/autoconfig/plan — the page preview', () => {
  it('previews a single-NIC plan from the body, read-only', async () => {
    const router = createAutoconfigRouter(fakeOrchestrator() as never, logger, { env: {}, l3ReadPort: ONE_NIC_PORT });
    const r = await call(router, 'post', '/plan', GOOD);
    expect(r.status).toBe(200);
    expect(r.body.dryRun).toBe(true);
    expect(r.body.plan?.l3.transit).toMatchObject({ interfaceName: 'ens18', address: '172.16.0.50', bindAddress: false });
    expect(r.body.plan?.l3.ospf.routerId).toBe('172.16.0.50');
    expect(r.body.plan?.services[0].ip).toBe('10.0.75.1');
  });

  it('rejects bad input with 400', async () => {
    const router = createAutoconfigRouter(fakeOrchestrator() as never, logger, { env: {}, l3ReadPort: ONE_NIC_PORT });
    const r = await call(router, 'post', '/plan', { ...GOOD, ospfPriority: 'x' });
    expect(r.status).toBe(400);
  });
});
