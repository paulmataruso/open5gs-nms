import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * ocsApi wraps its own axios instance; install/uninstall stream via fetch. File paths travel as query params or body, never path segments.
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

import { ocsApi } from '../ocs';

const payload = { success: true, marker: 'body' };

beforeEach(() => {
  for (const m of [h.get, h.post, h.put, h.del]) {
    m.mockReset();
    m.mockResolvedValue({ data: payload });
  }
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('instance', () => {
  it('is rooted at /api/ocs with credentials', () => {
    expect(h.created).toEqual([{ baseURL: '/api/ocs', withCredentials: true }]);
  });
});

describe('no-argument calls return response.data', () => {
  it.each([
    ['getStatus', () => ocsApi.getStatus(), 'get', '/status'],
    ['syncSubscribers', () => ocsApi.syncSubscribers(), 'post', '/sync-subscribers'],
    ['start', () => ocsApi.start(), 'post', '/start'],
    ['stop', () => ocsApi.stop(), 'post', '/stop'],
    ['restart', () => ocsApi.restart(), 'post', '/restart'],
    ['getConfigs', () => ocsApi.getConfigs(), 'get', '/configs'],
  ] as const)('%s', async (_n, call, verb, url) => {
    const r = await (call as () => Promise<unknown>)();
    expect(h[verb]).toHaveBeenCalledWith(url);
    expect(r).toBe(payload);
  });
});

describe('calls with arguments', () => {
  it('configure passes the input through, keeping omitted fields absent', async () => {
    const input = { bindIp: '127.0.1.10', httpPort: 8093 };
    expect(await ocsApi.configure(input)).toBe(payload);
    expect(h.post).toHaveBeenCalledWith('/configure', input);
    // Absent fields let the backend keep its derived defaults.
    expect(h.post.mock.calls[0][1]).not.toHaveProperty('originHost');
  });
  it('setUser posts username and password', async () => {
    expect(await ocsApi.setUser('admin', 'pw')).toBe(payload);
    expect(h.post).toHaveBeenCalledWith('/users', { username: 'admin', password: 'pw' });
  });
  it('getConfigContent sends the path as a query param', async () => {
    expect(await ocsApi.getConfigContent('/etc/ocs/sys.config')).toBe(payload);
    expect(h.get).toHaveBeenCalledWith('/configs/content', { params: { path: '/etc/ocs/sys.config' } });
  });
  it('saveConfigContent PUTs path and content', async () => {
    expect(await ocsApi.saveConfigContent('/p', 'c')).toBe(payload);
    expect(h.put).toHaveBeenCalledWith('/configs/content', { path: '/p', content: 'c' });
  });
  it('restartServices posts the service list', async () => {
    expect(await ocsApi.restartServices(['ocs'])).toBe(payload);
    expect(h.post).toHaveBeenCalledWith('/configs/restart', { services: ['ocs'] });
  });
});

describe('fetch-based streaming calls', () => {
  it('install and uninstall use fetch with credentials, never axios', () => {
    const f = vi.fn().mockReturnValue('resp');
    vi.stubGlobal('fetch', f);
    expect(ocsApi.install()).toBe('resp');
    expect(f).toHaveBeenLastCalledWith('/api/ocs/install', { method: 'POST', credentials: 'include' });
    ocsApi.uninstall();
    expect(f).toHaveBeenLastCalledWith('/api/ocs/uninstall', { method: 'POST', credentials: 'include' });
    for (const m of [h.get, h.post, h.put, h.del]) expect(m).not.toHaveBeenCalled();
  });
});

describe('rejections propagate', () => {
  it('does not swallow an axios error', async () => {
    h.post.mockRejectedValue(new Error('boom'));
    await expect(ocsApi.start()).rejects.toThrow('boom');
  });
});
