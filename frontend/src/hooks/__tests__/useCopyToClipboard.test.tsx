import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useCopyToClipboard } from '../useCopyToClipboard';

// The UI is served over plain HTTP on a LAN IP, so isSecureContext is false
// for real users and the execCommand fallback is the path that actually runs.
// These tests pin both paths and the hand-off between them.

function setSecure(value: boolean) {
  Object.defineProperty(window, 'isSecureContext', { value, configurable: true });
}
function setClipboard(writeText: ((t: string) => Promise<void>) | undefined) {
  Object.defineProperty(navigator, 'clipboard', {
    value: writeText ? { writeText } : undefined,
    configurable: true,
  });
}
function setExec(fn: () => boolean) {
  Object.defineProperty(document, 'execCommand', { value: fn, configurable: true, writable: true });
}

beforeEach(() => {
  setSecure(false);
  setClipboard(undefined);
  setExec(() => true);
});
afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('useCopyToClipboard', () => {
  it('uses the Clipboard API in a secure context and does not touch execCommand', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const exec = vi.fn(() => true);
    setSecure(true);
    setClipboard(writeText);
    setExec(exec);
    const { result } = renderHook(() => useCopyToClipboard());
    expect(await result.current('hello')).toBe(true);
    expect(writeText).toHaveBeenCalledWith('hello');
    expect(exec).not.toHaveBeenCalled();
  });

  it('falls back to execCommand when the Clipboard API rejects', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    const exec = vi.fn(() => true);
    setSecure(true);
    setClipboard(writeText);
    setExec(exec);
    const { result } = renderHook(() => useCopyToClipboard());
    expect(await result.current('x')).toBe(true);
    expect(writeText).toHaveBeenCalled();
    expect(exec).toHaveBeenCalledWith('copy');
  });

  it('uses execCommand over plain HTTP where navigator.clipboard is undefined', async () => {
    const exec = vi.fn(() => true);
    setExec(exec);
    const { result } = renderHook(() => useCopyToClipboard());
    expect(await result.current('lan')).toBe(true);
    expect(exec).toHaveBeenCalledWith('copy');
  });

  it('skips the Clipboard API when secure but writeText is missing', async () => {
    const exec = vi.fn(() => true);
    setSecure(true);
    setClipboard(undefined);
    setExec(exec);
    const { result } = renderHook(() => useCopyToClipboard());
    expect(await result.current('x')).toBe(true);
    expect(exec).toHaveBeenCalled();
  });

  it('puts the text in a temporary textarea and removes it afterwards', async () => {
    let seen = '';
    setExec(() => {
      const ta = document.querySelector('textarea');
      seen = ta ? ta.value : 'NO TEXTAREA';
      return true;
    });
    const { result } = renderHook(() => useCopyToClipboard());
    await result.current('secret-value');
    expect(seen).toBe('secret-value');
    // A leaked textarea would accumulate one per click.
    expect(document.querySelectorAll('textarea').length).toBe(0);
  });

  it('reports false when execCommand returns false so the UI does not claim success', async () => {
    setExec(() => false);
    const { result } = renderHook(() => useCopyToClipboard());
    expect(await result.current('x')).toBe(false);
    expect(document.querySelectorAll('textarea').length).toBe(0);
  });

  it('resolves false rather than throwing when execCommand throws', async () => {
    setExec(() => {
      throw new Error('unsupported');
    });
    const { result } = renderHook(() => useCopyToClipboard());
    expect(await result.current('x')).toBe(false);
  });

  it('returns a stable function across rerenders', () => {
    const { result, rerender } = renderHook(() => useCopyToClipboard());
    const first = result.current;
    rerender();
    expect(result.current).toBe(first);
  });
});
