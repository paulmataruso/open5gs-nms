import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * sipTraceApi is a thin layer over its own axios instance. The cases that can
 * hide real bugs are the ones that are NOT passthrough: the call-id encoding
 * (a Call-ID is `abc@host` and may contain characters that break a path), the
 * `related`/`limit` params that must be absent rather than falsy-valued, the
 * response narrowing (`data.report`, `data.session`, ...), and the `?? []`
 * defaults that keep the page from crashing on a sparse server reply.
 */

const h = vi.hoisted(() => ({
  createArgs: undefined as unknown,
  get: vi.fn(),
  post: vi.fn(),
  del: vi.fn(),
}));

vi.mock('axios', () => ({
  default: {
    create: (cfg: unknown) => {
      h.createArgs = cfg;
      return { get: h.get, post: h.post, delete: h.del };
    },
  },
}));

import { sipTraceApi } from '../sipTrace';

beforeEach(() => {
  h.get.mockReset();
  h.post.mockReset();
  h.del.mockReset();
});

// A Call-ID with every character that is unsafe in a URL path segment.
const RAW_ID = 'a b/c?d#e@host';
const ENC_ID = encodeURIComponent(RAW_ID);

describe('client construction', () => {
  it('targets /api/sip-trace and sends the session cookie', () => {
    expect(h.createArgs).toEqual({ baseURL: '/api/sip-trace', withCredentials: true });
  });
});

describe('status and enable/disable', () => {
  it('getStatus GETs /status and returns the body', async () => {
    const body = { enabled: true };
    h.get.mockResolvedValue({ data: body });
    expect(await sipTraceApi.getStatus()).toBe(body);
    expect(h.get).toHaveBeenCalledWith('/status');
  });

  it('enable POSTs /enable and returns only data.report', async () => {
    const report = { enabled: true, needsConfigure: false, instances: [] };
    h.post.mockResolvedValue({ data: { report, other: 1 } });
    expect(await sipTraceApi.enable()).toBe(report);
    expect(h.post).toHaveBeenCalledWith('/enable');
  });

  it('disable POSTs /disable and returns only data.report', async () => {
    const report = { enabled: false, needsConfigure: false, instances: [] };
    h.post.mockResolvedValue({ data: { report } });
    expect(await sipTraceApi.disable()).toBe(report);
    expect(h.post).toHaveBeenCalledWith('/disable');
  });
});

describe('listCalls', () => {
  it('passes the filter object through as params untouched, and returns the body', async () => {
    const body = { rows: [], total: 0, page: 2, pageSize: 10 };
    h.get.mockResolvedValue({ data: body });
    const p = { search: '555', kind: 'all' as const, sessionId: 's1', page: 2, pageSize: 10 };
    expect(await sipTraceApi.listCalls(p)).toBe(body);
    expect(h.get).toHaveBeenCalledWith('/calls', { params: p });
  });

  it('does not invent keys for omitted filters (so none reach the query string)', async () => {
    h.get.mockResolvedValue({ data: {} });
    await sipTraceApi.listCalls({ method: 'INVITE' });
    const params = h.get.mock.calls[0][1].params;
    expect(Object.keys(params)).toEqual(['method']);
  });
});

describe('getCallMessages', () => {
  it('encodes the Call-ID and returns data.messages', async () => {
    const messages = [{ seq: 1 }];
    h.get.mockResolvedValue({ data: { messages } });
    expect(await sipTraceApi.getCallMessages(RAW_ID)).toBe(messages);
    expect(h.get).toHaveBeenCalledWith(`/calls/${ENC_ID}/messages`);
  });
});

describe('getCallFlow', () => {
  it('omits params entirely by default, because the related link is a heuristic', async () => {
    h.get.mockResolvedValue({ data: { flow: { f: 1 }, related: ['x'], includedDialogs: ['y'] } });
    const r = await sipTraceApi.getCallFlow(RAW_ID);
    expect(h.get).toHaveBeenCalledWith(`/calls/${ENC_ID}/flow`, { params: undefined });
    expect(r).toEqual({ flow: { f: 1 }, related: ['x'], includedDialogs: ['y'] });
  });

  it('sends related=1 only when asked', async () => {
    h.get.mockResolvedValue({ data: { flow: {} } });
    await sipTraceApi.getCallFlow(RAW_ID, true);
    expect(h.get).toHaveBeenCalledWith(`/calls/${ENC_ID}/flow`, { params: { related: 1 } });
  });

  it('defaults related to [] and includedDialogs to just the requested Call-ID', async () => {
    h.get.mockResolvedValue({ data: { flow: { f: 1 } } });
    const r = await sipTraceApi.getCallFlow('only-one');
    expect(r.related).toEqual([]);
    expect(r.includedDialogs).toEqual(['only-one']);
  });
});

describe('setRetention', () => {
  it('POSTs both fields and returns data.settings', async () => {
    const settings = { retentionHours: 12, storeKeepalives: true };
    h.post.mockResolvedValue({ data: { settings } });
    expect(await sipTraceApi.setRetention(12, true)).toBe(settings);
    expect(h.post).toHaveBeenCalledWith('/settings', { retentionHours: 12, storeKeepalives: true });
  });

  it('sends storeKeepalives as undefined when omitted (JSON drops it, leaving the server value alone)', async () => {
    h.post.mockResolvedValue({ data: { settings: {} } });
    await sipTraceApi.setRetention(6);
    expect(h.post.mock.calls[0][1]).toEqual({ retentionHours: 6, storeKeepalives: undefined });
  });
});

describe('Call Debug', () => {
  it('resolveParties POSTs caller/callee and returns the parties and readiness', async () => {
    const parties = [{ input: '1' }];
    h.post.mockResolvedValue({ data: { parties, readiness: ['ok'] } });
    const r = await sipTraceApi.resolveParties('111', '222');
    expect(h.post).toHaveBeenCalledWith('/call-debug/resolve', { caller: '111', callee: '222' });
    expect(r).toEqual({ parties, readiness: ['ok'] });
  });

  it('resolveParties defaults missing parties/readiness to empty arrays', async () => {
    h.post.mockResolvedValue({ data: {} });
    expect(await sipTraceApi.resolveParties('1', '2')).toEqual({ parties: [], readiness: [] });
  });

  it('startCallDebug passes the body through and returns data.session', async () => {
    const session = { id: 's' };
    h.post.mockResolvedValue({ data: { session } });
    const body = { caller: '1', callee: '2', dialogScope: 'all' as const, autostopSeconds: 30 };
    expect(await sipTraceApi.startCallDebug(body)).toBe(session);
    expect(h.post).toHaveBeenCalledWith('/call-debug/start', body);
  });

  it('stopCallDebug POSTs /call-debug/stop and returns data.session', async () => {
    const session = { id: 's' };
    h.post.mockResolvedValue({ data: { session } });
    expect(await sipTraceApi.stopCallDebug()).toBe(session);
    expect(h.post).toHaveBeenCalledWith('/call-debug/stop');
  });

  it('listCallDebugSessions sends limit when given', async () => {
    const sessions = [{ id: 'a' }];
    const active = { id: 'b' };
    h.get.mockResolvedValue({ data: { sessions, active } });
    const r = await sipTraceApi.listCallDebugSessions(5);
    expect(h.get).toHaveBeenCalledWith('/call-debug/sessions', { params: { limit: 5 } });
    expect(r).toEqual({ sessions, active });
  });

  it('listCallDebugSessions omits params without a limit, and defaults sessions/active', async () => {
    h.get.mockResolvedValue({ data: {} });
    const r = await sipTraceApi.listCallDebugSessions();
    expect(h.get).toHaveBeenCalledWith('/call-debug/sessions', { params: undefined });
    expect(r).toEqual({ sessions: [], active: null });
  });

  it('getCallDebugSession encodes the id and returns data.session', async () => {
    const session = { id: RAW_ID };
    h.get.mockResolvedValue({ data: { session } });
    expect(await sipTraceApi.getCallDebugSession(RAW_ID)).toBe(session);
    expect(h.get).toHaveBeenCalledWith(`/call-debug/sessions/${ENC_ID}`);
  });

  it('callDebugDialogs defaults kind to calls', async () => {
    h.get.mockResolvedValue({ data: { rows: [{ callId: 'x' }], total: 1 } });
    const r = await sipTraceApi.callDebugDialogs(RAW_ID);
    expect(h.get).toHaveBeenCalledWith(`/call-debug/sessions/${ENC_ID}/dialogs`, { params: { kind: 'calls' } });
    expect(r).toEqual({ rows: [{ callId: 'x' }], total: 1 });
  });

  it('callDebugDialogs passes an explicit kind and defaults rows/total', async () => {
    h.get.mockResolvedValue({ data: {} });
    const r = await sipTraceApi.callDebugDialogs('s', 'all');
    expect(h.get).toHaveBeenCalledWith('/call-debug/sessions/s/dialogs', { params: { kind: 'all' } });
    expect(r).toEqual({ rows: [], total: 0 });
  });

  it('deleteCallDebugSession DELETEs the encoded id and resolves to undefined', async () => {
    h.del.mockResolvedValue({ data: { ok: true } });
    expect(await sipTraceApi.deleteCallDebugSession(RAW_ID)).toBeUndefined();
    expect(h.del).toHaveBeenCalledWith(`/call-debug/sessions/${ENC_ID}`);
  });
});
