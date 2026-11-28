import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { listImsTestNumbers, createImsTestNumber, stopImsTestNumber, placeImsTestCall, hangupImsTestCall } from '../imsTestNumbers';

// This module uses fetch only; there is no axios instance to mock.
const f = vi.fn();
const reply = (body: unknown) => f.mockResolvedValue({ json: async () => body });

beforeEach(() => { f.mockReset(); vi.stubGlobal('fetch', f); });
afterEach(() => { vi.unstubAllGlobals(); });

const BASE = '/api/validation/ims-test-numbers';

describe('listImsTestNumbers', () => {
  it('GETs the base URL with credentials and returns the narrowed testNumbers', async () => {
    const list = [{ msisdn: '1' }];
    reply({ success: true, testNumbers: list });
    expect(await listImsTestNumbers()).toBe(list);
    expect(f).toHaveBeenCalledWith(BASE, { credentials: 'include' });
  });
  it('throws the server error, or a default when none is given', async () => {
    reply({ success: false, error: 'nope' });
    await expect(listImsTestNumbers()).rejects.toThrow('nope');
    reply({ success: false });
    await expect(listImsTestNumbers()).rejects.toThrow('Failed to list test numbers');
  });
});

describe('createImsTestNumber', () => {
  it('sends the msisdn and returns the narrowed testNumber', async () => {
    const tn = { msisdn: '555' };
    reply({ success: true, testNumber: tn });
    expect(await createImsTestNumber('555')).toBe(tn);
    expect(f).toHaveBeenCalledWith(BASE, {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msisdn: '555' }),
    });
  });
  it('sends an empty object (auto-assign) when no msisdn, including an empty string', async () => {
    reply({ success: true, testNumber: {} });
    await createImsTestNumber();
    expect(JSON.parse(f.mock.calls[0][1].body)).toEqual({});
    await createImsTestNumber('');
    expect(JSON.parse(f.mock.calls[1][1].body)).toEqual({});
  });
  it('throws server error or default', async () => {
    reply({ success: false, error: 'dup' });
    await expect(createImsTestNumber('1')).rejects.toThrow('dup');
    reply({ success: false });
    await expect(createImsTestNumber()).rejects.toThrow('Failed to create test number');
  });
});

describe('stopImsTestNumber', () => {
  it('DELETEs the encoded msisdn and resolves to undefined', async () => {
    reply({ success: true });
    expect(await stopImsTestNumber('a/b c')).toBeUndefined();
    expect(f).toHaveBeenCalledWith(`${BASE}/a%2Fb%20c`, { method: 'DELETE', credentials: 'include' });
  });
  it('throws server error or default', async () => {
    reply({ success: false, error: 'gone' });
    await expect(stopImsTestNumber('1')).rejects.toThrow('gone');
    reply({ success: false });
    await expect(stopImsTestNumber('1')).rejects.toThrow('Failed to stop test number');
  });
});

describe('placeImsTestCall', () => {
  it('POSTs targetNumber to the encoded msisdn call path', async () => {
    reply({ success: true });
    expect(await placeImsTestCall('a/b c', '999')).toBeUndefined();
    expect(f).toHaveBeenCalledWith(`${BASE}/a%2Fb%20c/call`, {
      method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetNumber: '999' }),
    });
  });
  it('throws server error or default', async () => {
    reply({ success: false, error: 'busy' });
    await expect(placeImsTestCall('1', '2')).rejects.toThrow('busy');
    reply({ success: false });
    await expect(placeImsTestCall('1', '2')).rejects.toThrow('Failed to place call');
  });
});

describe('hangupImsTestCall', () => {
  it('POSTs to the encoded msisdn hangup path', async () => {
    reply({ success: true });
    expect(await hangupImsTestCall('a/b c')).toBeUndefined();
    expect(f).toHaveBeenCalledWith(`${BASE}/a%2Fb%20c/hangup`, { method: 'POST', credentials: 'include' });
  });
  it('throws server error or default', async () => {
    reply({ success: false, error: 'x' });
    await expect(hangupImsTestCall('1')).rejects.toThrow('x');
    reply({ success: false });
    await expect(hangupImsTestCall('1')).rejects.toThrow('Failed to hang up');
  });
});
