import * as fs from 'fs';
import * as path from 'path';
import { startAsterisk2gAndVerify } from '../asterisk-2g-controller';

// Found on a fresh VM with the PSTN module installed: Install started
// asterisk-2g on the stock asterisk.conf it had just copied in, whose
// [directories] point at the PSTN Asterisk's /var/run/asterisk. It exited 1
// ("already running"), crash-looped into systemd's start limit, and Configure's
// later `enable --now` was refused while Configure still reported success.

const noSleep = (): Promise<void> => Promise.resolve();

function fakeSystemctl(activeAfter: number): { calls: string[][]; run: (a: string[]) => Promise<{ stdout: string }> } {
  const calls: string[][] = [];
  let polls = 0;
  return {
    calls,
    run: (args: string[]): Promise<{ stdout: string }> => {
      calls.push(args);
      if (args[0] === 'is-active') {
        polls += 1;
        return Promise.resolve({ stdout: polls >= activeAfter ? 'active\n' : 'activating\n' });
      }
      return Promise.resolve({ stdout: '' });
    },
  };
}

describe('startAsterisk2gAndVerify', () => {
  it('clears a failed/start-limit state before starting', async () => {
    const f = fakeSystemctl(1);
    expect(await startAsterisk2gAndVerify(false, f.run, noSleep)).toBe(true);
    expect(f.calls[0]).toEqual(['reset-failed', 'asterisk-2g']);
    expect(f.calls[1]).toEqual(['enable', '--now', 'asterisk-2g']);
  });

  it('restarts when asked to', async () => {
    const f = fakeSystemctl(1);
    await startAsterisk2gAndVerify(true, f.run, noSleep);
    expect(f.calls[1]).toEqual(['restart', 'asterisk-2g']);
  });

  it('waits for the unit to become active', async () => {
    const f = fakeSystemctl(4);
    expect(await startAsterisk2gAndVerify(false, f.run, noSleep)).toBe(true);
  });

  it('reports false for a unit that never becomes active', async () => {
    const f = fakeSystemctl(Number.MAX_SAFE_INTEGER);
    expect(await startAsterisk2gAndVerify(false, f.run, noSleep)).toBe(false);
  });
});

describe('asterisk-2g install / configure wiring', () => {
  const src = fs.readFileSync(path.join(__dirname, '../asterisk-2g-controller.ts'), 'utf-8');
  const body = (name: string): string => {
    const start = src.indexOf(`export async function ${name}(`);
    expect(start).toBeGreaterThan(-1);
    const next = src.indexOf('\nexport async function ', start + 1);
    return src.slice(start, next === -1 ? undefined : next);
  };

  it('Install writes the instance asterisk.conf before the first start', () => {
    const install = body('installAsterisk2g');
    const write = install.indexOf('fs.writeFileSync(`${HOST_ROOT}${A2G_CONF}`, instanceAsteriskConf()');
    const start = install.indexOf('startAsterisk2gAndVerify(');
    expect(write).toBeGreaterThan(-1);
    expect(start).toBeGreaterThan(write);
    expect(install).not.toMatch(/'enable', '--now', SYSTEMD_UNIT/);
  });

  it('Configure fails when the unit does not come up', () => {
    const configure = body('configureAsterisk2g');
    expect(configure).toMatch(/if \(!await startAsterisk2gAndVerify\(wasActive\)\) \{\s*return \{ success: false/);
  });
});
