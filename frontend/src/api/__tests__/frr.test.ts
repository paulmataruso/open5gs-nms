import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * frrApi uses the shared-style instance for most calls, a second one for source-build, and fetch for streamed endpoints. Several calls narrow the response (data.state, data.config, data.parsed) so each is pinned.
 */

const h = vi.hoisted(() => ({
  created: [] as unknown[],
  get: vi.fn(), post: vi.fn(), put: vi.fn(), del: vi.fn(),
}));

vi.mock('axios', () => ({
  default: {
    create: (cfg: unknown) => {
      h.created.push(cfg);
      return { get: h.get, post: h.post, put: h.put, delete: h.del };
    },
  },
}));

import { frrApi, frrSourceBuildApi, FRR_LOG_LEVELS } from '../frr';

const payload = { success: true, marker: 'body' };

beforeEach(() => {
  for (const m of [h.get, h.post, h.put, h.del]) {
    m.mockReset();
    m.mockResolvedValue({ data: payload });
  }
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('instances', () => {
  it('creates /api/frr and /api/frr/source-build clients with credentials', () => {
    expect(h.created).toEqual([
      { baseURL: '/api/frr', withCredentials: true },
      { baseURL: '/api/frr/source-build', withCredentials: true },
    ]);
  });
});

describe('FRR_LOG_LEVELS', () => {
  it('lists the eight syslog levels in severity order', () => {
    // Mirrors the backend list; a drift would make the UI offer a level the API rejects.
    expect([...FRR_LOG_LEVELS]).toEqual([
      'emergencies', 'alerts', 'critical', 'errors',
      'warnings', 'notifications', 'informational', 'debugging',
    ]);
  });
});

describe('whole-body calls', () => {
  it.each([
    ['detect', () => frrApi.detect(), 'get', '/detect'],
    ['interfaces', () => frrApi.interfaces(), 'get', '/interfaces'],
    ['backup', () => frrApi.backup(), 'post', '/migration/backup'],
    ['validateNeighbor', () => frrApi.validateNeighbor(), 'post', '/migration/validate-neighbor'],
    ['createDummies', () => frrApi.createDummies(), 'post', '/migration/dummies'],
    ['advertise', () => frrApi.advertise(), 'post', '/migration/advertise'],
    ['confirm', () => frrApi.confirm(), 'post', '/migration/confirm'],
    ['rollbackFilters', () => frrApi.rollbackFilters(), 'post', '/route-filters/rollback'],
    ['listDummies', () => frrApi.listDummies(), 'get', '/dummy-interfaces'],
    ['discoverUeSubnets', () => frrApi.discoverUeSubnets(), 'get', '/ue-subnets'],
  ] as const)('%s returns response.data', async (_n, call, verb, url) => {
    const r = await (call as () => Promise<unknown>)();
    expect(h[verb]).toHaveBeenCalledWith(url);
    expect(r).toBe(payload);
  });
});

describe('calls that narrow the response', () => {
  const inner = { x: 1 };
  beforeEach(() => {
    h.get.mockResolvedValue({ data: { state: inner, config: 'cfg-text', parsed: inner } });
    h.post.mockResolvedValue({ data: { state: inner } });
  });

  it('getState returns data.state', async () => {
    expect(await frrApi.getState()).toBe(inner);
    expect(h.get).toHaveBeenCalledWith('/state');
  });
  it('resetState POSTs and returns data.state', async () => {
    expect(await frrApi.resetState()).toBe(inner);
    expect(h.post).toHaveBeenCalledWith('/state/reset');
  });
  it('previewConfig returns data.config', async () => {
    expect(await frrApi.previewConfig()).toBe('cfg-text');
    expect(h.get).toHaveBeenCalledWith('/preview-config');
  });
  it('parseRunningConfig returns data.parsed', async () => {
    expect(await frrApi.parseRunningConfig()).toBe(inner);
    expect(h.get).toHaveBeenCalledWith('/parse-running-config');
  });
});

describe('calls with a body', () => {
  it('configure posts the payload unchanged', async () => {
    const p = {
      mgmtInterface: 'ens18', transitInterface: 'ens20', transitCidr: '192.168.253.2/24',
      servicePlaneInterface: 'lo', serviceMappings: [{ service: 'amf', ip: '10.0.0.1', dummyName: 'd0' }],
      protocol: 'ospf', protocolConfig: { area: '0' },
    };
    expect(await frrApi.configure(p)).toBe(payload);
    expect(h.post).toHaveBeenCalledWith('/migration/configure', p);
  });
  it('rewind wraps the phase', async () => {
    expect(await frrApi.rewind('cutover')).toBe(payload);
    expect(h.post).toHaveBeenCalledWith('/migration/rewind', { phase: 'cutover' });
  });
  it('saveFilters wraps the filters', async () => {
    expect(await frrApi.saveFilters([{ a: 1 }])).toBe(payload);
    expect(h.post).toHaveBeenCalledWith('/route-filters', { filters: [{ a: 1 }] });
  });
  it('previewFilters wraps the filters on the preview path', async () => {
    expect(await frrApi.previewFilters([{ a: 1 }])).toBe(payload);
    expect(h.post).toHaveBeenCalledWith('/route-filters/preview', { filters: [{ a: 1 }] });
  });
  it('createDummy posts the body unchanged, omitting advertise when absent', async () => {
    const b = { name: 'dum0', ip: '10.9.0.1', prefix: 32 };
    expect(await frrApi.createDummy(b)).toBe(payload);
    expect(h.post).toHaveBeenCalledWith('/dummy-interfaces', b);
    expect(h.post.mock.calls[0][1]).not.toHaveProperty('advertise');
  });
  it('deleteDummy DELETEs by name', async () => {
    // NOTE: the name is interpolated WITHOUT encodeURIComponent; pinned as-is.
    expect(await frrApi.deleteDummy('dum0')).toBe(payload);
    expect(h.del).toHaveBeenCalledWith('/dummy-interfaces/dum0');
  });
  it('setLogLevel posts the level', async () => {
    expect(await frrApi.setLogLevel('debugging')).toBe(payload);
    expect(h.post).toHaveBeenCalledWith('/log-level', { level: 'debugging' });
  });
});

describe('fetch-based calls never touch axios', () => {
  let f: ReturnType<typeof vi.fn>;
  beforeEach(() => { f = vi.fn().mockReturnValue('resp'); vi.stubGlobal('fetch', f); });
  afterEach(() => {
    for (const m of [h.get, h.post, h.put, h.del]) expect(m).not.toHaveBeenCalled();
  });

  it('reconfigure sends a JSON body with the content-type header', () => {
    expect(frrApi.reconfigure({ a: 1 })).toBe('resp');
    expect(f).toHaveBeenCalledWith('/api/frr/reconfigure', {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ a: 1 }),
    });
  });

  it.each([
    ['installFrr', () => frrApi.installFrr(), '/api/frr/migration/install-frr'],
    ['transit', () => frrApi.transit(), '/api/frr/migration/transit'],
    ['neighbor', () => frrApi.neighbor(), '/api/frr/migration/neighbor'],
    ['cutover', () => frrApi.cutover(), '/api/frr/migration/cutover'],
    ['rollback', () => frrApi.rollback(), '/api/frr/migration/rollback'],
    ['rollbackUeSubnets', () => frrApi.rollbackUeSubnets(), '/api/frr/ue-subnets/rollback'],
  ] as const)('%s', (_n, call, url) => {
    expect((call as () => unknown)()).toBe('resp');
    expect(f).toHaveBeenCalledWith(url, { method: 'POST', credentials: 'include' });
  });

  it('applyUeSubnets wraps subnets in a JSON body', () => {
    const subnets = [{ subnet: '10.45.0.0/16', dev: 'ogstun' }];
    expect(frrApi.applyUeSubnets(subnets)).toBe('resp');
    expect(f).toHaveBeenCalledWith('/api/frr/ue-subnets/apply', {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ subnets }),
    });
  });

  it('streamLog is a credentialed GET (no method key)', () => {
    expect(frrSourceBuildApi.streamLog()).toBe('resp');
    expect(f).toHaveBeenCalledWith('/api/frr/source-build/log/stream', { credentials: 'include' });
  });
});

describe('frrSourceBuildApi', () => {
  it.each([
    ['getStatus', () => frrSourceBuildApi.getStatus(), 'get', '/status'],
    ['backup', () => frrSourceBuildApi.backup(), 'post', '/backup'],
    ['rollback', () => frrSourceBuildApi.rollback(), 'post', '/rollback'],
    ['resetState', () => frrSourceBuildApi.resetState(), 'post', '/state/reset'],
  ] as const)('%s returns response.data', async (_n, call, verb, url) => {
    const r = await (call as () => Promise<unknown>)();
    expect(h[verb]).toHaveBeenCalledWith(url);
    expect(r).toBe(payload);
  });

  it('getLog requests plain text so the log is not JSON-parsed', async () => {
    expect(await frrSourceBuildApi.getLog()).toBe(payload);
    expect(h.get).toHaveBeenCalledWith('/log', { responseType: 'text' });
  });

  it('start posts the target tag', async () => {
    expect(await frrSourceBuildApi.start('frr-10.1')).toBe(payload);
    expect(h.post).toHaveBeenCalledWith('/start', { targetTag: 'frr-10.1' });
  });
});

describe('rejections propagate', () => {
  it('does not swallow an axios error', async () => {
    h.get.mockRejectedValue(new Error('boom'));
    await expect(frrApi.detect()).rejects.toThrow('boom');
  });
});
