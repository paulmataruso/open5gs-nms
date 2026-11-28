import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * gsmApi is a thin wrapper over its own axios instance. A wrong verb or a
 * path that ignores its argument fails silently as a 404 on the GSM page, so
 * each call is pinned to method, URL and payload, and to returning
 * response.data rather than the axios envelope.
 */

const h = vi.hoisted(() => ({
  createArgs: undefined as unknown,
  get: vi.fn(), post: vi.fn(), put: vi.fn(), del: vi.fn(),
}));

vi.mock('axios', () => ({
  default: {
    create: (cfg: unknown) => {
      h.createArgs = cfg;
      return { get: h.get, post: h.post, put: h.put, delete: h.del };
    },
  },
}));

import { gsmApi, BTS_BAND_OPTIONS, BTS_BAND_ARFCN_RANGE } from '../gsm';

const payload = { success: true, marker: 'body' };

beforeEach(() => {
  for (const m of [h.get, h.post, h.put, h.del]) {
    m.mockReset();
    m.mockResolvedValue({ data: payload });
  }
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('instance', () => {
  it('is rooted at /api/gsm and sends the session cookie', () => {
    expect(h.createArgs).toEqual({ baseURL: '/api/gsm', withCredentials: true });
  });
});

describe('calls without arguments', () => {
  it.each([
    ['getStatus', () => gsmApi.getStatus(), 'get', '/status'],
    ['start', () => gsmApi.start(), 'post', '/start'],
    ['stop', () => gsmApi.stop(), 'post', '/stop'],
    ['restart', () => gsmApi.restart(), 'post', '/restart'],
    ['listBts', () => gsmApi.listBts(), 'get', '/bts'],
    ['listSubscribers', () => gsmApi.listSubscribers(), 'get', '/subscribers'],
    ['getSignalOverview', () => gsmApi.getSignalOverview(), 'get', '/signal/overview'],
    ['getPdpContexts', () => gsmApi.getPdpContexts(), 'get', '/pdp-contexts'],
    ['blockAllBts', () => gsmApi.blockAllBts(), 'post', '/bts/block-all'],
    ['getConfigs', () => gsmApi.getConfigs(), 'get', '/configs'],
    ['sipStart', () => gsmApi.sipStart(), 'post', '/sip/start'],
    ['sipStop', () => gsmApi.sipStop(), 'post', '/sip/stop'],
    ['sipRestart', () => gsmApi.sipRestart(), 'post', '/sip/restart'],
  ] as const)('%s uses %s %s and returns response.data', async (_n, call, verb, url) => {
    const m = { get: h.get, post: h.post }[verb];
    await expect(call()).resolves.toBe(payload);
    expect(m).toHaveBeenCalledTimes(1);
    expect(m.mock.calls[0][0]).toBe(url);
  });
});

describe('calls carrying a body', () => {
  it('configure posts the input unchanged', async () => {
    const input = { bscMgwBindIp: '127.0.1.5', gprsEnabled: true, gprsMode: 'egprs' as const, ggsnPoolCidr: '10.9.0.0/24' };
    await expect(gsmApi.configure(input)).resolves.toBe(payload);
    expect(h.post).toHaveBeenCalledWith('/configure', input);
  });

  it('addBts posts the entry unchanged', async () => {
    const input = {
      name: 'b', backend: 'virtual' as const, band: 'DCS1800', arfcn: 700,
      cellIdentity: 1, locationAreaCode: 2, baseStationIdCode: 3,
    };
    await expect(gsmApi.addBts(input)).resolves.toBe(payload);
    expect(h.post).toHaveBeenCalledWith('/bts', input);
  });

  it('discover posts cidr and timeout unchanged', async () => {
    const input = { cidr: '10.0.0.0/24', timeoutSeconds: 5 };
    await expect(gsmApi.discover(input)).resolves.toBe(payload);
    expect(h.post).toHaveBeenCalledWith('/discover', input);
  });

  it('saveConfigContent PUTs path and content together', async () => {
    await expect(gsmApi.saveConfigContent('/etc/osmocom/x.cfg', 'abc')).resolves.toBe(payload);
    expect(h.put).toHaveBeenCalledWith('/configs/content', { path: '/etc/osmocom/x.cfg', content: 'abc' });
  });

  it('restartServices posts the service list', async () => {
    await expect(gsmApi.restartServices(['osmo-bsc', 'osmo-msc'])).resolves.toBe(payload);
    expect(h.post).toHaveBeenCalledWith('/configs/restart', { services: ['osmo-bsc', 'osmo-msc'] });
  });

  it('sipConfigure posts the input unchanged', async () => {
    const input = { localIp: '127.0.1.6', localPort: 5060, remoteHost: 'h', remotePort: 5070 };
    await expect(gsmApi.sipConfigure(input)).resolves.toBe(payload);
    expect(h.post).toHaveBeenCalledWith('/sip/configure', input);
  });

  it.each(['internal', 'external'] as const)('setSipMnccMode wraps %s as { mode }', async (mode) => {
    await expect(gsmApi.setSipMnccMode(mode)).resolves.toBe(payload);
    expect(h.post).toHaveBeenCalledWith('/sip/mncc-mode', { mode });
  });
});

describe('query parameters', () => {
  it('getSignalHistory sends imsi as a query param, not in the path', async () => {
    await expect(gsmApi.getSignalHistory('001010000000001')).resolves.toBe(payload);
    expect(h.get).toHaveBeenCalledWith('/signal/history', { params: { imsi: '001010000000001' } });
  });

  it('getConfigContent sends path as a query param', async () => {
    await expect(gsmApi.getConfigContent('/etc/a.cfg')).resolves.toBe(payload);
    expect(h.get).toHaveBeenCalledWith('/configs/content', { params: { path: '/etc/a.cfg' } });
  });
});

describe('per-BTS calls put the id in the URL', () => {
  it('updateBts PUTs the patch to /bts/:id', async () => {
    const patch = { arfcn: 21 };
    await expect(gsmApi.updateBts('abc', patch)).resolves.toBe(payload);
    expect(h.put).toHaveBeenCalledWith('/bts/abc', patch);
  });

  it('removeBts DELETEs /bts/:id', async () => {
    await expect(gsmApi.removeBts('abc')).resolves.toBe(payload);
    expect(h.del).toHaveBeenCalledWith('/bts/abc');
  });

  it.each([
    ['provisionBts', 'post', '/provision'],
    ['restartBts', 'post', '/restart'],
    ['getBtsLinkStatus', 'get', '/link-status'],
    ['blockBts', 'post', '/block'],
    ['unblockBts', 'post', '/unblock'],
  ] as const)('%s uses %s /bts/:id%s', async (name, verb, suffix) => {
    const m = { get: h.get, post: h.post }[verb];
    await expect(gsmApi[name]('xyz')).resolves.toBe(payload);
    expect(m).toHaveBeenCalledWith(`/bts/xyz${suffix}`);
  });
});

describe('install / uninstall use fetch, not axios', () => {
  // Streaming endpoints: axios would buffer the chunked apt output.
  it.each([
    ['install', '/api/gsm/install'],
    ['uninstall', '/api/gsm/uninstall'],
  ] as const)('%s POSTs %s with credentials and returns the raw Response', async (name, url) => {
    const res = { ok: true } as Response;
    const f = vi.fn().mockResolvedValue(res);
    vi.stubGlobal('fetch', f);
    await expect(gsmApi[name]()).resolves.toBe(res);
    expect(f).toHaveBeenCalledWith(url, { method: 'POST', credentials: 'include' });
    expect(h.post).not.toHaveBeenCalled();
  });
});

describe('band tables', () => {
  it('has an ARFCN range for every offered band, with the default inside it', () => {
    for (const band of BTS_BAND_OPTIONS) {
      const r = BTS_BAND_ARFCN_RANGE[band];
      expect(r).toBeDefined();
      expect(r.default).toBeGreaterThanOrEqual(r.min);
      expect(r.default).toBeLessThanOrEqual(r.max);
    }
  });
});
