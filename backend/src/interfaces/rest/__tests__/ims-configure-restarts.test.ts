import * as fs from 'fs';
import * as path from 'path';
import { imsConfigureStartAction } from '../ims-controller';

// configureIms() rewrites each of these units' config and the unit reads it only
// at startup, so a re-Configure must RESTART it. `enable --now` does nothing to
// a running unit: rtpengine kept its old listen address after an IP Plan apply
// moved rtpEngineIp, while P-CSCF was already pointed at the new one.
describe('configureIms reloads the config it writes', () => {
  it.each(['rtpengine-daemon', 'kamailio-pcscf', 'kamailio-icscf', 'kamailio-scscf', 'kamailio-smsc'])(
    'restarts %s', (unit) => {
      expect(imsConfigureStartAction(unit)).toBe('restart');
    });

  it.each(['mariadb', 'redis-server', 'bind9'])('only enables %s (config not rewritten by Configure)', (unit) => {
    expect(imsConfigureStartAction(unit)).toBe('enable-now');
  });

  it('the start loop is driven by imsConfigureStartAction', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../ims-controller.ts'), 'utf-8');
    const start = src.indexOf('export async function configureIms(');
    const end = src.indexOf('\nexport ', start + 1);
    const body = src.slice(start, end).split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
    expect(start).toBeGreaterThan(-1);
    expect(body).toMatch(/imsConfigureStartAction\(svc\) === 'restart'/);
    expect(body).toMatch(/'rtpengine-daemon'/);
  });
});
