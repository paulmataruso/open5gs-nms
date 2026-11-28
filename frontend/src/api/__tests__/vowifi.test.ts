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

import { vowifiApi, type VowifiConfigureInput } from '../vowifi';

const payload = { success: true, marker: 'body' };

beforeEach(() => {
  for (const m of [h.get, h.post, h.put, h.del]) {
    m.mockReset();
    m.mockResolvedValue({ data: payload });
  }
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('instance', () => {
  it('is rooted at /api/vowifi and sends the session cookie', () => {
    expect(h.createArgs).toEqual({ baseURL: '/api/vowifi', withCredentials: true });
  });
});

describe('simple calls return response.data', () => {
  it.each([
    ['getStatus', () => vowifiApi.getStatus(), 'get', ['/status']],
    ['start', () => vowifiApi.start(), 'post', ['/start']],
    ['stop', () => vowifiApi.stop(), 'post', ['/stop']],
    ['restart', () => vowifiApi.restart(), 'post', ['/restart']],
    ['getConfigs', () => vowifiApi.getConfigs(), 'get', ['/configs']],
    ['getStats', () => vowifiApi.getStats(), 'get', ['/admin/api/v1/stats']],
    ['getIpsecStats', () => vowifiApi.getIpsecStats(), 'get', ['/admin/api/v1/stats/ipsec']],
    ['getGtpuStats', () => vowifiApi.getGtpuStats(), 'get', ['/admin/api/v1/stats/gtpu']],
    ['getVectorcoreStatusInfo', () => vowifiApi.getVectorcoreStatusInfo(), 'get', ['/admin/api/v1/status']],
  ] as const)('%s', async (_n, call, verb, args) => {
    const r = await (call as () => Promise<unknown>)();
    expect(h[verb]).toHaveBeenCalledWith(...args);
    expect(r).toBe(payload);
  });
});

describe('calls with arguments', () => {
  it('configure posts the input unchanged', async () => {
    const input = { epdgIp: '1.2.3.4' } as unknown as VowifiConfigureInput;
    expect(await vowifiApi.configure(input)).toBe(payload);
    expect(h.post).toHaveBeenCalledWith('/configure', input);
  });

  it('getInstallLog requests plain text so a log is not JSON-parsed', async () => {
    expect(await vowifiApi.getInstallLog()).toBe(payload);
    expect(h.get).toHaveBeenCalledWith('/install/log', { responseType: 'text' });
  });

  it('getConfigContent passes the path as a query param', async () => {
    expect(await vowifiApi.getConfigContent('/etc/a b.conf')).toBe(payload);
    expect(h.get).toHaveBeenCalledWith('/configs/content', { params: { path: '/etc/a b.conf' } });
  });

  it('saveConfigContent PUTs path and content', async () => {
    expect(await vowifiApi.saveConfigContent('/p', 'abc')).toBe(payload);
    expect(h.put).toHaveBeenCalledWith('/configs/content', { path: '/p', content: 'abc' });
  });

  it('getClientDiag interpolates the imsi into the path as-is (no encoding)', async () => {
    // Pinned as actual behaviour: IMSIs are digits, so the call does not escape.
    expect(await vowifiApi.getClientDiag('001010000000001')).toBe(payload);
    expect(h.get).toHaveBeenCalledWith('/admin/api/v1/clients/001010000000001/diag');
  });
});

describe('list calls coalesce a null body to an empty array', () => {
  it.each([
    ['getClients', () => vowifiApi.getClients(), '/admin/api/v1/clients'],
    ['getSessions', () => vowifiApi.getSessions(), '/admin/api/v1/sessions'],
  ] as const)('%s', async (_n, call, url) => {
    // The admin proxy can answer null when VectorCore has no entries; the UI maps over the result.
    expect(await call()).toBe(payload);
    expect(h.get).toHaveBeenCalledWith(url);
    h.get.mockResolvedValue({ data: null });
    expect(await call()).toEqual([]);
    h.get.mockResolvedValue({ data: undefined });
    expect(await call()).toEqual([]);
  });
});

describe('rejections propagate', () => {
  it('does not swallow an axios error', async () => {
    h.get.mockRejectedValue(new Error('boom'));
    await expect(vowifiApi.getStatus()).rejects.toThrow('boom');
  });
});

describe('fetch-based calls', () => {
  it('install, streamInstallLog and uninstall use fetch and never touch axios', () => {
    const f = vi.fn().mockReturnValue('resp');
    vi.stubGlobal('fetch', f);
    expect(vowifiApi.install()).toBe('resp');
    expect(f).toHaveBeenLastCalledWith('/api/vowifi/install', { method: 'POST', credentials: 'include' });
    expect(vowifiApi.streamInstallLog()).toBe('resp');
    expect(f).toHaveBeenLastCalledWith('/api/vowifi/install/log/stream', { credentials: 'include' });
    vowifiApi.uninstall();
    expect(f).toHaveBeenLastCalledWith('/api/vowifi/uninstall', { method: 'POST', credentials: 'include' });
    expect(h.get).not.toHaveBeenCalled();
    expect(h.post).not.toHaveBeenCalled();
  });
});
