import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * The shared axios instance. It registers exactly one interceptor, on
 * responses (there is no request interceptor: auth is a session cookie sent
 * via withCredentials). The interceptor is captured at import time and driven
 * directly with fabricated errors.
 */

const h = vi.hoisted(() => ({
  createArgs: [] as Array<Record<string, unknown>>,
  onFulfilled: undefined as undefined | ((r: unknown) => unknown),
  onRejected: undefined as undefined | ((e: unknown) => Promise<never>),
  requestUse: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('axios', () => {
  const instance = {
    interceptors: {
      request: { use: h.requestUse },
      response: {
        use: (ok: (r: unknown) => unknown, err: (e: unknown) => Promise<never>) => {
          h.onFulfilled = ok;
          h.onRejected = err;
        },
      },
    },
  };
  return {
    default: {
      create: (cfg: unknown) => {
        h.createArgs.push(cfg as Record<string, unknown>);
        return instance;
      },
    },
  };
});

vi.mock('react-hot-toast', () => ({ default: { error: h.toastError } }));

const reload = vi.fn();

beforeEach(async () => {
  reload.mockClear();
  h.toastError.mockClear();
  vi.stubGlobal('location', { reload });
  await import('../index');
});

afterEach(() => { vi.unstubAllGlobals(); });

const err = (status: number | undefined, url?: string) => ({
  response: status === undefined ? undefined : { status },
  config: url === undefined ? undefined : { url },
});

describe('axios instance configuration', () => {
  it('sends the session cookie and targets /api', () => {
    // Without withCredentials every call is anonymous and 401s.
    // index.ts re-imports sibling API modules that create their own
    // instances, so pick this module's by its baseURL.
    const cfg = h.createArgs.find(c => String(c.baseURL).endsWith('/api'))!;
    expect(cfg).toBeDefined();
    expect(cfg.withCredentials).toBe(true);
    expect(cfg.timeout).toBe(60000);
  });

  it('registers no request interceptor', () => {
    expect(h.requestUse).not.toHaveBeenCalled();
  });
});

describe('response interceptor: success', () => {
  it('passes a response through untouched', () => {
    const r = { status: 200, data: { ok: true } };
    expect(h.onFulfilled!(r)).toBe(r);
  });
});

describe('response interceptor: 401', () => {
  it('reloads the page on an expired session and rejects with the original error', async () => {
    // The reload lands the operator on the login screen.
    const e = err(401, '/subscribers');
    await expect(h.onRejected!(e)).rejects.toBe(e);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('does not reload for /auth/me', async () => {
    // The app probes /auth/me at startup while logged out; reloading on that
    // would loop forever.
    await expect(h.onRejected!(err(401, '/auth/me'))).rejects.toBeDefined();
    expect(reload).not.toHaveBeenCalled();
  });

  it('does not reload for /auth/login', async () => {
    // A wrong password is a 401 the login form must display, not a reload.
    await expect(h.onRejected!(err(401, '/auth/login'))).rejects.toBeDefined();
    expect(reload).not.toHaveBeenCalled();
  });

  it('reloads when the config or url is missing', async () => {
    // Optional chaining yields undefined, so neither exclusion matches.
    await expect(h.onRejected!(err(401))).rejects.toBeDefined();
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe('response interceptor: 403', () => {
  it('shows a view-only toast and does not reload', async () => {
    const e = err(403, '/config/apply');
    await expect(h.onRejected!(e)).rejects.toBe(e);
    // Toast is a lazy dynamic import, so it lands a tick later.
    await vi.waitFor(() => expect(h.toastError).toHaveBeenCalledTimes(1));
    const [msg, opts] = h.toastError.mock.calls[0];
    expect(msg).toContain('view-only');
    // A fixed id stops a burst of denied calls stacking toasts.
    expect(opts).toMatchObject({ id: 'forbidden', duration: 5000 });
    expect(reload).not.toHaveBeenCalled();
  });
});

describe('response interceptor: other failures', () => {
  it.each([400, 404, 500, 502])('rejects %d untouched with no side effects', async (status) => {
    const e = err(status, '/x');
    await expect(h.onRejected!(e)).rejects.toBe(e);
    await Promise.resolve();
    expect(reload).not.toHaveBeenCalled();
    expect(h.toastError).not.toHaveBeenCalled();
  });

  it('rejects a network error (no response) untouched', async () => {
    // Timeouts and dropped connections have no response; must not throw a
    // TypeError reading .status.
    const e = err(undefined, '/x');
    await expect(h.onRejected!(e)).rejects.toBe(e);
    expect(reload).not.toHaveBeenCalled();
    expect(h.toastError).not.toHaveBeenCalled();
  });
});
