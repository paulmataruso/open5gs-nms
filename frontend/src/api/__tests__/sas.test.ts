import { describe, it, expect, vi, beforeEach } from 'vitest';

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

import { sasApi, sasbenchUiUrl, parseUpdateOutcome } from '../sas';

beforeEach(() => {
  for (const m of [h.get, h.post, h.put]) m.mockReset();
});

describe('sasApi', () => {
  it('is rooted at /api/sas with credentials', () => {
    expect(h.createArgs).toEqual({ baseURL: '/api/sas', withCredentials: true });
  });

  it.each([
    ['getStatus', () => sasApi.getStatus(), '/status'],
    ['getCbsds', () => sasApi.getCbsds(), '/cbsds'],
    ['getGrants', () => sasApi.getGrants(), '/grants'],
    ['getSpectrum', () => sasApi.getSpectrum(), '/spectrum'],
  ] as const)('%s GETs %s and returns response.data', async (_n, call, url) => {
    const body = { marker: url };
    h.get.mockResolvedValue({ data: body });
    expect(await call()).toBe(body);
    expect(h.get).toHaveBeenCalledWith(url);
  });

  it('getVersion omits refresh by default so the page poll never hits the git remote', async () => {
    h.get.mockResolvedValue({ data: { managed: true } });
    expect(await sasApi.getVersion()).toEqual({ managed: true });
    expect(h.get).toHaveBeenCalledWith('/version', { params: undefined });
  });

  it('getVersion(true) sends refresh=1', async () => {
    h.get.mockResolvedValue({ data: {} });
    await sasApi.getVersion(true);
    expect(h.get).toHaveBeenCalledWith('/version', { params: { refresh: '1' } });
  });

  it('exposes only reads plus the streaming update', () => {
    expect(Object.keys(sasApi).sort()).toEqual(['getCbsds', 'getGrants', 'getSpectrum', 'getStatus', 'getVersion', 'update']);
  });

  function streamOf(chunks: string[], ok = true) {
    const enc = new TextEncoder();
    let i = 0;
    return {
      ok,
      body: { getReader: () => ({ read: async () => (i < chunks.length ? { done: false, value: enc.encode(chunks[i++]) } : { done: true, value: undefined }) }) },
    };
  }

  it('update POSTs the target and streams chunks, ok on a final tick', async () => {
    const f = vi.fn().mockResolvedValue(streamOf(['building\n', '\u2705 done\n']));
    vi.stubGlobal('fetch', f);
    const seen: string[] = [];
    const r = await sasApi.update('release', (c) => seen.push(c));
    expect(f).toHaveBeenCalledWith('/api/sas/update', expect.objectContaining({ method: 'POST', credentials: 'include', body: JSON.stringify({ target: 'release' }) }));
    expect(seen).toEqual(['building\n', '\u2705 done\n']);
    expect(r.ok).toBe(true);
    vi.unstubAllGlobals();
  });

  it('update is a failure on a cross, or with no final marker', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(streamOf(['x\n', '\u274c bad\n'])));
    expect((await sasApi.update('upstream', () => {})).ok).toBe(false);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(streamOf(['just output\n'])));
    expect((await sasApi.update('upstream', () => {})).ok).toBe(false);
    vi.unstubAllGlobals();
  });

  it('parseUpdateOutcome only trusts the last line', () => {
    expect(parseUpdateOutcome('\u2705 a\n\u274c b\n')).toBe(false);
    expect(parseUpdateOutcome('')).toBe(false);
  });
});

describe('sasbenchUiUrl', () => {
  it('is built from the browser location, not anything the backend reports', () => {
    expect(sasbenchUiUrl(8094)).toBe(`${window.location.protocol}//${window.location.hostname}:8094/`);
  });
});
