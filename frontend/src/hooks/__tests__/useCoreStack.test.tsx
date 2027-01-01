import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import type { EasycoreStatus, EasycoreMigrationStatus } from '../../api/easycore';

const status = vi.fn<() => Promise<EasycoreStatus>>();
vi.mock('../../api/easycore', () => ({ easycoreApi: { status: () => status() } }));

import { useCoreStack, migrationInFlight, resetCoreStackCache, MIGRATION_POLL_MS } from '../useCoreStack';

const mk = (stack: 'legacy' | 'easycore', migration: Partial<EasycoreMigrationStatus> | null): EasycoreStatus => ({
  stack, pins: {}, stages: {},
  migration: migration === null ? null : { enabled: true, running: false, unitActive: false, job: null, log: [], ...migration },
});
const job = (phase: NonNullable<EasycoreMigrationStatus['job']>['phase']): EasycoreMigrationStatus['job'] =>
  ({ phase, startedAt: '', updatedAt: '' });

const flush = async (): Promise<void> => { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); };

beforeEach(() => { vi.useFakeTimers(); resetCoreStackCache(); status.mockReset(); });
afterEach(() => { vi.useRealTimers(); });

describe('migrationInFlight', () => {
  it('is true only while the migration is doing something', () => {
    expect(migrationInFlight(null)).toBe(false);
    expect(migrationInFlight(mk('legacy', null))).toBe(false);
    expect(migrationInFlight(mk('legacy', { job: job('staging') }))).toBe(true);
    expect(migrationInFlight(mk('easycore', { job: job('deploying') }))).toBe(true);
    expect(migrationInFlight(mk('legacy', { unitActive: true }))).toBe(true);
    expect(migrationInFlight(mk('legacy', { job: job('failed') }))).toBe(false);
    expect(migrationInFlight(mk('easycore', { job: job('done') }))).toBe(false);
  });
});

describe('useCoreStack', () => {
  it('fetches once when no migration is in flight', async () => {
    status.mockResolvedValue(mk('easycore', { job: job('done') }));
    const { result } = renderHook(() => useCoreStack());
    await flush();
    expect(result.current?.stack).toBe('easycore');
    await act(async () => { vi.advanceTimersByTime(MIGRATION_POLL_MS * 4); });
    expect(status).toHaveBeenCalledTimes(1);
  });

  it('follows a migration until it ends, then stops polling', async () => {
    status
      .mockResolvedValueOnce(mk('legacy', { job: job('staging'), unitActive: true }))
      .mockResolvedValueOnce(mk('easycore', { job: job('deploying') }))
      .mockResolvedValue(mk('easycore', { job: job('done') }));
    const { result } = renderHook(() => useCoreStack());
    await flush();
    expect(result.current?.migration?.job?.phase).toBe('staging');
    await act(async () => { vi.advanceTimersByTime(MIGRATION_POLL_MS); });
    await flush();
    expect(result.current?.migration?.job?.phase).toBe('deploying');
    await act(async () => { vi.advanceTimersByTime(MIGRATION_POLL_MS); });
    await flush();
    expect(result.current?.stack).toBe('easycore');
    expect(result.current?.migration?.job?.phase).toBe('done');
    await act(async () => { vi.advanceTimersByTime(MIGRATION_POLL_MS * 4); });
    expect(status).toHaveBeenCalledTimes(3);
  });

  it('shares one fetch between hooks mounted together', async () => {
    status.mockResolvedValue(mk('legacy', null));
    renderHook(() => useCoreStack());
    renderHook(() => useCoreStack());
    await flush();
    expect(status).toHaveBeenCalledTimes(1);
  });
});
