import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * backupApi has its own axios instance with a 60s timeout (restores are slow).
 * Restore verbs hit destructive endpoints, so each name/body key is pinned.
 */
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

import { backupApi } from '../backup';

const payload = { success: true, marker: 'body' };

beforeEach(() => {
  for (const m of [h.get, h.post, h.put]) {
    m.mockReset();
    m.mockResolvedValue({ data: payload });
  }
});

describe('instance', () => {
  it('is rooted at /api with a 60s timeout', () => {
    expect(h.createArgs).toMatchObject({ baseURL: '/api', timeout: 60000 });
  });
});

describe('calls without a body', () => {
  it.each([
    ['createMongoBackup', () => backupApi.createMongoBackup(), 'post', '/backup/mongo'],
    ['createConfigBackup', () => backupApi.createConfigBackup(), 'post', '/backup/config'],
    ['listBackups', () => backupApi.listBackups(), 'get', '/backup/list'],
    ['getSettings', () => backupApi.getSettings(), 'get', '/backup/settings'],
    ['getLastConfigBackup', () => backupApi.getLastConfigBackup(), 'get', '/backup/last-config'],
    ['getFullRestoreStatus', () => backupApi.getFullRestoreStatus(), 'get', '/backup/full/restore/status'],
  ] as const)('%s returns response.data', async (_n, call, verb, url) => {
    const r = await (call as () => Promise<unknown>)();
    expect(r).toBe(payload);
    expect(h[verb]).toHaveBeenCalledTimes(1);
    expect(h[verb]).toHaveBeenCalledWith(url);
  });
});

describe('calls with a body', () => {
  // mongo vs config restore differ only by path; swapping restores the wrong store.
  it.each([
    ['restoreMongoBackup', () => backupApi.restoreMongoBackup('m1'), 'post', '/backup/restore/mongo', { backupName: 'm1' }],
    ['restoreConfigBackup', () => backupApi.restoreConfigBackup('c1'), 'post', '/backup/restore/config', { backupName: 'c1' }],
    ['restoreBoth', () => backupApi.restoreBoth('c1', 'm1'), 'post', '/backup/restore/both', { configBackupName: 'c1', mongoBackupName: 'm1' }],
    ['updateSettings', () => backupApi.updateSettings({ configBackupsToKeep: 3, mongoBackupsToKeep: 4 }), 'put', '/backup/settings', { configBackupsToKeep: 3, mongoBackupsToKeep: 4 }],
    ['cleanup', () => backupApi.cleanup({ configBackupsToKeep: 1, mongoBackupsToKeep: 2 }), 'post', '/backup/cleanup', { configBackupsToKeep: 1, mongoBackupsToKeep: 2 }],
    ['getConfigDiff', () => backupApi.getConfigDiff('c1'), 'post', '/backup/diff', { backupName: 'c1' }],
    ['restoreSelectedConfigs', () => backupApi.restoreSelectedConfigs('c1', ['amf', 'smf']), 'post', '/backup/restore/selective', { backupName: 'c1', services: ['amf', 'smf'] }],
    ['startFullRestore', () => backupApi.startFullRestore('u1', ['subscribers', 'dns'], true, ['ims']), 'post', '/backup/full/restore',
      { uploadId: 'u1', categories: ['subscribers', 'dns'], freshHostBootstrap: true, presentModules: ['ims'] }],
  ] as const)('%s', async (_n, call, verb, url, body) => {
    const r = await (call as () => Promise<unknown>)();
    expect(r).toBe(payload);
    expect(h[verb]).toHaveBeenCalledWith(url, body);
  });

  it('startFullRestore passes freshHostBootstrap=false through, not coerced away', async () => {
    await backupApi.startFullRestore('u', [], false, []);
    expect(h.post.mock.calls[0][1]).toMatchObject({ freshHostBootstrap: false });
  });
});

describe('backup names are not URL-encoded', () => {
  it('sends names in the JSON body, so no path encoding is involved', async () => {
    await backupApi.restoreConfigBackup('a b/c');
    expect(h.post).toHaveBeenCalledWith('/backup/restore/config', { backupName: 'a b/c' });
  });
});
