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

import { plmnMigrationApi } from '../plmn-migration';

beforeEach(() => {
  for (const m of [h.get, h.post, h.put]) m.mockReset();
});

describe('plmnMigrationApi', () => {
  it('is rooted at /api/plmn-migration with credentials', () => {
    expect(h.createArgs).toEqual({ baseURL: '/api/plmn-migration', withCredentials: true });
  });

  it('getStatus narrows to just { migrated }', async () => {
    h.get.mockResolvedValue({ data: { migrated: false, extra: 1 } });
    expect(await plmnMigrationApi.getStatus()).toEqual({ migrated: false });
    expect(h.get).toHaveBeenCalledWith('/status');
  });

  it('getPlan sends mcc/mnc as params (strings, so leading zeros survive) and returns data.plan', async () => {
    h.get.mockResolvedValue({ data: { plan: { newMnc: '01' } } });
    expect(await plmnMigrationApi.getPlan('001', '01')).toEqual({ newMnc: '01' });
    expect(h.get).toHaveBeenCalledWith('/plan', { params: { mcc: '001', mnc: '01' } });
  });

  it('listBackups returns data.backups', async () => {
    h.get.mockResolvedValue({ data: { backups: [{ id: 'b', createdAt: 't' }] } });
    expect(await plmnMigrationApi.listBackups()).toEqual([{ id: 'b', createdAt: 't' }]);
    expect(h.get).toHaveBeenCalledWith('/backups');
  });

  it('createBackup posts mcc/mnc and returns the whole data (incl. plan)', async () => {
    h.post.mockResolvedValue({ data: { backupId: 'x', plan: { oldMcc: '999' } } });
    expect(await plmnMigrationApi.createBackup('001', '01')).toEqual({ backupId: 'x', plan: { oldMcc: '999' } });
    expect(h.post).toHaveBeenCalledWith('/backup', { mcc: '001', mnc: '01' });
  });

  it.each(['a', 'b', 'c', 'd', 'e'] as const)('applyPhase(%s) posts mcc/mnc and returns data.result', async (p) => {
    h.post.mockResolvedValue({ data: { result: { success: true } } });
    expect(await plmnMigrationApi.applyPhase(p, '001', '01')).toEqual({ success: true });
    expect(h.post).toHaveBeenCalledWith(`/apply/${p}`, { mcc: '001', mnc: '01' });
  });

  it('rollback posts to /rollback/<id> with no body and returns data.result', async () => {
    h.post.mockResolvedValue({ data: { result: { phase: 'plan' } } });
    expect(await plmnMigrationApi.rollback('bk')).toEqual({ phase: 'plan' });
    expect(h.post).toHaveBeenCalledWith('/rollback/bk');
  });
});
