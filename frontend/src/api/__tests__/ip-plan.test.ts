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

import { ipPlanApi } from '../ip-plan';

beforeEach(() => {
  for (const m of [h.get, h.post, h.put]) m.mockReset();
});

describe('ipPlanApi', () => {
  const body = { marker: 'body' };

  it('is rooted at /api/ip-plan with credentials', () => {
    expect(h.createArgs).toEqual({ baseURL: '/api/ip-plan', withCredentials: true });
  });

  it('list GETs / and returns response.data', async () => {
    h.get.mockResolvedValue({ data: body });
    expect(await ipPlanApi.list()).toBe(body);
    expect(h.get).toHaveBeenCalledWith('/');
  });

  it('suggest GETs /suggest', async () => {
    h.get.mockResolvedValue({ data: body });
    expect(await ipPlanApi.suggest()).toBe(body);
    expect(h.get).toHaveBeenCalledWith('/suggest');
  });

  it('propose posts the subnet', async () => {
    h.post.mockResolvedValue({ data: body });
    expect(await ipPlanApi.propose('10.0.0.0/24')).toBe(body);
    expect(h.post).toHaveBeenCalledWith('/propose', { subnet: '10.0.0.0/24' });
  });

  it('apply posts the entries array unchanged', async () => {
    h.post.mockResolvedValue({ data: body });
    const entries = [{ service: 'a', ip: '1.1.1.1' }];
    expect(await ipPlanApi.apply(entries)).toBe(body);
    expect(h.post).toHaveBeenCalledWith('/apply', { entries });
  });

  it('getApplyStatus GETs /apply/status', async () => {
    h.get.mockResolvedValue({ data: body });
    expect(await ipPlanApi.getApplyStatus()).toBe(body);
    expect(h.get).toHaveBeenCalledWith('/apply/status');
  });

  describe('get', () => {
    const entries = [
      { service: 'a', current: '1.1.1.1', planned: '2.2.2.2' },
      { service: 'b', current: '3.3.3.3', planned: null },
    ];

    it('returns the PLANNED value, never current, from the list endpoint', async () => {
      // Pre-fill must only reflect an explicit Apply Plan run, not another module's live state.
      h.get.mockResolvedValue({ data: { entries } });
      expect(await ipPlanApi.get('a')).toBe('2.2.2.2');
      expect(h.get).toHaveBeenCalledWith('/');
    });

    it('returns null when planned is null or the service is absent', async () => {
      h.get.mockResolvedValue({ data: { entries } });
      expect(await ipPlanApi.get('b')).toBeNull();
      expect(await ipPlanApi.get('missing')).toBeNull();
    });
  });
});
