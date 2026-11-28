import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useWebSocket } from '../useWebSocket';
import { useServiceStore } from '../../stores';

/**
 * Minimal stand-in for the browser WebSocket. jsdom's own implementation would
 * try a real network connection; here the test drives the handlers directly.
 */
class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  url: string;
  closed = false;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }
  close(): void {
    this.closed = true;
  }
}

const last = (): FakeWebSocket => FakeWebSocket.instances[FakeWebSocket.instances.length - 1];

beforeEach(() => {
  FakeWebSocket.instances = [];
  vi.stubGlobal('WebSocket', FakeWebSocket);
  useServiceStore.setState({ statuses: [] });
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('useWebSocket', () => {
  it('opens exactly one socket to the /ws path on mount', () => {
    renderHook(() => useWebSocket());
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(last().url).toMatch(/^wss?:\/\/.+/);
  });

  it('writes service_status payloads into the service store', () => {
    renderHook(() => useWebSocket());
    const payload = [{ name: 'amf', active: true }];
    act(() => {
      last().onmessage?.({ data: JSON.stringify({ type: 'service_status', payload }) });
    });
    expect(useServiceStore.getState().statuses).toEqual(payload);
  });

  it('ignores other message types so unrelated pushes cannot clobber statuses', () => {
    useServiceStore.setState({ statuses: [{ name: 'keep' }] as never });
    renderHook(() => useWebSocket());
    act(() => {
      last().onmessage?.({ data: JSON.stringify({ type: 'something_else', payload: [] }) });
    });
    expect(useServiceStore.getState().statuses).toEqual([{ name: 'keep' }]);
  });

  it('survives a malformed frame instead of throwing out of the handler', () => {
    renderHook(() => useWebSocket());
    expect(() => act(() => last().onmessage?.({ data: '{not json' }))).not.toThrow();
    expect(useServiceStore.getState().statuses).toEqual([]);
  });

  it('closes the socket on error so onclose can drive the reconnect', () => {
    renderHook(() => useWebSocket());
    const ws = last();
    act(() => ws.onerror?.());
    expect(ws.closed).toBe(true);
  });

  it('reconnects 3s after a close', () => {
    renderHook(() => useWebSocket());
    act(() => last().onclose?.());
    expect(FakeWebSocket.instances).toHaveLength(1);
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it('closes the socket on unmount (a leaked socket per mount is a real bug)', () => {
    const { unmount } = renderHook(() => useWebSocket());
    const ws = last();
    unmount();
    expect(ws.closed).toBe(true);
  });

  it('cancels a pending reconnect on unmount so no zombie socket appears', () => {
    const { unmount } = renderHook(() => useWebSocket());
    act(() => last().onclose?.());
    unmount();
    act(() => {
      vi.advanceTimersByTime(10000);
    });
    expect(FakeWebSocket.instances).toHaveLength(1);
  });
});
