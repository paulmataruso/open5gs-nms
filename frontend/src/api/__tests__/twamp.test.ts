import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * twampApi wraps its own axios instance. Many calls narrow the envelope (data.data) or rebuild a sub-object, so each is pinned to what it really returns. Target ids are interpolated raw.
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

import { twampApi } from '../twamp';

const payload = { success: true, marker: 'body' };

beforeEach(() => {
  for (const m of [h.get, h.post, h.put, h.del]) {
    m.mockReset();
    m.mockResolvedValue({ data: payload });
  }
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('instance', () => {
  it('is rooted at /api/twamp with credentials', () => {
    expect(h.created).toEqual([{ baseURL: '/api/twamp', withCredentials: true }]);
  });
});

describe('calls returning the whole response.data', () => {
  it.each([
    ['getStatus', () => twampApi.getStatus(), 'get', ['/status']],
    ['getServerStatus', () => twampApi.getServerStatus(), 'get', ['/server/status']],
    ['startServer', () => twampApi.startServer(), 'post', ['/server/start']],
    ['stopServer', () => twampApi.stopServer(), 'post', ['/server/stop']],
    ['restartServer', () => twampApi.restartServer(), 'post', ['/server/restart']],
    ['testTarget', () => twampApi.testTarget('t1'), 'post', ['/targets/t1/test']],
    ['deleteTarget', () => twampApi.deleteTarget('t1'), 'del', ['/targets/t1']],
  ] as const)('%s', async (_n, call, verb, args) => {
    const r = await (call as () => Promise<unknown>)();
    expect(h[verb]).toHaveBeenCalledWith(...args);
    expect(r).toBe(payload);
  });

  it('updateTarget PUTs a partial input by id', async () => {
    expect(await twampApi.updateTarget('t1', { name: 'x' } as never)).toBe(payload);
    expect(h.put).toHaveBeenCalledWith('/targets/t1', { name: 'x' });
  });

  it('configureServer posts the input unchanged', async () => {
    const input = { bindIp: '10.0.0.1' } as never;
    expect(await twampApi.configureServer(input)).toBe(payload);
    expect(h.post).toHaveBeenCalledWith('/server/configure', input);
  });

  it('does not URL-encode target ids (pinned current behaviour)', async () => {
    // Ids are server-generated, so no encoding is applied; this documents that a
    // hand-made id with a slash would change the route.
    await twampApi.deleteTarget('a/b c');
    expect(h.del).toHaveBeenCalledWith('/targets/a/b c');
  });
});

describe('calls that narrow to data.data', () => {
  const rows = [{ id: 1 }];
  beforeEach(() => {
    h.get.mockResolvedValue({ data: { data: rows, extra: 'dropped' } });
    h.post.mockResolvedValue({ data: { data: rows, extra: 'dropped' } });
  });

  it('getTargets', async () => {
    expect(await twampApi.getTargets()).toBe(rows);
    expect(h.get).toHaveBeenCalledWith('/targets');
  });
  it('createTarget', async () => {
    const input = { name: 'n' } as never;
    expect(await twampApi.createTarget(input)).toBe(rows);
    expect(h.post).toHaveBeenCalledWith('/targets', input);
  });
  it('getServerConnections', async () => {
    expect(await twampApi.getServerConnections()).toBe(rows);
    expect(h.get).toHaveBeenCalledWith('/server/connections');
  });
  it('getHistorySummary passes the range as params and returns data.data', async () => {
    expect(await twampApi.getHistorySummary(10, 20)).toBe(rows);
    expect(h.get).toHaveBeenCalledWith('/history/summary', { params: { fromMs: 10, toMs: 20 } });
  });
});

describe('calls that rebuild a sub-object', () => {
  it('getServerMetrics keeps only available and data', async () => {
    h.get.mockResolvedValue({ data: { available: true, data: [1], noise: 'x' } });
    expect(await twampApi.getServerMetrics()).toEqual({ available: true, data: [1] });
    expect(h.get).toHaveBeenCalledWith('/server/metrics');
  });

  it('getHistorySettings returns only retentionDays', async () => {
    h.get.mockResolvedValue({ data: { retentionDays: 30, noise: 1 } });
    expect(await twampApi.getHistorySettings()).toEqual({ retentionDays: 30 });
    expect(h.get).toHaveBeenCalledWith('/history/settings');
  });

  it('updateHistorySettings PUTs retentionDays and returns only that field', async () => {
    h.put.mockResolvedValue({ data: { retentionDays: 7, noise: 1 } });
    expect(await twampApi.updateHistorySettings(7)).toEqual({ retentionDays: 7 });
    expect(h.put).toHaveBeenCalledWith('/history/settings', { retentionDays: 7 });
  });

  it('getHistorySeries sends targetId and range, returns bucketMs and data', async () => {
    h.get.mockResolvedValue({ data: { bucketMs: 60000, data: [1], noise: 1 } });
    expect(await twampApi.getHistorySeries('t1', 1, 2)).toEqual({ bucketMs: 60000, data: [1] });
    expect(h.get).toHaveBeenCalledWith('/history/series', { params: { targetId: 't1', fromMs: 1, toMs: 2 } });
  });

  it('getReflectorHistorySummary returns rows, totalSamples and activeSamples only', async () => {
    h.get.mockResolvedValue({ data: { rows: [1], totalSamples: 5, activeSamples: 3, noise: 1 } });
    expect(await twampApi.getReflectorHistorySummary(1, 2)).toEqual({ rows: [1], totalSamples: 5, activeSamples: 3 });
    expect(h.get).toHaveBeenCalledWith('/server/history/summary', { params: { fromMs: 1, toMs: 2 } });
  });

  it('getReflectorHistorySeries sends no peerIp key at all', async () => {
    h.get.mockResolvedValue({ data: { bucketMs: 1000, data: [2], noise: 1 } });
    expect(await twampApi.getReflectorHistorySeries(1, 2)).toEqual({ bucketMs: 1000, data: [2] });
    const params = h.get.mock.calls[0][1].params;
    expect(h.get.mock.calls[0][0]).toBe('/server/history/series');
    // An aggregate query must not carry peerIp, or the server would filter to one peer.
    expect(params).toEqual({ fromMs: 1, toMs: 2 });
    expect('peerIp' in params).toBe(false);
  });

  it('getReflectorHistoryPeerSeries hits the same path with peerIp added', async () => {
    h.get.mockResolvedValue({ data: { bucketMs: 1000, data: [3], noise: 1 } });
    expect(await twampApi.getReflectorHistoryPeerSeries('10.0.2.47', 1, 2)).toEqual({ bucketMs: 1000, data: [3] });
    expect(h.get).toHaveBeenCalledWith('/server/history/series', { params: { peerIp: '10.0.2.47', fromMs: 1, toMs: 2 } });
  });
});

describe('fetch-based streaming calls', () => {
  it('install and uninstall use fetch with credentials, never axios', () => {
    const f = vi.fn().mockReturnValue('resp');
    vi.stubGlobal('fetch', f);
    expect(twampApi.install()).toBe('resp');
    expect(f).toHaveBeenLastCalledWith('/api/twamp/install', { method: 'POST', credentials: 'include' });
    twampApi.uninstall();
    expect(f).toHaveBeenLastCalledWith('/api/twamp/uninstall', { method: 'POST', credentials: 'include' });
    for (const m of [h.get, h.post, h.put, h.del]) expect(m).not.toHaveBeenCalled();
  });
});

describe('rejections propagate', () => {
  it('does not swallow an axios error', async () => {
    h.get.mockRejectedValue(new Error('boom'));
    await expect(twampApi.getStatus()).rejects.toThrow('boom');
  });
});
