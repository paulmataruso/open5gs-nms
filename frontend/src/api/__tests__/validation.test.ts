import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  inferConfig,
  getCapacity,
  pingUe,
  getSessions,
  startSession,
  stopSession,
  fetchSessionStatus,
  fetchRawLogs,
  forceCleanup,
  stopAll,
  createEventSource,
  type StartParams,
} from '../validation';

/**
 * This module uses raw fetch, not axios, and the server signals failure with
 * `{ ok: false, error }` in a 200 body. So the real contract is: every
 * throwing function must turn `ok:false` into an Error carrying the server's
 * message, and the two "soft" readers (fetchSessionStatus, fetchRawLogs) must
 * swallow failure into a safe value instead, because they are polled.
 */

const fetchMock = vi.fn();

function reply(body: unknown) {
  fetchMock.mockResolvedValueOnce({ json: async () => body });
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('inferConfig', () => {
  it('GETs /infer with credentials and returns only j.config', async () => {
    const config = { amfIp: '1.1.1.1' };
    reply({ ok: true, config, extra: 1 });
    expect(await inferConfig()).toBe(config);
    expect(fetchMock).toHaveBeenCalledWith('/api/validation/infer', { credentials: 'include' });
  });

  it('throws the server error message on ok:false', async () => {
    reply({ ok: false, error: 'no core' });
    await expect(inferConfig()).rejects.toThrow('no core');
  });
});

describe('getCapacity', () => {
  it('returns the whole body, not a sub-field', async () => {
    const body = { ok: true, cores: 4, totalMemGB: 8 };
    reply(body);
    expect(await getCapacity()).toBe(body);
    expect(fetchMock).toHaveBeenCalledWith('/api/validation/capacity', { credentials: 'include' });
  });

  it('throws on ok:false', async () => {
    reply({ ok: false, error: 'cap fail' });
    await expect(getCapacity()).rejects.toThrow('cap fail');
  });
});

describe('pingUe', () => {
  it('POSTs with the session in the path and the IP URL-encoded in the query', async () => {
    const body = { ok: true, reachable: true, lossPct: 0, raw: '' };
    reply(body);
    expect(await pingUe('sess1', '10.45.0.2&x=1')).toBe(body);
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/validation/ping/sess1?ip=${encodeURIComponent('10.45.0.2&x=1')}`,
      { method: 'POST', credentials: 'include' },
    );
  });

  it('throws on ok:false', async () => {
    reply({ ok: false, error: 'ping fail' });
    await expect(pingUe('s', '1.1.1.1')).rejects.toThrow('ping fail');
  });
});

describe('getSessions', () => {
  it('returns j.sessions', async () => {
    const sessions = [{ id: 'a' }];
    reply({ ok: true, sessions });
    expect(await getSessions()).toBe(sessions);
    expect(fetchMock).toHaveBeenCalledWith('/api/validation/sessions', { credentials: 'include' });
  });

  it('throws on ok:false', async () => {
    reply({ ok: false, error: 'bad' });
    await expect(getSessions()).rejects.toThrow('bad');
  });
});

describe('startSession', () => {
  const params: StartParams = {
    enable5G: true, enable4G: false, gnbCount: 1, gnbUeCount: 2, enbCount: 0, enbUeCount: 0,
    dnnOverride: 'internet',
  };

  it('POSTs the params as a JSON body and returns just the sessionId', async () => {
    reply({ ok: true, sessionId: 'new', noise: 1 });
    expect(await startSession(params)).toEqual({ sessionId: 'new' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/validation/start');
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('include');
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(JSON.parse(init.body)).toEqual(params);
  });

  it('throws on ok:false', async () => {
    reply({ ok: false, error: 'no capacity' });
    await expect(startSession(params)).rejects.toThrow('no capacity');
  });
});

describe('stopSession', () => {
  it('POSTs to /stop/<id> and resolves to undefined', async () => {
    reply({ ok: true });
    expect(await stopSession('abc')).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledWith('/api/validation/stop/abc', { method: 'POST', credentials: 'include' });
  });

  it('throws on ok:false', async () => {
    reply({ ok: false, error: 'nope' });
    await expect(stopSession('abc')).rejects.toThrow('nope');
  });
});

describe('fetchSessionStatus', () => {
  it('returns j.session on success', async () => {
    const session = { id: 'a' };
    reply({ ok: true, session });
    expect(await fetchSessionStatus('a')).toBe(session);
    expect(fetchMock).toHaveBeenCalledWith('/api/validation/status/a', { credentials: 'include' });
  });

  it('returns null on ok:false rather than throwing (polled)', async () => {
    reply({ ok: false, error: 'gone' });
    expect(await fetchSessionStatus('a')).toBeNull();
  });

  it('returns null when the request itself fails', async () => {
    fetchMock.mockRejectedValueOnce(new Error('network'));
    expect(await fetchSessionStatus('a')).toBeNull();
  });
});

describe('fetchRawLogs', () => {
  it('projects only the four log arrays', async () => {
    reply({ ok: true, gnb: ['g'], enb: ['e'], ue5g: ['u5'], ue4g: ['u4'], extra: 1 });
    expect(await fetchRawLogs('a')).toEqual({ gnb: ['g'], enb: ['e'], ue5g: ['u5'], ue4g: ['u4'] });
    expect(fetchMock).toHaveBeenCalledWith('/api/validation/raw-logs/a', { credentials: 'include' });
  });

  it('returns empty logs on ok:false', async () => {
    reply({ ok: false });
    expect(await fetchRawLogs('a')).toEqual({ gnb: [], enb: [], ue5g: [], ue4g: [] });
  });

  it('returns empty logs when the request fails', async () => {
    fetchMock.mockRejectedValueOnce(new Error('network'));
    expect(await fetchRawLogs('a')).toEqual({ gnb: [], enb: [], ue5g: [], ue4g: [] });
  });
});

describe('forceCleanup', () => {
  it('POSTs and returns j.results', async () => {
    reply({ ok: true, results: ['removed x'] });
    expect(await forceCleanup()).toEqual(['removed x']);
    expect(fetchMock).toHaveBeenCalledWith('/api/validation/force-cleanup', { method: 'POST', credentials: 'include' });
  });

  it('throws on ok:false', async () => {
    reply({ ok: false, error: 'busy' });
    await expect(forceCleanup()).rejects.toThrow('busy');
  });
});

describe('stopAll', () => {
  it('POSTs /stop-all and resolves to undefined', async () => {
    reply({ ok: true });
    expect(await stopAll()).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledWith('/api/validation/stop-all', { method: 'POST', credentials: 'include' });
  });

  it('throws on ok:false', async () => {
    reply({ ok: false, error: 'stuck' });
    await expect(stopAll()).rejects.toThrow('stuck');
  });
});

describe('createEventSource', () => {
  type Listener = (e: { data: string }) => void;
  let instances: FakeES[];

  class FakeES {
    url: string;
    opts: unknown;
    listeners: Record<string, Listener> = {};
    onerror: (() => void) | null = null;
    close = vi.fn();
    constructor(url: string, opts: unknown) {
      this.url = url;
      this.opts = opts;
      instances.push(this);
    }
    addEventListener(name: string, fn: Listener) {
      this.listeners[name] = fn;
    }
  }

  beforeEach(() => {
    instances = [];
    vi.stubGlobal('EventSource', FakeES);
  });

  it('connects to /events with credentials', () => {
    createEventSource(() => {});
    expect(instances[0].url).toBe('/api/validation/events');
    expect(instances[0].opts).toEqual({ withCredentials: true });
  });

  it('forwards init, session and log events with JSON-parsed payloads', () => {
    const onEvent = vi.fn();
    createEventSource(onEvent);
    const es = instances[0];
    es.listeners.init({ data: '{"a":1}' });
    es.listeners.session({ data: '{"b":2}' });
    es.listeners.log({ data: '"line"' });
    expect(onEvent.mock.calls).toEqual([
      ['init', { a: 1 }],
      ['session', { b: 2 }],
      ['log', 'line'],
    ]);
  });

  it('closes on error so the browser does not auto-reconnect forever', () => {
    createEventSource(() => {});
    instances[0].onerror?.();
    expect(instances[0].close).toHaveBeenCalledTimes(1);
  });

  it('returns a disposer that closes the stream', () => {
    const dispose = createEventSource(() => {});
    dispose();
    expect(instances[0].close).toHaveBeenCalledTimes(1);
  });
});
