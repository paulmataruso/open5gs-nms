import { describe, it, expect, vi, beforeEach } from 'vitest';

/** apnProfilesApi owns its axios instance; only promote encodes its path param. */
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

import { apnProfilesApi, type ApnProfileInput } from '../apnProfiles';

const input: ApnProfileInput = {
  dnn: 'internet', dev: 'ogstun', subnet: '10.45.0.0/16', gateway: '10.45.0.1',
  qos: { index: 9, arp: { priority_level: 8, pre_emption_capability: 1, pre_emption_vulnerability: 1 } },
  staticRangeStart: null, staticRangeEnd: null, dynamicRangeStart: null, dynamicRangeEnd: null,
};

beforeEach(() => {
  for (const m of [h.get, h.post, h.put, h.del]) m.mockReset();
});

describe('instance', () => {
  it('is rooted at /api/apn-profiles with credentials and a 15s timeout', () => {
    expect(h.createArgs).toMatchObject({ baseURL: '/api/apn-profiles', withCredentials: true, timeout: 15000 });
  });
});

describe('apnProfilesApi', () => {
  it('list narrows to data.profiles', async () => {
    h.get.mockResolvedValue({ data: { profiles: [{ dnn: 'a' }], x: 1 } });
    expect(await apnProfilesApi.list()).toEqual([{ dnn: 'a' }]);
    expect(h.get).toHaveBeenCalledWith('/');
  });
  it('getIPv6Settings returns only parentPrefix', async () => {
    h.get.mockResolvedValue({ data: { parentPrefix: 'fd00::/48', extra: 1 } });
    expect(await apnProfilesApi.getIPv6Settings()).toEqual({ parentPrefix: 'fd00::/48' });
    expect(h.get).toHaveBeenCalledWith('/ipv6-settings');
  });
  it('updateIPv6Settings PUTs the prefix and returns only parentPrefix', async () => {
    h.put.mockResolvedValue({ data: { parentPrefix: 'fd00::/48', extra: 1 } });
    expect(await apnProfilesApi.updateIPv6Settings('fd00::/48')).toEqual({ parentPrefix: 'fd00::/48' });
    expect(h.put).toHaveBeenCalledWith('/ipv6-settings', { parentPrefix: 'fd00::/48' });
  });
  it('updateIPv6Settings sends null to clear the prefix', async () => {
    // null (not undefined) is what clears it; undefined would drop the key from JSON.
    h.put.mockResolvedValue({ data: { parentPrefix: null } });
    expect(await apnProfilesApi.updateIPv6Settings(null)).toEqual({ parentPrefix: null });
    expect(h.put.mock.calls[0][1]).toEqual({ parentPrefix: null });
  });
  it('previewNextIPv6Subnet narrows to data.next, preserving null', async () => {
    h.get.mockResolvedValue({ data: { next: null } });
    expect(await apnProfilesApi.previewNextIPv6Subnet()).toBeNull();
    expect(h.get).toHaveBeenCalledWith('/ipv6-preview');
    h.get.mockResolvedValue({ data: { next: { subnet: 's', gateway: 'g' } } });
    expect(await apnProfilesApi.previewNextIPv6Subnet()).toEqual({ subnet: 's', gateway: 'g' });
  });
  it('create POSTs input unchanged and returns data.profile', async () => {
    h.post.mockResolvedValue({ data: { profile: { id: 'p' } } });
    expect(await apnProfilesApi.create(input)).toEqual({ id: 'p' });
    expect(h.post).toHaveBeenCalledWith('/', input);
  });
  it('update PUTs to /:id and returns data.profile', async () => {
    h.put.mockResolvedValue({ data: { profile: { id: 'p' } } });
    expect(await apnProfilesApi.update('p1', input)).toEqual({ id: 'p' });
    expect(h.put).toHaveBeenCalledWith('/p1', input);
  });
  it('remove DELETEs /:id and resolves void', async () => {
    h.del.mockResolvedValue({ data: { success: true } });
    expect(await apnProfilesApi.remove('p1')).toBeUndefined();
    expect(h.del).toHaveBeenCalledWith('/p1');
  });
  it('promote encodes the dnn (slash and space) and returns data.profile', async () => {
    // DNNs are operator-typed and may contain dots/odd chars; unencoded they would split the route.
    h.post.mockResolvedValue({ data: { profile: { id: 'p' } } });
    expect(await apnProfilesApi.promote('my apn/x')).toEqual({ id: 'p' });
    expect(h.post).toHaveBeenCalledWith('/my%20apn%2Fx/promote');
  });
});
