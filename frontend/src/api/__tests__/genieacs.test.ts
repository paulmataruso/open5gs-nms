import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * genieacsApi wraps its own axios instance. Device ids contain characters such
 * as "-" and "/"-adjacent serial formats that must be URL-encoded, so each
 * per-device call is checked with an id that needs encoding, proving the
 * argument reaches the URL and is escaped.
 */

const h = vi.hoisted(() => ({
  createArgs: undefined as unknown,
  get: vi.fn(), post: vi.fn(),
}));

vi.mock('axios', () => ({
  default: {
    create: (cfg: unknown) => {
      h.createArgs = cfg;
      return { get: h.get, post: h.post };
    },
  },
}));

import { genieacsApi } from '../genieacs';

const payload = { success: true, marker: 'body' };
const RAW_ID = 'AB12-Baicells/Nova 436Q-1234';
const ENC_ID = encodeURIComponent(RAW_ID);

beforeEach(() => {
  for (const m of [h.get, h.post]) {
    m.mockReset();
    m.mockResolvedValue({ data: payload });
  }
});

describe('instance', () => {
  it('is rooted at /api/genieacs with a JSON header, timeout and cookie', () => {
    expect(h.createArgs).toEqual({
      baseURL: '/api/genieacs',
      timeout: 35000,
      headers: { 'Content-Type': 'application/json' },
      withCredentials: true,
    });
  });
});

describe('list calls unwrap a field of the body', () => {
  it('getDevices GETs /devices and returns data.devices', async () => {
    h.get.mockResolvedValue({ data: { devices: ['d'] } });
    await expect(genieacsApi.getDevices()).resolves.toEqual(['d']);
    expect(h.get).toHaveBeenCalledWith('/devices');
  });

  it('getSercommDevices GETs /devices/sercomm and returns data.devices', async () => {
    h.get.mockResolvedValue({ data: { devices: ['s'] } });
    await expect(genieacsApi.getSercommDevices()).resolves.toEqual(['s']);
    expect(h.get).toHaveBeenCalledWith('/devices/sercomm');
  });

  it('listBackups encodes the id and returns data.backups', async () => {
    h.get.mockResolvedValue({ data: { backups: [{ filename: 'f', deviceId: 'd' }] } });
    await expect(genieacsApi.listBackups(RAW_ID)).resolves.toEqual([{ filename: 'f', deviceId: 'd' }]);
    expect(h.get).toHaveBeenCalledWith(`/backups/${ENC_ID}`);
  });
});

describe('per-device calls encode the id into the URL', () => {
  it.each([
    ['forceRefresh', (id: string) => genieacsApi.forceRefresh(id), '/refresh/'],
    ['refreshSercomm', (id: string) => genieacsApi.refreshSercomm(id), '/refresh-sercomm/'],
    ['reboot', (id: string) => genieacsApi.reboot(id), '/reboot/'],
    ['triggerBackup', (id: string) => genieacsApi.triggerBackup(id), '/backup/'],
  ])('%s POSTs %s<encoded id> with no body and returns response.data', async (_n, call, prefix) => {
    await expect(call(RAW_ID)).resolves.toBe(payload);
    expect(h.post).toHaveBeenCalledWith(`${prefix}${ENC_ID}`);
  });

  it('preview posts the provision input to /preview/:id', async () => {
    const input = { mcc: '001' } as never;
    await expect(genieacsApi.preview(RAW_ID, input)).resolves.toBe(payload);
    expect(h.post).toHaveBeenCalledWith(`/preview/${ENC_ID}`, input);
  });

  it('previewSercomm posts the input to /preview-sercomm/:id', async () => {
    const input = { mcc: '001' } as never;
    await expect(genieacsApi.previewSercomm(RAW_ID, input)).resolves.toBe(payload);
    expect(h.post).toHaveBeenCalledWith(`/preview-sercomm/${ENC_ID}`, input);
  });

  it('saveMmePool posts both the new and the original entries', async () => {
    // originalEntries lets the server skip untouched rows; dropping it would resend everything.
    const entries = [{ index: 1, plmn: '00101', mmeIp: '1.1.1.1', mmeStatus: '' }];
    const originals = [{ index: 1, plmn: '00101', mmeIp: '2.2.2.2', mmeStatus: '' }];
    await expect(genieacsApi.saveMmePool(RAW_ID, entries, originals)).resolves.toBe(payload);
    expect(h.post).toHaveBeenCalledWith(`/mme-pool/${ENC_ID}`, { entries, originalEntries: originals });
  });

  it('saveMmePoolConfig posts the config object as the body', async () => {
    const cfg = { enable: 'true', pool1List: 'a', pool2List: '', ipsecTunnelMap: '', pool1Status: '', pool2Status: '' };
    await expect(genieacsApi.saveMmePoolConfig(RAW_ID, cfg)).resolves.toBe(payload);
    expect(h.post).toHaveBeenCalledWith(`/mme-pool-config/${ENC_ID}`, cfg);
  });

  it.each([true, false])('setRf wraps enable=%s in the body', async (enable) => {
    await expect(genieacsApi.setRf(RAW_ID, enable)).resolves.toBe(payload);
    expect(h.post).toHaveBeenCalledWith(`/rf/${ENC_ID}`, { enable });
  });

  it.each([true, false])('setRfSercomm wraps enable=%s in the body', async (enable) => {
    await expect(genieacsApi.setRfSercomm(RAW_ID, enable)).resolves.toBe(payload);
    expect(h.post).toHaveBeenCalledWith(`/rf-sercomm/${ENC_ID}`, { enable });
  });
});

describe('fleet calls', () => {
  it('executeTasks posts deviceId and tasks together', async () => {
    const tasks = [{ url: '/x', body: { a: 1 } }];
    await expect(genieacsApi.executeTasks('dev', tasks)).resolves.toBe(payload);
    expect(h.post).toHaveBeenCalledWith('/execute-tasks', { deviceId: 'dev', tasks });
  });

  it('rebootAll posts /reboot-all with no body', async () => {
    await expect(genieacsApi.rebootAll()).resolves.toBe(payload);
    expect(h.post).toHaveBeenCalledWith('/reboot-all');
  });

  it.each([
    ['setRfAll', (e: boolean) => genieacsApi.setRfAll(e), '/rf-all'],
    ['setRfSercommAll', (e: boolean) => genieacsApi.setRfSercommAll(e), '/rf-sercomm-all'],
  ])('%s posts { enable } to %s', async (_n, call, url) => {
    await expect(call(true)).resolves.toBe(payload);
    expect(h.post).toHaveBeenCalledWith(url, { enable: true });
  });
});

describe('getBackupDownloadUrl', () => {
  it('builds a browser URL (not an axios call) with both parts encoded', () => {
    const url = genieacsApi.getBackupDownloadUrl(RAW_ID, 'a b/c.json');
    expect(url).toBe(`/api/genieacs/backups/${ENC_ID}/${encodeURIComponent('a b/c.json')}`);
    expect(h.get).not.toHaveBeenCalled();
  });
});
