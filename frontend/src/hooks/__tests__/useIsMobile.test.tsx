import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useIsMobile, MOBILE_MAX_WIDTH_PX } from '../useIsMobile';

/** jsdom has no matchMedia; this fake lets a test flip the match on demand. */
interface FakeMql {
  matches: boolean;
  addEventListener: ReturnType<typeof vi.fn>;
  removeEventListener: ReturnType<typeof vi.fn>;
}

function installMatchMedia(initial: boolean): { mql: FakeMql; query: () => string; fire: (m: boolean) => void } {
  let listener: ((e: { matches: boolean }) => void) | null = null;
  let seenQuery = '';
  const mql: FakeMql = {
    matches: initial,
    addEventListener: vi.fn((_: string, cb: (e: { matches: boolean }) => void) => {
      listener = cb;
    }),
    removeEventListener: vi.fn(() => {
      listener = null;
    }),
  };
  vi.stubGlobal('matchMedia', (q: string) => {
    seenQuery = q;
    return mql;
  });
  return {
    mql,
    query: () => seenQuery,
    fire: (m) => {
      mql.matches = m;
      listener?.({ matches: m });
    },
  };
}

beforeEach(() => {
  vi.unstubAllGlobals();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('useIsMobile', () => {
  it('is true on the narrow side of the breakpoint', () => {
    installMatchMedia(true);
    const { result } = renderHook(() => useIsMobile());
    expect(result.current).toBe(true);
  });

  it('is false on the wide side of the breakpoint', () => {
    installMatchMedia(false);
    const { result } = renderHook(() => useIsMobile());
    expect(result.current).toBe(false);
  });

  it('queries max-width at the exported constant, which must sit under Tailwind md', () => {
    const m = installMatchMedia(false);
    renderHook(() => useIsMobile());
    expect(m.query()).toBe(`(max-width: ${MOBILE_MAX_WIDTH_PX}px)`);
    expect(MOBILE_MAX_WIDTH_PX).toBe(767);
  });

  it('follows a change event in both directions (phone rotation crosses the boundary)', () => {
    const m = installMatchMedia(true);
    const { result } = renderHook(() => useIsMobile());
    act(() => m.fire(false));
    expect(result.current).toBe(false);
    act(() => m.fire(true));
    expect(result.current).toBe(true);
  });

  it('removes its listener on unmount so rotations do not hit a dead component', () => {
    const m = installMatchMedia(false);
    const { unmount } = renderHook(() => useIsMobile());
    expect(m.mql.addEventListener).toHaveBeenCalledWith('change', expect.any(Function));
    unmount();
    expect(m.mql.removeEventListener).toHaveBeenCalledTimes(1);
    expect(m.mql.removeEventListener.mock.calls[0][1]).toBe(m.mql.addEventListener.mock.calls[0][1]);
  });

  it('falls back to addListener/removeListener where addEventListener is missing (old Safari)', () => {
    const addListener = vi.fn();
    const removeListener = vi.fn();
    vi.stubGlobal('matchMedia', () => ({ matches: true, addListener, removeListener }));
    const { result, unmount } = renderHook(() => useIsMobile());
    expect(result.current).toBe(true);
    expect(addListener).toHaveBeenCalledTimes(1);
    unmount();
    expect(removeListener).toHaveBeenCalledWith(addListener.mock.calls[0][0]);
  });

  it('defaults to desktop when matchMedia does not exist rather than throwing', () => {
    vi.stubGlobal('matchMedia', undefined);
    const { result } = renderHook(() => useIsMobile());
    expect(result.current).toBe(false);
  });
});
