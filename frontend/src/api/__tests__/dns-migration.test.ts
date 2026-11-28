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

import { dnsMigrationApi } from '../dns-migration';

beforeEach(() => {
  for (const m of [h.get, h.post, h.put]) m.mockReset();
});

describe('dnsMigrationApi', () => {
  it('is rooted at /api/dns-migration with credentials', () => {
    expect(h.createArgs).toEqual({ baseURL: '/api/dns-migration', withCredentials: true });
  });

  it('getStatus narrows to just { migrated }', async () => {
    h.get.mockResolvedValue({ data: { migrated: true, extra: 'dropped' } });
    expect(await dnsMigrationApi.getStatus()).toEqual({ migrated: true });
    expect(h.get).toHaveBeenCalledWith('/status');
  });

  it('getPlan returns data.plan', async () => {
    h.get.mockResolvedValue({ data: { plan: { mcc: '001' } } });
    expect(await dnsMigrationApi.getPlan()).toEqual({ mcc: '001' });
    expect(h.get).toHaveBeenCalledWith('/plan');
  });

  it('listBackups returns data.backups', async () => {
    h.get.mockResolvedValue({ data: { backups: [{ id: 'b1', createdAt: 't' }] } });
    expect(await dnsMigrationApi.listBackups()).toEqual([{ id: 'b1', createdAt: 't' }]);
    expect(h.get).toHaveBeenCalledWith('/backups');
  });

  it('createBackup posts with no body and returns the whole data', async () => {
    h.post.mockResolvedValue({ data: { backupId: 'x' } });
    expect(await dnsMigrationApi.createBackup()).toEqual({ backupId: 'x' });
    expect(h.post).toHaveBeenCalledWith('/backup');
  });

  it.each(['a', 'b', 'c'] as const)('applyPhase(%s) posts to /apply/%s and returns data.result', async (p) => {
    h.post.mockResolvedValue({ data: { result: { phase: p.toUpperCase() } } });
    expect(await dnsMigrationApi.applyPhase(p)).toEqual({ phase: p.toUpperCase() });
    expect(h.post).toHaveBeenCalledWith(`/apply/${p}`);
  });

  it('rollback posts to /rollback/<id> and returns data.result', async () => {
    h.post.mockResolvedValue({ data: { result: { success: true } } });
    expect(await dnsMigrationApi.rollback('bk-1')).toEqual({ success: true });
    expect(h.post).toHaveBeenCalledWith('/rollback/bk-1');
  });
});
