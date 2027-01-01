// A run started from the NMS page uses its own settings for that run only:
// .env (the orchestrator's base env) and process.env are never written, the
// manifest records that the settings came from the page, and a later boot run
// does not re-plan such a deployment from .env.
import { AutoconfigOrchestrator } from '../autoconfig-orchestrator';
import type { AutoconfigManifest } from '../../../../domain/services/autoconfig-apply';

const MANIFEST_PATH = '/proc/1/root/etc/open5gs-nms/autoconfig-manifest.json';
// The manifest the orchestrator reads; null means none. Only that one path is
// faked — every other fs call is the real one.
let fakeManifest: string | null = null;
jest.mock('fs', () => {
  const real = jest.requireActual<typeof import('fs')>('fs');
  return {
    ...real,
    existsSync: (p: string): boolean => (p === MANIFEST_PATH ? fakeManifest !== null : real.existsSync(p)),
    readFileSync: (p: string, o?: unknown): unknown => (p === MANIFEST_PATH ? fakeManifest : (real.readFileSync as (a: unknown, b?: unknown) => unknown)(p, o)),
  };
});

function build(env: Record<string, string>): { orch: AutoconfigOrchestrator; o: { run(user: string): Promise<void>; env: Record<string, string | undefined>; withOrigin(r: AutoconfigManifest['request']): AutoconfigManifest['request']; state: { status: string } }; seen: Array<Record<string, string | undefined>> } {
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const orch = new AutoconfigOrchestrator(
    {} as never, {} as never, {} as never, {} as never, {} as never, 'mongodb://x',
    logger as never, { log: jest.fn() } as never, env,
  );
  const seen: Array<Record<string, string | undefined>> = [];
  const o = orch as unknown as {
    run(user: string): Promise<void>;
    env: Record<string, string | undefined>;
    withOrigin(r: AutoconfigManifest['request']): AutoconfigManifest['request'];
    state: { status: string };
  };
  o.run = jest.fn(() => { seen.push({ ...o.env }); o.state.status = 'complete'; return Promise.resolve(); });
  return { orch, o, seen };
}

const DOTENV = { AUTOCONFIG_ENABLED: 'true', AUTOCONFIG_MODE: 'l3', AUTOCONFIG_SERVICE_SUBNET: '10.0.71.0/24', AUTOCONFIG_TRANSIT_INTERFACE: 'ens19' };
const PAGE = {
  AUTOCONFIG_MODE: 'l3', AUTOCONFIG_SERVICE_SUBNET: '10.0.75.0/24', AUTOCONFIG_TRANSIT_INTERFACE: '',
  AUTOCONFIG_L3_SINGLE_NIC: 'true', AUTOCONFIG_INTERFACE: '', AUTOCONFIG_TRANSIT_ADDRESS: '',
  AUTOCONFIG_OSPF_AREA: '', AUTOCONFIG_OSPF_PRIORITY: '', AUTOCONFIG_OSPF_ROUTER_ID: '',
};

function withManifest(m: Partial<AutoconfigManifest> | null): void {
  fakeManifest = m === null ? null : JSON.stringify(m);
}

afterEach(() => { fakeManifest = null; });

describe('a page-started run', () => {
  it('runs with the page settings merged over .env, and writes neither .env nor process.env', () => {
    const before = JSON.stringify(process.env);
    const dotenv = { ...DOTENV };
    const { orch, seen, o } = build(dotenv);
    expect(orch.start('op', { force: true, overrides: PAGE }).started).toBe(true);
    expect(seen[0]).toMatchObject({ AUTOCONFIG_SERVICE_SUBNET: '10.0.75.0/24', AUTOCONFIG_L3_SINGLE_NIC: 'true', AUTOCONFIG_ENABLED: 'true' });
    expect(dotenv).toEqual(DOTENV);
    expect(JSON.stringify(process.env)).toBe(before);
    // Recorded as a page run, with exactly what the page sent.
    const req = o.withOrigin({ startIp: '', gateway: '', prefix: 32, secgwPoolSize: 8, mode: 'l3' });
    expect(req.origin).toBe('ui');
    expect(req.overrides).toEqual(PAGE);
  });

  it('the next run without settings goes back to .env and is not marked as a page run', () => {
    const { orch, seen, o } = build({ ...DOTENV });
    orch.start('op', { force: true, overrides: PAGE });
    orch.start('op', { force: true });
    expect(seen[1].AUTOCONFIG_SERVICE_SUBNET).toBe('10.0.71.0/24');
    expect(seen[1].AUTOCONFIG_L3_SINGLE_NIC).toBeUndefined();
    expect(o.withOrigin({ startIp: '', gateway: '', prefix: 32, secgwPoolSize: 8 }).origin).toBeUndefined();
  });

  it('does not change the settings of a run already in progress', () => {
    const { orch, o } = build({ ...DOTENV });
    o.run = jest.fn(() => new Promise<void>(() => {})); // never finishes
    orch.start('op', { force: true });
    const second = orch.start('op', { force: true, overrides: PAGE });
    expect(second.started).toBe(false);
    expect(o.env.AUTOCONFIG_SERVICE_SUBNET).toBe('10.0.71.0/24');
  });

  it('a single-NIC page run needs no transit interface', () => {
    const { orch } = build({});
    expect(orch.start('op', { force: true, overrides: PAGE }).started).toBe(true);
  });
});

describe('boot runs after a page-started deployment', () => {
  it('are skipped rather than re-planned from .env', () => {
    withManifest({ appliedAt: '2027-01-01T00:00:00Z', request: { startIp: '', gateway: '', prefix: 32, secgwPoolSize: 8, mode: 'l3', origin: 'ui', overrides: PAGE } });
    const { orch, seen } = build({ ...DOTENV });
    expect(orch.bootRunSkippable()).toMatchObject({ skip: true });
    const r = orch.start('boot');
    expect(r.started).toBe(false);
    expect(r.reason).toMatch(/configured from the NMS/);
    expect(seen).toEqual([]);
  });

  it('still run normally when the last run came from .env', () => {
    withManifest(null);
    const { orch, seen } = build({ ...DOTENV });
    expect(orch.start('boot').started).toBe(true);
    expect(seen).toHaveLength(1);
  });
});
