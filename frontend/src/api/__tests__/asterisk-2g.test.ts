import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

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

import { asterisk2gApi } from '../asterisk-2g';

const payload = { success: true, marker: 'body' };

beforeEach(() => {
  for (const m of [h.get, h.post, h.put, h.del]) {
    m.mockReset();
    m.mockResolvedValue({ data: payload });
  }
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('instance', () => {
  it('is rooted at /api/asterisk-2g and sends the session cookie', () => {
    expect(h.createArgs).toEqual({ baseURL: '/api/asterisk-2g', withCredentials: true });
  });
});

describe('simple calls return response.data, not the axios envelope', () => {
  it.each([
    ['getStatus', () => asterisk2gApi.getStatus(), 'get', ['/status']],
    ['start', () => asterisk2gApi.start(), 'post', ['/start']],
    ['stop', () => asterisk2gApi.stop(), 'post', ['/stop']],
    ['restart', () => asterisk2gApi.restart(), 'post', ['/restart']],
    ['getConfigs', () => asterisk2gApi.getConfigs(), 'get', ['/configs']],
    ['listExtensions', () => asterisk2gApi.listExtensions(), 'get', ['/extensions']],
  ] as const)('%s', async (_n, call, verb, args) => {
    const r = await (call as () => Promise<unknown>)();
    expect(h[verb]).toHaveBeenCalledWith(...args);
    expect(r).toBe(payload);
  });
});

describe('calls with arguments', () => {
  it('configure posts the input unchanged', async () => {
    const input = { bindIp: '127.0.1.7', echoTestNumber: '600' };
    expect(await asterisk2gApi.configure(input)).toBe(payload);
    expect(h.post).toHaveBeenCalledWith('/configure', input);
  });

  it('getConfigContent passes the path as a query param', async () => {
    expect(await asterisk2gApi.getConfigContent('/etc/a b/x.conf')).toBe(payload);
    expect(h.get).toHaveBeenCalledWith('/configs/content', { params: { path: '/etc/a b/x.conf' } });
  });

  it('saveConfigContent PUTs path and content', async () => {
    expect(await asterisk2gApi.saveConfigContent('/p', 'abc')).toBe(payload);
    expect(h.put).toHaveBeenCalledWith('/configs/content', { path: '/p', content: 'abc' });
  });

  it('restartServices wraps the list in a services field', async () => {
    expect(await asterisk2gApi.restartServices(['asterisk-2g'])).toBe(payload);
    expect(h.post).toHaveBeenCalledWith('/configs/restart', { services: ['asterisk-2g'] });
  });

  it('addExtension posts all three fields', async () => {
    expect(await asterisk2gApi.addExtension('700', '001010000000001', 'Lab')).toBe(payload);
    expect(h.post).toHaveBeenCalledWith('/extensions', { extension: '700', subscriberImsi: '001010000000001', label: 'Lab' });
  });

  it('addExtension leaves label undefined when omitted', async () => {
    await asterisk2gApi.addExtension('700', '001010000000001');
    expect(h.post).toHaveBeenCalledWith('/extensions', { extension: '700', subscriberImsi: '001010000000001', label: undefined });
  });

  it('removeExtension encodes the extension in the path', async () => {
    // A slash would otherwise add a path segment and delete the wrong route.
    expect(await asterisk2gApi.removeExtension('a/b c')).toBe(payload);
    expect(h.del).toHaveBeenCalledWith('/extensions/a%2Fb%20c');
  });
});

describe('rejections propagate', () => {
  it('does not swallow an axios error', async () => {
    h.get.mockRejectedValue(new Error('boom'));
    await expect(asterisk2gApi.getStatus()).rejects.toThrow('boom');
  });
});

describe('fetch-based streaming calls', () => {
  it('install and uninstall use fetch with credentials and never touch axios', () => {
    const f = vi.fn().mockReturnValue('resp');
    vi.stubGlobal('fetch', f);
    expect(asterisk2gApi.install()).toBe('resp');
    expect(f).toHaveBeenLastCalledWith('/api/asterisk-2g/install', { method: 'POST', credentials: 'include' });
    asterisk2gApi.uninstall();
    expect(f).toHaveBeenLastCalledWith('/api/asterisk-2g/uninstall', { method: 'POST', credentials: 'include' });
    expect(h.post).not.toHaveBeenCalled();
  });
});
