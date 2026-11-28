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

import { sasApi, sasbenchUiUrl } from '../sas';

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

  it('has no write calls: SASBench state is changed only in its own UI', () => {
    expect(Object.keys(sasApi).sort()).toEqual(['getCbsds', 'getGrants', 'getSpectrum', 'getStatus', 'getVersion']);
  });
});

describe('sasbenchUiUrl', () => {
  it('is built from the browser location, not anything the backend reports', () => {
    expect(sasbenchUiUrl(8094)).toBe(`${window.location.protocol}//${window.location.hostname}:8094/`);
  });
});
