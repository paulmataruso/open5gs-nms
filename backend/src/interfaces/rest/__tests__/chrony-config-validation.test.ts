import express from 'express';
import * as childProcess from 'child_process';
import * as fs from 'fs';
import type { AddressInfo } from 'net';
import pino from 'pino';
import { createChronyRouter, parseConfig, serializeConfig, validateChronyConfig } from '../chrony-controller';
import type { IAuditLogger } from '../../../domain/interfaces/audit-logger';

// The route writes the HOST's chrony.conf and restarts chrony through
// nsenter. Both are mocked, so even a regression that let a bad body through
// could not touch the machine running the tests.
jest.mock('fs', () => ({ ...jest.requireActual<typeof import('fs')>('fs'), writeFileSync: jest.fn() }));
jest.mock('child_process', () => {
  const refuse = jest.fn((...args: unknown[]) => {
    const cb = args[args.length - 1];
    if (typeof cb === 'function') (cb as (e: Error) => void)(new Error('host commands are blocked in this test'));
  });
  return { ...jest.requireActual<typeof import('child_process')>('child_process'), execFile: refuse, exec: refuse };
});

// PUT /api/chrony/config used to cast the body straight to ChronyConfig and
// hand it to serializeConfig(). A body missing `servers` threw a TypeError
// inside it and came back as a 500; a value carrying a newline was written
// into the host's chrony.conf as an extra directive. Both are the caller's
// mistake, so both are now a 400 naming the field, before anything is
// written or restarted.

const VALID = {
  servers: [{ type: 'pool', address: 'ntp.ubuntu.com', options: 'iburst maxsources 4' }],
  allowNets: ['10.0.0.0/8'],
  localStratum: 10,
  makestep: '1.0 3',
  rtcsync: true,
  driftfile: '/var/lib/chrony/chrony.drift',
  logdir: '/var/log/chrony',
};

const withField = (k: string, v: unknown): Record<string, unknown> => ({ ...VALID, [k]: v });
const without = (k: string): Record<string, unknown> => {
  const c: Record<string, unknown> = { ...VALID };
  delete c[k];
  return c;
};

describe('validateChronyConfig', () => {
  it('accepts what the Time Server page sends, and round-trips it', () => {
    const r = validateChronyConfig(VALID);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.config).toEqual(VALID);
    const back = parseConfig(serializeConfig(r.config));
    expect(back.servers).toEqual(VALID.servers);
    expect(back.localStratum).toBe(10);
  });

  it('accepts a server with no options, and trims whitespace', () => {
    const r = validateChronyConfig(withField('servers', [{ type: 'server', address: ' 192.0.2.1 ' }]));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.config.servers).toEqual([{ type: 'server', address: '192.0.2.1', options: '' }]);
  });

  it.each<[string, unknown, RegExp]>([
    ['a non-object body', 'servers', /body must be/],
    ['an array body', [], /body must be/],
  ])('rejects %s', (_label, body, msg) => {
    const r = validateChronyConfig(body);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(msg);
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ['missing servers', without('servers'), /^servers must be an array/],
    ['missing allowNets', without('allowNets'), /^allowNets must be an array/],
    ['a bad server type', withField('servers', [{ type: 'peer', address: 'x' }]), /servers\[1\]\.type/],
    ['an empty server address', withField('servers', [{ type: 'server', address: '', options: '' }]), /servers\[1\]\.address/],
    ['a newline in a server address', withField('servers', [{ type: 'server', address: 'a\nallow 0.0.0.0/0' }]), /servers\[1\]\.address/],
    ['a newline in server options', withField('servers', [{ type: 'server', address: 'a', options: 'iburst\nallow all' }]), /servers\[1\]\.options/],
    ['a blank allow entry', withField('allowNets', ['10.0.0.0/8', '']), /allowNets\[2\]/],
    ['a non-string allow entry', withField('allowNets', [42]), /allowNets\[1\]/],
    ['a string stratum', withField('localStratum', '10'), /localStratum/],
    ['a stratum of 0', withField('localStratum', 0), /localStratum/],
    ['a stratum of 16', withField('localStratum', 16), /localStratum/],
    ['a fractional stratum', withField('localStratum', 2.5), /localStratum/],
    ['a one-number makestep', withField('makestep', '1.0'), /makestep/],
    ['a makestep with a newline directive', withField('makestep', '1.0 3\nallow all'), /makestep/],
    ['a string rtcsync', withField('rtcsync', 'yes'), /rtcsync/],
    ['a relative driftfile', withField('driftfile', 'chrony.drift'), /driftfile must be an absolute path/],
    ['a missing logdir', without('logdir'), /logdir must be an absolute path/],
  ])('rejects %s', (_label, body, msg) => {
    const r = validateChronyConfig(body);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(msg);
  });
});

describe('PUT /api/chrony/config with a bad body', () => {
  const audit = { log: jest.fn(() => Promise.resolve()) } as unknown as IAuditLogger;
  let origin = '';
  let server: ReturnType<express.Express['listen']>;
  const write = fs.writeFileSync as jest.Mock;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as { user: unknown }).user = { username: 'admin', role: 'admin' };
      next();
    });
    app.use('/chrony', createChronyRouter(pino({ level: 'silent' }), audit));
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const hostExec = childProcess.execFile as unknown as jest.Mock;
  beforeEach(() => { write.mockClear(); hostExec.mockClear(); });

  const put = (body: unknown): Promise<Response> => fetch(`${origin}/chrony/config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  it.each<[string, unknown]>([
    ['an empty object', {}],
    ['servers as a string', withField('servers', 'pool.ntp.org')],
    ['a newline injection', withField('makestep', '1 3\nallow 0.0.0.0/0')],
  ])('returns 400, not 500, for %s, and writes nothing', async (_label, body) => {
    const res = await put(body);
    expect(res.status).toBe(400);
    const json = await res.json() as { success: boolean; error: string };
    expect(json.success).toBe(false);
    expect(json.error).toMatch(/must/);
    expect(write).not.toHaveBeenCalled();
    expect(hostExec).not.toHaveBeenCalled();
  });
});
