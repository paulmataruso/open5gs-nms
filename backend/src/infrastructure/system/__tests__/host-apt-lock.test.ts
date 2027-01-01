import * as fs from 'fs';
import * as path from 'path';

const calls: Array<{ cmd: string; args: string[] }> = [];
let onDisk: string | null = null;
jest.mock('../../network/dummy-interface', () => ({
  nsenter: jest.fn((cmd: string, args: string[]): Promise<{ stdout: string; stderr: string }> => {
    calls.push({ cmd, args });
    if (cmd === 'cat') {
      if (onDisk === null) return Promise.reject(Object.assign(new Error('no file'), { code: 1 }));
      return Promise.resolve({ stdout: onDisk, stderr: '' });
    }
    return Promise.resolve({ stdout: '', stderr: '' });
  }),
}));

import { ensureHostAptLockWait, APT_LOCK_CONF_CONTENT, APT_LOCK_CONF_PATH } from '../host-apt-lock';

beforeEach(() => { calls.length = 0; });

describe('ensureHostAptLockWait', () => {
  it('writes a DPkg::Lock::Timeout drop-in into apt.conf.d when absent', async () => {
    onDisk = null;
    expect(await ensureHostAptLockWait()).toBe('written');
    const w = calls.find(c => c.cmd === 'sh')!;
    const b64 = /echo '([^']+)'/.exec(w.args[1])![1];
    expect(Buffer.from(b64, 'base64').toString()).toBe(APT_LOCK_CONF_CONTENT);
    expect(w.args[1]).toContain(`mv ${APT_LOCK_CONF_PATH}.tmp ${APT_LOCK_CONF_PATH}`);
    expect(APT_LOCK_CONF_PATH.startsWith('/etc/apt/apt.conf.d/')).toBe(true);
    expect(APT_LOCK_CONF_CONTENT).toMatch(/^DPkg::Lock::Timeout "1800";$/m);
  });
  it('leaves a correct drop-in alone', async () => {
    onDisk = APT_LOCK_CONF_CONTENT;
    expect(await ensureHostAptLockWait()).toBe('present');
    expect(calls.some(c => c.cmd === 'sh')).toBe(false);
  });
});

describe('wiring', () => {
  const src = (p: string): string => fs.readFileSync(path.resolve(__dirname, p), 'utf-8');
  it('runs at backend start, before the arping install', () => {
    const index = src('../../../index.ts');
    const a = index.indexOf('ensureHostAptLockWait()\n');
    expect(a).toBeGreaterThan(0);
    expect(index.indexOf('.then(() => ensureHostArping())')).toBeGreaterThan(a);
  });
  it('no backend code installs a .deb with bare dpkg -i, which never waits for the lock', () => {
    const offenders: string[] = [];
    const walk = (d: string): void => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) { if (e.name !== '__tests__') walk(p); continue; }
        if (!p.endsWith('.ts')) continue;
        fs.readFileSync(p, 'utf-8').split('\n').forEach((l, i) => {
          if (/^\s*(\/\/|\*)/.test(l)) return;
          if (/\bdpkg\s+(-i|--install)\b/.test(l)) offenders.push(`${path.relative(path.resolve(__dirname, '../../..'), p)}:${i + 1}`);
        });
      }
    };
    walk(path.resolve(__dirname, '../../..'));
    expect(offenders).toEqual([]);
  });
});
