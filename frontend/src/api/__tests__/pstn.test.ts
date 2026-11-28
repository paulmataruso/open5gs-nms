import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * pstnApi wraps its own axios instance; install/uninstall use fetch so the streamed apt output is not buffered. Path ids go through encodeURIComponent.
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

import { pstnApi } from '../pstn';

const payload = { success: true, marker: 'body' };

beforeEach(() => {
  for (const m of [h.get, h.post, h.put, h.del]) {
    m.mockReset();
    m.mockResolvedValue({ data: payload });
  }
});
afterEach(() => { vi.unstubAllGlobals(); });

const nasty = 'a/b c';
const enc = 'a%2Fb%20c';

describe('instance', () => {
  it('is rooted at /api/pstn and sends the session cookie', () => {
    expect(h.created).toEqual([{ baseURL: '/api/pstn', withCredentials: true }]);
  });
});

describe('no-argument calls return response.data', () => {
  it.each([
    ['getStatus', () => pstnApi.getStatus(), 'get', '/status'],
    ['enable', () => pstnApi.enable(), 'post', '/enable'],
    ['disable', () => pstnApi.disable(), 'post', '/disable'],
    // Cross-RAN toggles must not be confused with the module toggles above.
    ['enableCrossRan', () => pstnApi.enableCrossRan(), 'post', '/cross-ran/enable'],
    ['disableCrossRan', () => pstnApi.disableCrossRan(), 'post', '/cross-ran/disable'],
    ['start', () => pstnApi.start(), 'post', '/start'],
    ['stop', () => pstnApi.stop(), 'post', '/stop'],
    ['restart', () => pstnApi.restart(), 'post', '/restart'],
    ['listExtensions', () => pstnApi.listExtensions(), 'get', '/extensions'],
    ['listDidMappings', () => pstnApi.listDidMappings(), 'get', '/did-mappings'],
    ['listOutboundCallerIds', () => pstnApi.listOutboundCallerIds(), 'get', '/outbound-caller-ids'],
    ['enableExternalTrunk', () => pstnApi.enableExternalTrunk(), 'post', '/external-trunk/enable'],
    ['disableExternalTrunk', () => pstnApi.disableExternalTrunk(), 'post', '/external-trunk/disable'],
    ['getConfigs', () => pstnApi.getConfigs(), 'get', '/configs'],
  ] as const)('%s', async (_n, call, verb, url) => {
    const r = await (call as () => Promise<unknown>)();
    expect(h[verb]).toHaveBeenCalledWith(url);
    expect(r).toBe(payload);
  });
});

describe('calls with a body', () => {
  it('configure posts both fields, leaving omitted ones undefined', async () => {
    expect(await pstnApi.configure('127.0.1.4', '500')).toBe(payload);
    expect(h.post).toHaveBeenCalledWith('/configure', { asteriskIp: '127.0.1.4', echoTestNumber: '500' });
    await pstnApi.configure();
    expect(h.post).toHaveBeenLastCalledWith('/configure', { asteriskIp: undefined, echoTestNumber: undefined });
  });

  it('addExtension posts extension, subscriberImsi and label', async () => {
    expect(await pstnApi.addExtension('100', '001010000000001', 'desk')).toBe(payload);
    expect(h.post).toHaveBeenCalledWith('/extensions', { extension: '100', subscriberImsi: '001010000000001', label: 'desk' });
  });

  it('addDidMapping posts did, subscriberImsi and label', async () => {
    expect(await pstnApi.addDidMapping('+1555', '001010000000001', 'main')).toBe(payload);
    expect(h.post).toHaveBeenCalledWith('/did-mappings', { did: '+1555', subscriberImsi: '001010000000001', label: 'main' });
  });

  it('setOutboundCallerId posts subscriberImsi, callerId and label', async () => {
    expect(await pstnApi.setOutboundCallerId('001010000000001', '+1555', 'x')).toBe(payload);
    expect(h.post).toHaveBeenCalledWith('/outbound-caller-ids', { subscriberImsi: '001010000000001', callerId: '+1555', label: 'x' });
  });

  it('configureExternalTrunk passes the config object through unchanged', async () => {
    const cfg = { bindIp: '10.0.0.5', bindPort: 5070, interfaceMode: 'existing' as const, providerHost: '203.0.113.9', providerPort: 5060 };
    expect(await pstnApi.configureExternalTrunk(cfg)).toBe(payload);
    // Same reference, so an omitted providerCidr stays absent for the backend to derive.
    expect(h.post.mock.calls[0][1]).toBe(cfg);
    expect(h.post.mock.calls[0][0]).toBe('/external-trunk/configure');
  });

  it('restartServices posts the service list', async () => {
    expect(await pstnApi.restartServices(['asterisk'])).toBe(payload);
    expect(h.post).toHaveBeenCalledWith('/configs/restart', { services: ['asterisk'] });
  });

  it('getConfigContent sends the path as a query param', async () => {
    expect(await pstnApi.getConfigContent('/etc/asterisk/x.conf')).toBe(payload);
    expect(h.get).toHaveBeenCalledWith('/configs/content', { params: { path: '/etc/asterisk/x.conf' } });
  });

  it('saveConfigContent PUTs path and content', async () => {
    expect(await pstnApi.saveConfigContent('/p', 'c')).toBe(payload);
    expect(h.put).toHaveBeenCalledWith('/configs/content', { path: '/p', content: 'c' });
  });
});

describe('path ids are URL-encoded', () => {
  it('removeExtension', async () => {
    expect(await pstnApi.removeExtension(nasty)).toBe(payload);
    expect(h.del).toHaveBeenCalledWith(`/extensions/${enc}`);
  });
  it('removeDidMapping', async () => {
    expect(await pstnApi.removeDidMapping(nasty)).toBe(payload);
    expect(h.del).toHaveBeenCalledWith(`/did-mappings/${enc}`);
  });
  it('removeOutboundCallerId', async () => {
    expect(await pstnApi.removeOutboundCallerId(nasty)).toBe(payload);
    expect(h.del).toHaveBeenCalledWith(`/outbound-caller-ids/${enc}`);
  });
  it('updateDidMapping encodes only the current did; the new did goes in the body', async () => {
    expect(await pstnApi.updateDidMapping(nasty, '+1999', 'imsi', 'l')).toBe(payload);
    expect(h.put).toHaveBeenCalledWith(`/did-mappings/${enc}`, { did: '+1999', subscriberImsi: 'imsi', label: 'l' });
  });
  it('updateOutboundCallerId encodes the current imsi', async () => {
    expect(await pstnApi.updateOutboundCallerId(nasty, 'newimsi', '+1', 'l')).toBe(payload);
    expect(h.put).toHaveBeenCalledWith(`/outbound-caller-ids/${enc}`, { subscriberImsi: 'newimsi', callerId: '+1', label: 'l' });
  });
});

describe('fetch-based streaming calls', () => {
  it('install and uninstall use fetch with credentials, never axios', () => {
    const f = vi.fn().mockReturnValue('resp');
    vi.stubGlobal('fetch', f);
    expect(pstnApi.install()).toBe('resp');
    expect(f).toHaveBeenLastCalledWith('/api/pstn/install', { method: 'POST', credentials: 'include' });
    pstnApi.uninstall();
    expect(f).toHaveBeenLastCalledWith('/api/pstn/uninstall', { method: 'POST', credentials: 'include' });
    for (const m of [h.get, h.post, h.put, h.del]) expect(m).not.toHaveBeenCalled();
  });
});

describe('rejections propagate', () => {
  it('does not swallow an axios error', async () => {
    h.post.mockRejectedValue(new Error('boom'));
    await expect(pstnApi.enable()).rejects.toThrow('boom');
  });
});
