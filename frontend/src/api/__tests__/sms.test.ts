import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => ({
  createArgs: undefined as unknown,
  get: vi.fn(), post: vi.fn(), put: vi.fn(),
}));

vi.mock('axios', () => ({
  default: {
    create: (cfg: unknown) => {
      h.createArgs = cfg;
      return { get: h.get, post: h.post, put: h.put };
    },
  },
}));

import { smsApi } from '../sms';

const fetchMock = vi.fn();

beforeEach(() => {
  for (const m of [h.get, h.post, h.put]) m.mockReset();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('smsApi', () => {
  const body = { marker: 'body' };

  it('is rooted at /api/sms with credentials', () => {
    expect(h.createArgs).toEqual({ baseURL: '/api/sms', withCredentials: true });
  });

  it.each([
    ['getStatus', () => smsApi.getStatus(), '/status'],
    ['getConfigs', () => smsApi.getConfigs(), '/configs'],
  ] as const)('%s GETs and returns response.data', async (_n, call, url) => {
    h.get.mockResolvedValue({ data: body });
    expect(await call()).toBe(body);
    expect(h.get).toHaveBeenCalledWith(url);
  });

  it.each([
    ['syncSubscribers', () => smsApi.syncSubscribers(), '/sync-subscribers'],
    ['enable', () => smsApi.enable(), '/enable'],
    ['disable', () => smsApi.disable(), '/disable'],
    ['start', () => smsApi.start(), '/start'],
    ['stop', () => smsApi.stop(), '/stop'],
    ['restart', () => smsApi.restart(), '/restart'],
  ] as const)('%s POSTs %s with no body', async (_n, call, url) => {
    h.post.mockResolvedValue({ data: body });
    expect(await call()).toBe(body);
    expect(h.post).toHaveBeenCalledWith(url);
  });

  it('configure posts the input unchanged', async () => {
    h.post.mockResolvedValue({ data: body });
    const input = { mscBindIp: '127.0.0.1', hlrBindIp: '127.0.0.2', mmeLocalIp: '127.0.0.3' };
    expect(await smsApi.configure(input)).toBe(body);
    expect(h.post).toHaveBeenCalledWith('/configure', input);
  });

  it('sendTest posts to/from/text', async () => {
    h.post.mockResolvedValue({ data: body });
    expect(await smsApi.sendTest('1', '2', 'hi')).toBe(body);
    expect(h.post).toHaveBeenCalledWith('/send-test', { to: '1', from: '2', text: 'hi' });
  });

  it('getConfigContent sends the path as a query param, not in the URL', async () => {
    h.get.mockResolvedValue({ data: body });
    expect(await smsApi.getConfigContent('/etc/a b/c.cfg')).toBe(body);
    expect(h.get).toHaveBeenCalledWith('/configs/content', { params: { path: '/etc/a b/c.cfg' } });
  });

  it('saveConfigContent PUTs path and content', async () => {
    h.put.mockResolvedValue({ data: body });
    expect(await smsApi.saveConfigContent('/p', 'text')).toBe(body);
    expect(h.put).toHaveBeenCalledWith('/configs/content', { path: '/p', content: 'text' });
  });

  it('restartServices posts the service list', async () => {
    h.post.mockResolvedValue({ data: body });
    expect(await smsApi.restartServices(['a', 'b'])).toBe(body);
    expect(h.post).toHaveBeenCalledWith('/configs/restart', { services: ['a', 'b'] });
  });

  it.each([
    ['install', () => smsApi.install(), '/api/sms/install'],
    ['uninstall', () => smsApi.uninstall(), '/api/sms/uninstall'],
  ] as const)('%s uses fetch (streamed) and never axios', async (_n, call, url) => {
    // Streaming install output cannot go through axios, which buffers the body.
    const res = { ok: true };
    fetchMock.mockResolvedValue(res);
    expect(await call()).toBe(res);
    expect(fetchMock).toHaveBeenCalledWith(url, { method: 'POST', credentials: 'include' });
    expect(h.get).not.toHaveBeenCalled();
    expect(h.post).not.toHaveBeenCalled();
  });
});
