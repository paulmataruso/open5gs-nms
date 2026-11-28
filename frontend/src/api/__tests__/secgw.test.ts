import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * secgwApi is a thin wrapper over its OWN axios instance (not the shared one
 * in ../index). A wrong verb or path here fails silently as a 404 on the
 * SecGW page, so each call is pinned to its method, URL and payload.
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

import { secgwApi, type AddSecGwRadioInput } from '../secgw';

const payload = { success: true, marker: 'body' };

beforeEach(() => {
  for (const m of [h.get, h.post, h.put, h.del]) {
    m.mockReset();
    m.mockResolvedValue({ data: payload });
  }
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('instance', () => {
  it('is rooted at /api/secgw and sends the session cookie', () => {
    expect(h.createArgs).toEqual({ baseURL: '/api/secgw', withCredentials: true });
  });
});

describe('simple calls return response.data, not the axios envelope', () => {
  it.each([
    ['getStatus', () => secgwApi.getStatus(), 'get', ['/status']],
    ['addDnsRecord', () => secgwApi.addDnsRecord(), 'post', ['/dns-record']],
    ['start', () => secgwApi.start(), 'post', ['/start']],
    ['stop', () => secgwApi.stop(), 'post', ['/stop']],
    ['restart', () => secgwApi.restart(), 'post', ['/restart']],
    ['getRadios', () => secgwApi.getRadios(), 'get', ['/radios']],
    ['getSessions', () => secgwApi.getSessions(), 'get', ['/sessions']],
    ['getConfigs', () => secgwApi.getConfigs(), 'get', ['/configs']],
    ['removeRadio', () => secgwApi.removeRadio('r1'), 'del', ['/radios/r1']],
    ['deleteRadioPermanently', () => secgwApi.deleteRadioPermanently('r1'), 'del', ['/radios/r1/permanent']],
    ['rotateCredential', () => secgwApi.rotateCredential('r1'), 'post', ['/radios/r1/rotate-credential']],
    ['testTunnel', () => secgwApi.testTunnel('r1'), 'post', ['/radios/r1/test-tunnel']],
    ['disableRadio', () => secgwApi.disableRadio('r1'), 'post', ['/radios/r1/disable']],
    ['enableRadio', () => secgwApi.enableRadio('r1'), 'post', ['/radios/r1/enable']],
  ] as const)('%s', async (_n, call, verb, args) => {
    // removeRadio vs deleteRadioPermanently differ only by suffix; swapping
    // them would hard-delete a radio the operator meant to revoke.
    const r = await (call as () => Promise<unknown>)();
    expect(h[verb]).toHaveBeenCalledWith(...args);
    expect(r).toBe(payload);
  });
});

describe('calls with arguments', () => {
  it('configure posts the input', async () => {
    const input = { gatewayIp: '10.0.0.1', interfaceMode: 'existing' as const, poolCidr: '10.9.0.0/29' };
    expect(await secgwApi.configure(input)).toBe(payload);
    expect(h.post).toHaveBeenCalledWith('/configure', input);
  });

  it('addRadio posts to /radios', async () => {
    const input: AddSecGwRadioInput = { name: 'enb1', radioType: '4g' };
    expect(await secgwApi.addRadio(input)).toBe(payload);
    expect(h.post).toHaveBeenCalledWith('/radios', input);
  });

  it('updateRadio PUTs to the radio id', async () => {
    const input: AddSecGwRadioInput = { name: 'enb1', radioType: '5g' };
    expect(await secgwApi.updateRadio('abc', input)).toBe(payload);
    expect(h.put).toHaveBeenCalledWith('/radios/abc', input);
  });

  it('getConfigContent passes the path as a query param', async () => {
    // A path in the URL would need escaping; it is sent as ?path= instead.
    expect(await secgwApi.getConfigContent('/etc/swanctl/swanctl.conf')).toBe(payload);
    expect(h.get).toHaveBeenCalledWith('/configs/content', { params: { path: '/etc/swanctl/swanctl.conf' } });
  });

  it('saveConfigContent PUTs path and content in the body', async () => {
    expect(await secgwApi.saveConfigContent('/p', 'abc')).toBe(payload);
    expect(h.put).toHaveBeenCalledWith('/configs/content', { path: '/p', content: 'abc' });
  });
});

describe('rejections propagate', () => {
  it('does not swallow an axios error', async () => {
    h.get.mockRejectedValue(new Error('boom'));
    await expect(secgwApi.getStatus()).rejects.toThrow('boom');
  });
});

describe('non-axios calls', () => {
  it('downloadBundleUrl builds the bundle URL without a request', () => {
    expect(secgwApi.downloadBundleUrl('r9')).toBe('/api/secgw/radios/r9/bundle');
    expect(h.get).not.toHaveBeenCalled();
  });

  it('install and uninstall use fetch with credentials', () => {
    // Streaming endpoints: axios would buffer the whole response.
    const f = vi.fn().mockReturnValue('resp');
    vi.stubGlobal('fetch', f);
    expect(secgwApi.install()).toBe('resp');
    expect(f).toHaveBeenLastCalledWith('/api/secgw/install', { method: 'POST', credentials: 'include' });
    secgwApi.uninstall();
    expect(f).toHaveBeenLastCalledWith('/api/secgw/uninstall', { method: 'POST', credentials: 'include' });
  });
});
