// backup-restore/easycore/pins.env is the single source of truth for every
// Easy5GCore commit this release builds (the host-side scripts source it);
// backend/src/config/easycore-pins.ts mirrors it for the backend. This fails
// if the two drift, or if any pin is not a full 40-character sha.
import * as fs from 'fs';
import * as path from 'path';
import { EASYCORE_PINS } from '../config/easycore-pins';

const PINS_ENV = path.resolve(__dirname, '../../../backup-restore/easycore/pins.env');

function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2];
  }
  return out;
}

describe('easycore pins', () => {
  const env = parseEnv(fs.readFileSync(PINS_ENV, 'utf-8'));

  it('pins.env and easycore-pins.ts hold the same keys and values', () => {
    expect(env).toEqual({ ...EASYCORE_PINS });
  });

  it('every *_REF is a full commit sha', () => {
    const refs = Object.entries(env).filter(([k]) => k.endsWith('_REF'));
    expect(refs.length).toBeGreaterThanOrEqual(6);
    for (const [k, v] of refs) expect([k, /^[0-9a-f]{40}$/.test(v)]).toEqual([k, true]);
  });

  it('every repo is an Easy5GCore GitHub repo', () => {
    for (const [k, v] of Object.entries(env).filter(([key]) => key.endsWith('_REPO'))) {
      expect([k, v.startsWith('https://github.com/Easy5GCore/')]).toEqual([k, true]);
    }
  });
});
