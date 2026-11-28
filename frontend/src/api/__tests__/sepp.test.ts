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

import { seppApi } from '../sepp';

beforeEach(() => {
  for (const m of [h.get, h.post, h.put]) m.mockReset();
});

describe('seppApi', () => {
  const body = { success: true, marker: 'body' };

  it('is rooted at /api/sepp with credentials', () => {
    expect(h.createArgs).toEqual({ baseURL: '/api/sepp', withCredentials: true });
  });

  it('generateCerts posts the fqdn and returns response.data', async () => {
    h.post.mockResolvedValue({ data: body });
    expect(await seppApi.generateCerts('sepp1.example.org')).toBe(body);
    expect(h.post).toHaveBeenCalledWith('/generate-certs', { fqdn: 'sepp1.example.org' });
  });

  it('getCert GETs /cert', async () => {
    h.get.mockResolvedValue({ data: body });
    expect(await seppApi.getCert()).toBe(body);
    expect(h.get).toHaveBeenCalledWith('/cert');
  });

  it('savePeerCert posts the cert text', async () => {
    h.post.mockResolvedValue({ data: body });
    expect(await seppApi.savePeerCert('PEM')).toBe(body);
    expect(h.post).toHaveBeenCalledWith('/peer-cert', { cert: 'PEM' });
  });

  it('getPeerCert GETs /peer-cert (distinct from our own /cert)', async () => {
    h.get.mockResolvedValue({ data: body });
    expect(await seppApi.getPeerCert()).toBe(body);
    expect(h.get).toHaveBeenCalledWith('/peer-cert');
  });
});
