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

import { hnbgwApi, parseHnbList } from '../hnbgw';

const payload = { success: true, marker: 'body' };

beforeEach(() => {
  for (const m of [h.get, h.post, h.put, h.del]) {
    m.mockReset();
    m.mockResolvedValue({ data: payload });
  }
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('instance', () => {
  it('is rooted at /api/hnbgw and sends the session cookie', () => {
    expect(h.createArgs).toEqual({ baseURL: '/api/hnbgw', withCredentials: true });
  });
});

describe('axios calls return response.data', () => {
  it.each([
    ['getStatus', () => hnbgwApi.getStatus(), 'get', ['/status']],
    ['start', () => hnbgwApi.start(), 'post', ['/start']],
    ['stop', () => hnbgwApi.stop(), 'post', ['/stop']],
    ['restart', () => hnbgwApi.restart(), 'post', ['/restart']],
    ['removeVirtualHnb', () => hnbgwApi.removeVirtualHnb(), 'post', ['/virtual-hnb/remove']],
  ] as const)('%s', async (_n, call, verb, args) => {
    const r = await (call as () => Promise<unknown>)();
    expect(h[verb]).toHaveBeenCalledWith(...args);
    expect(r).toBe(payload);
  });

  it('configure posts the input unchanged', async () => {
    const input = { rncId: 5, iuhLocalIp: '127.0.1.8', iuhLocalPort: 29169 };
    expect(await hnbgwApi.configure(input)).toBe(payload);
    expect(h.post).toHaveBeenCalledWith('/configure', input);
  });

  it('does not swallow an axios error', async () => {
    h.get.mockRejectedValue(new Error('boom'));
    await expect(hnbgwApi.getStatus()).rejects.toThrow('boom');
  });
});

describe('fetch-based calls', () => {
  it('install, uninstall and deployVirtualHnb use fetch and never touch axios', () => {
    // Streaming endpoints: axios would buffer the whole response.
    const f = vi.fn().mockReturnValue('resp');
    vi.stubGlobal('fetch', f);
    expect(hnbgwApi.install()).toBe('resp');
    expect(f).toHaveBeenLastCalledWith('/api/hnbgw/install', { method: 'POST', credentials: 'include' });
    hnbgwApi.uninstall();
    expect(f).toHaveBeenLastCalledWith('/api/hnbgw/uninstall', { method: 'POST', credentials: 'include' });
    hnbgwApi.deployVirtualHnb();
    expect(f).toHaveBeenLastCalledWith('/api/hnbgw/virtual-hnb/deploy', { method: 'POST', credentials: 'include' });
    expect(h.post).not.toHaveBeenCalled();
  });
});

describe('parseHnbList', () => {
  const sample = [
    'HNB (r=10.0.2.60:29169<->l=127.0.1.8:29169) "hnb-one"',
    '    MCC 001 MNC 01 LAC 7 RAC 2 SAC 3 CID 4 SCTP-stream:1',
    'HNB (r=10.0.2.61:1<->l=127.0.1.8:29169) "hnb-two"',
    '    MCC 1 MNC 70 LAC 10 RAC 20 SAC 30 CID 40',
  ].join('\n');

  it('extracts identity, remote address (without port-of-local) and numeric fields', () => {
    expect(parseHnbList(sample)).toEqual([
      { remoteAddr: '10.0.2.60:29169', identity: 'hnb-one', mcc: 1, mnc: 1, lac: 7, rac: 2, sac: 3, cid: 4 },
      { remoteAddr: '10.0.2.61:1', identity: 'hnb-two', mcc: 1, mnc: 70, lac: 10, rac: 20, sac: 30, cid: 40 },
    ]);
  });

  it('returns an empty list for empty or unrelated output', () => {
    expect(parseHnbList('')).toEqual([]);
    expect(parseHnbList('no hnbs here')).toEqual([]);
  });

  it('skips a header with no detail line instead of inventing zeros', () => {
    // A half-printed entry must not show as an HNB with MCC 0.
    expect(parseHnbList('HNB (r=1.2.3.4:5<->l=a:b) "x"\nnothing useful')).toEqual([]);
  });

  it('skips a header on the final line with no following line', () => {
    expect(parseHnbList('HNB (r=1.2.3.4:5<->l=a:b) "x"')).toEqual([]);
  });

  it('accepts an empty identity', () => {
    const r = parseHnbList('HNB (r=1.2.3.4:5<->l=a:b) ""\n MCC 1 MNC 1 LAC 1 RAC 1 SAC 1 CID 1');
    expect(r[0].identity).toBe('');
  });
});
