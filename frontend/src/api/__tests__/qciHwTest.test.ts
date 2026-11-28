import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getQciHwTestStatus, installQciHwTest, getAttachedUes, runQciHwTest } from '../qciHwTest';

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('qciHwTest api', () => {
  it('getQciHwTestStatus fetches /status with credentials and returns parsed JSON', async () => {
    const status = { success: true, built: true };
    fetchMock.mockResolvedValue({ json: async () => status });
    expect(await getQciHwTestStatus()).toBe(status);
    expect(fetchMock).toHaveBeenCalledWith('/api/validation/qci-hw-test/status', { credentials: 'include' });
  });

  it('installQciHwTest POSTs and returns the raw Response for streaming', async () => {
    const res = { ok: true };
    fetchMock.mockResolvedValue(res);
    expect(await installQciHwTest()).toBe(res);
    expect(fetchMock).toHaveBeenCalledWith('/api/validation/qci-hw-test/install', { method: 'POST', credentials: 'include' });
  });

  it('getAttachedUes returns j.ues', async () => {
    fetchMock.mockResolvedValue({ json: async () => ({ ues: [{ imsi: '1' }] }) });
    expect(await getAttachedUes('10.0.2.100')).toEqual([{ imsi: '1' }]);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/validation/qci-hw-test/attached-ues?radioIp=10.0.2.100', { credentials: 'include' });
  });

  it('getAttachedUes falls back to [] when the response has no ues', async () => {
    fetchMock.mockResolvedValue({ json: async () => ({}) });
    expect(await getAttachedUes('1.2.3.4')).toEqual([]);
  });

  it('getAttachedUes encodes the radio IP so it cannot inject extra query params', async () => {
    fetchMock.mockResolvedValue({ json: async () => ({}) });
    await getAttachedUes('a b/c&x=1');
    expect(fetchMock.mock.calls[0][0]).toBe('/api/validation/qci-hw-test/attached-ues?radioIp=a%20b%2Fc%26x%3D1');
  });

  it('runQciHwTest POSTs a JSON body and returns the raw Response', async () => {
    const res = { ok: true };
    fetchMock.mockResolvedValue(res);
    expect(await runQciHwTest('10.0.2.100', 1)).toBe(res);
    expect(fetchMock).toHaveBeenCalledWith('/api/validation/qci-hw-test/run', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ radioIp: '10.0.2.100', qci: 1 }),
    });
  });
});
