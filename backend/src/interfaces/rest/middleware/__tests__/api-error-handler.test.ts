import express from 'express';
import type { AddressInfo } from 'net';
import pino from 'pino';
import { apiErrorHandler, errorResponse } from '../api-error-handler';

// Measured on VM140 (upgrade retest, 2027-01-01): PUT /api/chrony/config with
// a body that is not valid JSON came back 500 "Internal server error" and an
// ERROR log line, although body-parser had raised a 400 for it. The handler
// ignored the status the error carried.

async function request(app: express.Express, body: string, contentType = 'application/json'): Promise<{ status: number; json: unknown }> {
  const server = app.listen(0);
  try {
    const { port } = server.address() as AddressInfo;
    const r = await fetch(`http://127.0.0.1:${port}/x`, { method: 'PUT', headers: { 'Content-Type': contentType }, body });
    return { status: r.status, json: await r.json() };
  } finally {
    server.close();
  }
}

function app(): express.Express {
  const a = express();
  a.use(express.json({ limit: '64b' }));
  a.put('/x', (req, res, next) => {
    if ((req.body as { boom?: boolean }).boom) { next(new Error('secret detail')); return; }
    res.json({ ok: true });
  });
  a.use(apiErrorHandler(pino({ level: 'silent' })));
  return a;
}

describe('apiErrorHandler', () => {
  it('answers a malformed JSON body with 400, not 500', async () => {
    const r = await request(app(), '"server x iburst"');
    expect(r.status).toBe(400);
    const body = r.json as { success: boolean; error: string };
    expect(body.success).toBe(false);
    expect(body.error).toContain('JSON');
  });

  it('answers an oversized body with 413', async () => {
    const r = await request(app(), JSON.stringify({ pad: 'x'.repeat(200) }));
    expect(r.status).toBe(413);
  });

  it('keeps a real server error a 500 and does not leak its message', async () => {
    const r = await request(app(), '{"boom":true}');
    expect(r.status).toBe(500);
    expect(r.json).toEqual({ success: false, error: 'Internal server error' });
  });

  it('does not trust a 4xx the raiser did not mark as exposable', () => {
    expect(errorResponse(Object.assign(new Error('x'), { status: 404 })).status).toBe(500);
    expect(errorResponse(Object.assign(new Error('bad'), { statusCode: 400, expose: true }))).toEqual({ status: 400, body: { success: false, error: 'bad' } });
    expect(errorResponse(undefined).status).toBe(500);
  });
});
