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

import { imsApi, type ImsConfigureInput } from '../ims';

const payload = { success: true, marker: 'body' };

beforeEach(() => {
  for (const m of [h.get, h.post, h.put, h.del]) {
    m.mockReset();
    m.mockResolvedValue({ data: payload });
  }
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('instance', () => {
  it('is rooted at /api/ims and sends the session cookie', () => {
    expect(h.createArgs).toEqual({ baseURL: '/api/ims', withCredentials: true });
  });
});

describe('simple calls return response.data', () => {
  it.each([
    ['getStatus', () => imsApi.getStatus(), 'get', ['/status']],
    ['getLive', () => imsApi.getLive(), 'get', ['/live']],
    ['getCallStats', () => imsApi.getCallStats(), 'get', ['/call-stats']],
    ['syncSubscribers', () => imsApi.syncSubscribers(), 'post', ['/sync-subscribers']],
    ['getDnsRecords', () => imsApi.getDnsRecords(), 'get', ['/dns-records']],
    ['validate', () => imsApi.validate(), 'post', ['/validate']],
    ['enable', () => imsApi.enable(), 'post', ['/enable']],
    ['disable', () => imsApi.disable(), 'post', ['/disable']],
    ['restart', () => imsApi.restart(), 'post', ['/restart']],
    ['getConfigs', () => imsApi.getConfigs(), 'get', ['/configs']],
  ] as const)('%s', async (_n, call, verb, args) => {
    const r = await (call as () => Promise<unknown>)();
    expect(h[verb]).toHaveBeenCalledWith(...args);
    expect(r).toBe(payload);
  });
});

describe('calls with arguments', () => {
  it('forceDeregister wraps identities in publicIdentities', async () => {
    expect(await imsApi.forceDeregister(['sip:a@x', 'sip:b@x'])).toBe(payload);
    expect(h.post).toHaveBeenCalledWith('/live/deregister', { publicIdentities: ['sip:a@x', 'sip:b@x'] });
  });

  it('configure posts the input unchanged', async () => {
    const input: ImsConfigureInput = {
      pcscfIp: '1.1.1.1', pcscfPort: 5060, icscfIp: '1.1.1.2', icscfPort: 4060,
      scscfIp: '1.1.1.3', scscfPort: 6060, rtpEngineIp: '1.1.1.4', rtpPortMin: 10000, rtpPortMax: 20000,
      dnsIp: '1.1.1.5',
    };
    expect(await imsApi.configure(input)).toBe(payload);
    expect(h.post).toHaveBeenCalledWith('/configure', input);
  });

  it.each([
    ['setSmsDeliveryMode', () => imsApi.setSmsDeliveryMode('vectorcore'), '/sms-delivery-mode', { mode: 'vectorcore' }],
    ['setSmsWorkerInterval', () => imsApi.setSmsWorkerInterval(15), '/sms-worker-interval', { seconds: 15 }],
    // Applying this restarts P-CSCF, so a wrong field name is costly.
    ['setNatpingInterval', () => imsApi.setNatpingInterval(30), '/natping-interval', { seconds: 30 }],
    ['setVoiceCharging', () => imsApi.setVoiceCharging(false), '/voice-charging', { enabled: false }],
    ['restartServices', () => imsApi.restartServices(['kamailio-pcscf']), '/configs/restart', { services: ['kamailio-pcscf'] }],
  ] as const)('%s', async (_n, call, url, body) => {
    expect(await (call as () => Promise<unknown>)()).toBe(payload);
    expect(h.post).toHaveBeenCalledWith(url, body);
  });

  it('getConfigContent passes the path as a query param', async () => {
    expect(await imsApi.getConfigContent('/etc/kamailio pcscf/a.cfg')).toBe(payload);
    expect(h.get).toHaveBeenCalledWith('/configs/content', { params: { path: '/etc/kamailio pcscf/a.cfg' } });
  });

  it('saveConfigContent PUTs path and content', async () => {
    expect(await imsApi.saveConfigContent('/p', 'abc')).toBe(payload);
    expect(h.put).toHaveBeenCalledWith('/configs/content', { path: '/p', content: 'abc' });
  });
});

describe('rejections propagate', () => {
  it('does not swallow an axios error', async () => {
    h.post.mockRejectedValue(new Error('boom'));
    await expect(imsApi.enable()).rejects.toThrow('boom');
  });
});

describe('fetch-based calls', () => {
  it('install POSTs an empty JSON body with credentials and never touches axios', () => {
    const f = vi.fn().mockReturnValue('resp');
    vi.stubGlobal('fetch', f);
    expect(imsApi.install()).toBe('resp');
    expect(f).toHaveBeenLastCalledWith('/api/ims/install', {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(h.post).not.toHaveBeenCalled();
  });

  it('remove POSTs with credentials and no body', () => {
    const f = vi.fn().mockReturnValue('resp');
    vi.stubGlobal('fetch', f);
    expect(imsApi.remove()).toBe('resp');
    expect(f).toHaveBeenLastCalledWith('/api/ims/remove', { method: 'POST', credentials: 'include' });
    expect(h.post).not.toHaveBeenCalled();
  });
});
