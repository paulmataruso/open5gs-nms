import { describe, it, expect, vi, beforeEach } from 'vitest';

/** pcapApi owns its axios instance at /api/pcap. */
const h = vi.hoisted(() => ({
  createArgs: undefined as unknown,
  get: vi.fn(), post: vi.fn(), del: vi.fn(),
}));

vi.mock('axios', () => ({
  default: {
    create: (cfg: unknown) => {
      h.createArgs = cfg;
      return { get: h.get, post: h.post, delete: h.del };
    },
  },
}));

import { pcapApi } from '../pcap';

beforeEach(() => {
  for (const m of [h.get, h.post, h.del]) m.mockReset();
});

describe('instance', () => {
  it('is rooted at /api/pcap and sends the session cookie', () => {
    expect(h.createArgs).toEqual({ baseURL: '/api/pcap', withCredentials: true });
  });
});

describe('list calls narrow to one sub-field', () => {
  it.each([
    ['listInterfaces', () => pcapApi.listInterfaces(), '/interfaces', 'interfaces'],
    ['listNfs', () => pcapApi.listNfs(), '/nfs', 'nfs'],
    ['listPresets', () => pcapApi.listPresets(), '/presets', 'presets'],
    ['listCaptures', () => pcapApi.listCaptures(), '/captures', 'captures'],
  ] as const)('%s', async (_n, call, url, key) => {
    h.get.mockResolvedValue({ data: { [key]: ['x'], noise: 1 } });
    expect(await (call as () => Promise<unknown>)()).toEqual(['x']);
    expect(h.get).toHaveBeenCalledWith(url);
  });
});

describe('start / stop', () => {
  it('start posts input unchanged and returns data.capture', async () => {
    const input = { interfaces: ['lo'], scope: { mode: 'all' as const }, label: 'L' };
    h.post.mockResolvedValue({ data: { capture: { id: 'c' } } });
    expect(await pcapApi.start(input)).toEqual({ id: 'c' });
    expect(h.post).toHaveBeenCalledWith('/start', input);
  });
  it('stop posts to /stop/:id with no body and returns data.capture', async () => {
    h.post.mockResolvedValue({ data: { capture: { id: 'c' } } });
    expect(await pcapApi.stop('c')).toEqual({ id: 'c' });
    expect(h.post).toHaveBeenCalledWith('/stop/c');
  });
});

describe('capture detail', () => {
  it('getSummary returns the summary string only', async () => {
    h.get.mockResolvedValue({ data: { summary: 'text', other: 1 } });
    expect(await pcapApi.getSummary('c')).toBe('text');
    expect(h.get).toHaveBeenCalledWith('/captures/c/summary');
  });
  it('getPackets sends filter as a query param and returns only rows+truncated', async () => {
    h.get.mockResolvedValue({ data: { rows: [1], truncated: true, extra: 'x' } });
    expect(await pcapApi.getPackets('c', 'sip')).toEqual({ rows: [1], truncated: true });
    expect(h.get).toHaveBeenCalledWith('/captures/c/packets', { params: { filter: 'sip' } });
  });
  it('getPackets passes an empty filter as "" rather than omitting it', async () => {
    h.get.mockResolvedValue({ data: { rows: [], truncated: false } });
    await pcapApi.getPackets('c', '');
    expect(h.get.mock.calls[0][1]).toEqual({ params: { filter: '' } });
  });
  it('getPacketDetail interpolates the frame number and returns only tree+hex', async () => {
    h.get.mockResolvedValue({ data: { tree: [], hex: 'ff', extra: 1 } });
    expect(await pcapApi.getPacketDetail('c', 42)).toEqual({ tree: [], hex: 'ff' });
    expect(h.get).toHaveBeenCalledWith('/captures/c/packets/42');
  });
  it('delete issues DELETE /captures/:id and resolves void', async () => {
    h.del.mockResolvedValue({ data: { success: true } });
    expect(await pcapApi.delete('c')).toBeUndefined();
    expect(h.del).toHaveBeenCalledWith('/captures/c');
  });
});

describe('downloadUrl', () => {
  it('builds a URL string without making any request', () => {
    // Used as an <a href>, so it must be a full path including the /api prefix.
    expect(pcapApi.downloadUrl('c')).toBe('/api/pcap/captures/c/download');
    for (const m of [h.get, h.post, h.del]) expect(m).not.toHaveBeenCalled();
  });
  it('does not encode the id (documents current behaviour)', () => {
    expect(pcapApi.downloadUrl('a b/c')).toBe('/api/pcap/captures/a b/c/download');
  });
});
