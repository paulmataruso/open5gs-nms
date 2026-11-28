import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getUeBlockStatus, installUeDetachTool, getBlockedUes, blockUe, unblockUe, deregisterUe } from '../ueBlock';

// fetch-only module; no axios instance exists to mock.
const f = vi.fn();
const reply = (body: unknown, ok = true) => f.mockResolvedValue({ ok, json: async () => body });

beforeEach(() => { f.mockReset(); vi.stubGlobal('fetch', f); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('getUeBlockStatus', () => {
  it('GETs /status and returns the parsed body as-is', async () => {
    const body = { success: true, built: true, open5gsSrcAvailable: false };
    reply(body);
    expect(await getUeBlockStatus()).toBe(body);
    expect(f).toHaveBeenCalledWith('/api/ue-block/status', { credentials: 'include' });
  });
});

describe('installUeDetachTool', () => {
  it('returns the raw fetch Response for streaming', () => {
    f.mockReturnValue('resp');
    expect(installUeDetachTool()).toBe('resp');
    expect(f).toHaveBeenCalledWith('/api/ue-block/install', { method: 'POST', credentials: 'include' });
  });
});

describe('getBlockedUes', () => {
  it('returns the list on success', async () => {
    const list = [{ imsi: '1' }];
    reply(list);
    expect(await getBlockedUes()).toBe(list);
    expect(f).toHaveBeenCalledWith('/api/ue-block', { credentials: 'include' });
  });
  it('returns an empty list on a non-ok response instead of throwing', async () => {
    // The page polls this; an error must not blank or crash the table.
    reply({ error: 'x' }, false);
    expect(await getBlockedUes()).toEqual([]);
  });
});

describe('blockUe', () => {
  it('POSTs to the encoded imsi and returns the result', async () => {
    const body = { success: true, imsi: 'a/b c', detach: { attempted: true } };
    reply(body);
    expect(await blockUe('a/b c')).toBe(body);
    expect(f).toHaveBeenCalledWith('/api/ue-block/a%2Fb%20c', { method: 'POST', credentials: 'include' });
  });
  it('throws the server error, or a default, when not ok', async () => {
    reply({ error: 'bad' }, false);
    await expect(blockUe('1')).rejects.toThrow('bad');
    reply({}, false);
    await expect(blockUe('1')).rejects.toThrow('Failed to block UE');
  });
});

describe('unblockUe', () => {
  it('DELETEs the encoded imsi and resolves to undefined', async () => {
    reply({ success: true });
    expect(await unblockUe('a/b c')).toBeUndefined();
    expect(f).toHaveBeenCalledWith('/api/ue-block/a%2Fb%20c', { method: 'DELETE', credentials: 'include' });
  });
  it('throws the server error, or a default, when not ok', async () => {
    reply({ error: 'bad' }, false);
    await expect(unblockUe('1')).rejects.toThrow('bad');
    reply({}, false);
    await expect(unblockUe('1')).rejects.toThrow('Failed to unblock UE');
  });
});

describe('deregisterUe', () => {
  it('POSTs under /api/ue (not /api/ue-block) with the encoded imsi', async () => {
    // Bounce installs no block, so it must not hit the blocking namespace.
    const body = { success: true, imsi: 'x', status: 'detached-sent' };
    reply(body);
    expect(await deregisterUe('a/b c')).toBe(body);
    expect(f).toHaveBeenCalledWith('/api/ue/a%2Fb%20c/deregister', { method: 'POST', credentials: 'include' });
  });
  it('returns an expected non-success status as data, not an error, when ok', async () => {
    const body = { success: false, status: 'not-attached' };
    reply(body);
    expect(await deregisterUe('1')).toBe(body);
  });
  it('throws the server error, or a default, when not ok', async () => {
    reply({ error: 'bad' }, false);
    await expect(deregisterUe('1')).rejects.toThrow('bad');
    reply({}, false);
    await expect(deregisterUe('1')).rejects.toThrow('Failed to bounce UE');
  });
});
