import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useLogStream } from '../useLogStream';

/**
 * The live log feed. The hook owns one WebSocket per (maxLines, paused) pair,
 * a capped in-memory buffer, and a debounced subscribe/get_recent_logs
 * handshake. There is NO reconnect/backoff logic in it: a dropped socket just
 * flips `connected` to false until a dependency change opens a new one. The
 * tests below pin what is there, not what one might expect.
 */

class FakeWebSocket {
  static OPEN = 1;
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  url: string;
  sent: string[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }
  send(d: string) {
    this.sent.push(d);
  }
  close() {
    this.closed = true;
    this.readyState = 3;
  }
  // Test drivers
  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }
  push(payload: unknown) {
    this.onmessage?.({ data: typeof payload === 'string' ? payload : JSON.stringify(payload) });
  }
}

const SERVICES = ['amf', 'smf'];

type Opts = Parameters<typeof useLogStream>[0];
const base = (over: Partial<Opts> = {}): Opts => ({
  source: 'open5gs',
  services: SERVICES,
  maxLines: 3,
  autoScroll: false,
  paused: false,
  ...over,
});

const entry = (n: number) => ({ timestamp: `t${n}`, service: 'amf', message: `m${n}` });
const last = () => FakeWebSocket.instances[FakeWebSocket.instances.length - 1];

beforeEach(() => {
  FakeWebSocket.instances = [];
  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('connection lifecycle', () => {
  it('connects to /ws on the current host and tracks open/close/error', () => {
    const { result } = renderHook(() => useLogStream(base()));
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(last().url).toBe(`ws://${window.location.host}/ws`);
    expect(result.current.connected).toBe(false);

    act(() => last().open());
    expect(result.current.connected).toBe(true);

    act(() => last().onclose?.());
    expect(result.current.connected).toBe(false);

    act(() => last().open());
    act(() => last().onerror?.(new Error('boom')));
    expect(result.current.connected).toBe(false);
  });

  it('closes the socket on unmount so no stream leaks per mount', () => {
    const { unmount } = renderHook(() => useLogStream(base()));
    const ws = last();
    expect(ws.closed).toBe(false);
    unmount();
    expect(ws.closed).toBe(true);
  });

  it('does not reconnect by itself after the server drops the socket', () => {
    vi.useFakeTimers();
    renderHook(() => useLogStream(base()));
    act(() => last().open());
    act(() => last().onclose?.());
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    // Documents the absence of backoff: a dropped feed stays dropped.
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it('replaces the socket (closing the old one) when maxLines changes', () => {
    const { rerender } = renderHook((p: Opts) => useLogStream(p), { initialProps: base() });
    const first = last();
    rerender(base({ maxLines: 10 }));
    expect(first.closed).toBe(true);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });
});

describe('buffering and the line cap', () => {
  it('drops the OLDEST lines when log_entry pushes past maxLines', () => {
    const { result } = renderHook(() => useLogStream(base({ maxLines: 3 })));
    act(() => last().open());
    for (let i = 1; i <= 5; i++) act(() => last().push({ type: 'log_entry', log: entry(i) }));
    // An unbounded buffer would be a memory leak on a busy log; newest must survive.
    expect(result.current.logs.map((l) => l.message)).toEqual(['m3', 'm4', 'm5']);
  });

  it('keeps only the newest maxLines of a recent_logs snapshot', () => {
    const { result } = renderHook(() => useLogStream(base({ maxLines: 3 })));
    act(() => last().open());
    act(() => last().push({ type: 'recent_logs', logs: [1, 2, 3, 4, 5].map(entry) }));
    expect(result.current.logs.map((l) => l.message)).toEqual(['m3', 'm4', 'm5']);
  });

  it('recent_logs replaces the buffer rather than appending to it', () => {
    const { result } = renderHook(() => useLogStream(base({ maxLines: 10 })));
    act(() => last().open());
    act(() => last().push({ type: 'log_entry', log: entry(1) }));
    act(() => last().push({ type: 'recent_logs', logs: [entry(8)] }));
    expect(result.current.logs.map((l) => l.message)).toEqual(['m8']);
  });

  it('clearLogs empties the buffer', () => {
    const { result } = renderHook(() => useLogStream(base()));
    act(() => last().push({ type: 'log_entry', log: entry(1) }));
    expect(result.current.logs).toHaveLength(1);
    act(() => result.current.clearLogs());
    expect(result.current.logs).toEqual([]);
  });
});

describe('malformed payloads', () => {
  it('tolerates invalid JSON without throwing or changing the buffer', () => {
    const { result } = renderHook(() => useLogStream(base()));
    act(() => last().push({ type: 'log_entry', log: entry(1) }));
    expect(() => act(() => last().push('{not json'))).not.toThrow();
    expect(console.error).toHaveBeenCalled();
    expect(result.current.logs).toHaveLength(1);
  });

  it('tolerates recent_logs with no logs array (TypeError is caught)', () => {
    const { result } = renderHook(() => useLogStream(base()));
    expect(() => act(() => last().push({ type: 'recent_logs' }))).not.toThrow();
    expect(result.current.logs).toEqual([]);
  });

  it('ignores unknown message types', () => {
    const { result } = renderHook(() => useLogStream(base()));
    act(() => last().push({ type: 'pong' }));
    expect(result.current.logs).toEqual([]);
  });
});

describe('pause', () => {
  it('discards messages while paused but keeps what was already buffered', () => {
    const { result, rerender } = renderHook((p: Opts) => useLogStream(p), { initialProps: base() });
    act(() => last().push({ type: 'log_entry', log: entry(1) }));
    rerender(base({ paused: true }));
    // paused is a dependency, so the socket is swapped; the new one must drop lines.
    act(() => last().push({ type: 'log_entry', log: entry(2) }));
    expect(result.current.logs.map((l) => l.message)).toEqual(['m1']);
  });
});

describe('subscription handshake', () => {
  it('subscribes once the socket opens, even when every dep is stable', () => {
    // This is the regression that mattered. The effect's readyState guard runs
    // at mount, when the socket is still CONNECTING, so before `connected` was
    // a dependency the subscription was never sent for a caller whose filter
    // deps never change -- and the server only starts a tail on
    // `subscribe_logs`, so the view stayed empty forever. MajorEventsView
    // (all NFs preselected) and MobileLogsPage (a memoised service list) are
    // exactly that caller; LogsPage escaped it only because it starts with no
    // service selected, so the operator's first pick changed a dep.
    vi.useFakeTimers();
    renderHook(() => useLogStream(base()));
    // Nothing yet: still CONNECTING, and the debounce has not elapsed.
    expect(last().sent).toEqual([]);
    act(() => last().open());
    act(() => {
      vi.advanceTimersByTime(300);
    });
    const kinds = last().sent.map((m: string) => JSON.parse(m).type);
    expect(kinds).toContain('subscribe_logs');
  });

  it('subscribes and requests recent logs after the 300ms debounce once open', () => {
    vi.useFakeTimers();
    const { rerender } = renderHook((p: Opts) => useLogStream(p), {
      initialProps: base({ services: ['amf'] }),
    });
    act(() => last().open());
    rerender(base({ services: SERVICES, filter: 'sas' }));
    // maxLines unchanged so same socket; it is open so the effect arms a timer.
    expect(last().sent).toEqual([]);
    act(() => {
      vi.advanceTimersByTime(299);
    });
    expect(last().sent).toEqual([]);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    const [sub, recent] = last().sent.map((s) => JSON.parse(s));
    expect(sub).toEqual({ type: 'subscribe_logs', source: 'open5gs', services: SERVICES, filter: 'sas' });
    expect(recent).toEqual({ type: 'get_recent_logs', source: 'open5gs', services: SERVICES, limit: 100, filter: 'sas' });
  });

  it('collapses rapid changes into one subscription (debounce)', () => {
    vi.useFakeTimers();
    const { rerender } = renderHook((p: Opts) => useLogStream(p), { initialProps: base() });
    act(() => last().open());
    rerender(base({ services: ['a'] }));
    act(() => {
      vi.advanceTimersByTime(200);
    });
    rerender(base({ services: ['b'] }));
    act(() => {
      vi.advanceTimersByTime(300);
    });
    const subs = last().sent.map((s) => JSON.parse(s)).filter((m) => m.type === 'subscribe_logs');
    expect(subs).toHaveLength(1);
    expect(subs[0].services).toEqual(['b']);
  });

  it('sends unsubscribe_logs when services becomes empty', () => {
    vi.useFakeTimers();
    const { rerender } = renderHook((p: Opts) => useLogStream(p), { initialProps: base() });
    act(() => last().open());
    rerender(base({ services: [] }));
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(last().sent.map((s) => JSON.parse(s))).toEqual([{ type: 'unsubscribe_logs' }]);
  });

  it('major events mode sends its filters and uses maxLines as the history limit', () => {
    vi.useFakeTimers();
    const { rerender } = renderHook((p: Opts) => useLogStream(p), { initialProps: base() });
    act(() => last().open());
    rerender(
      base({
        maxLines: 3,
        majorEventsOnly: true,
        imsis: ['001010000000001'],
        radioIps: [],
        eventTypes: ['ue_attach'],
      }),
    );
    act(() => {
      vi.advanceTimersByTime(300);
    });
    const [sub, recent] = last().sent.map((s) => JSON.parse(s));
    // Empty arrays must be omitted: empty means "no restriction", not "match nothing".
    expect(sub.majorEventsOnly).toBe(true);
    expect(sub.imsis).toEqual(['001010000000001']);
    expect(sub.eventTypes).toEqual(['ue_attach']);
    expect(sub).not.toHaveProperty('radioIps');
    expect(recent.limit).toBe(3);
  });

  it('cancels a pending subscription on unmount', () => {
    vi.useFakeTimers();
    const { rerender, unmount } = renderHook((p: Opts) => useLogStream(p), { initialProps: base() });
    act(() => last().open());
    rerender(base({ services: ['x'] }));
    unmount();
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(last().sent).toEqual([]);
  });
});

describe('auto-scroll', () => {
  it('scrolls the attached container to the bottom when logs arrive', () => {
    const { result } = renderHook(() => useLogStream(base({ autoScroll: true })));
    const el = { scrollTop: 0, scrollHeight: 500 };
    (result.current.logContainerRef as { current: unknown }).current = el;
    act(() => last().push({ type: 'log_entry', log: entry(1) }));
    expect(el.scrollTop).toBe(500);
  });

  it('leaves scroll position alone when autoScroll is off', () => {
    const { result } = renderHook(() => useLogStream(base({ autoScroll: false })));
    const el = { scrollTop: 7, scrollHeight: 500 };
    (result.current.logContainerRef as { current: unknown }).current = el;
    act(() => last().push({ type: 'log_entry', log: entry(1) }));
    expect(el.scrollTop).toBe(7);
  });
});
