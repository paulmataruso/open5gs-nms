import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * bindApi is a plain axios wrapper plus a fetch install. Paths for file operations are sent as query params, not path segments.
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

import { bindApi } from '../bind';

const payload = { success: true, marker: 'body' };

beforeEach(() => {
  for (const m of [h.get, h.post, h.put, h.del]) {
    m.mockReset();
    m.mockResolvedValue({ data: payload });
  }
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('instance', () => {
  it('is rooted at /api/bind with credentials', () => {
    expect(h.created).toEqual([{ baseURL: '/api/bind', withCredentials: true }]);
  });
});

describe('no-argument calls return response.data', () => {
  it.each([
    ['getStatus', () => bindApi.getStatus(), 'get', '/status'],
    ['start', () => bindApi.start(), 'post', '/start'],
    ['stop', () => bindApi.stop(), 'post', '/stop'],
    ['restart', () => bindApi.restart(), 'post', '/restart'],
    ['getFiles', () => bindApi.getFiles(), 'get', '/files'],
    ['getForwarders', () => bindApi.getForwarders(), 'get', '/forwarders'],
    ['getListenOn', () => bindApi.getListenOn(), 'get', '/listen-on'],
    ['repair', () => bindApi.repair(), 'post', '/repair'],
    ['fixResolver', () => bindApi.fixResolver(), 'post', '/fix-resolver'],
  ] as const)('%s', async (_n, call, verb, url) => {
    const r = await (call as () => Promise<unknown>)();
    expect(h[verb]).toHaveBeenCalledWith(url);
    expect(r).toBe(payload);
  });
});

describe('calls with arguments', () => {
  it('getFileContent sends the path as ?path=, not in the URL', async () => {
    // A zone path has slashes; as a path segment it would route to the wrong handler.
    expect(await bindApi.getFileContent('/etc/bind/db.x y')).toBe(payload);
    expect(h.get).toHaveBeenCalledWith('/files/content', { params: { path: '/etc/bind/db.x y' } });
  });
  it('saveFileContent PUTs path, content and the restart flag', async () => {
    expect(await bindApi.saveFileContent('/p', 'c', false)).toBe(payload);
    // restart=false must be sent explicitly, not dropped.
    expect(h.put).toHaveBeenCalledWith('/files/content', { path: '/p', content: 'c', restart: false });
  });
  it('deleteFile passes the path as a query param on DELETE', async () => {
    expect(await bindApi.deleteFile('/etc/bind/db.x')).toBe(payload);
    expect(h.del).toHaveBeenCalledWith('/files', { params: { path: '/etc/bind/db.x' } });
  });
  it('saveForwarders wraps the list', async () => {
    expect(await bindApi.saveForwarders(['8.8.8.8'])).toBe(payload);
    expect(h.put).toHaveBeenCalledWith('/forwarders', { forwarders: ['8.8.8.8'] });
  });
  it('saveListenOn wraps the list', async () => {
    expect(await bindApi.saveListenOn(['127.0.0.1'])).toBe(payload);
    expect(h.put).toHaveBeenCalledWith('/listen-on', { listenOn: ['127.0.0.1'] });
  });
});

describe('install', () => {
  it('uses fetch with credentials and never axios', () => {
    const f = vi.fn().mockReturnValue('resp');
    vi.stubGlobal('fetch', f);
    expect(bindApi.install()).toBe('resp');
    expect(f).toHaveBeenCalledWith('/api/bind/install', { method: 'POST', credentials: 'include' });
    for (const m of [h.get, h.post, h.put, h.del]) expect(m).not.toHaveBeenCalled();
  });
});

describe('rejections propagate', () => {
  it('does not swallow an axios error', async () => {
    h.get.mockRejectedValue(new Error('boom'));
    await expect(bindApi.getStatus()).rejects.toThrow('boom');
  });
});
