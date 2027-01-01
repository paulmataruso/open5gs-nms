import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * Two defects in configureOcs(), both seen live in one PLMN migration.
 *
 * 1. It restarted open5gs-smfd, slept a fixed 3s and read `is-active` once.
 *    Phase B had restarted smfd moments earlier, so the read caught it still
 *    settling and Configure reported "open5gs-smfd failed to stay active"
 *    while SMF was, seconds later, CONNECTED to the new OCS identity.
 * 2. It wrote .ocs-config.json only on full success. sys.config and smf.conf's
 *    Gy peer had already moved to the new realm, so that early return left the
 *    state file naming the OLD originHost/originRealm.
 *
 * configureOcs() drives a live Erlang node, systemd and three host files, so
 * this pins the wiring at source level; the settle logic itself is tested
 * behaviourally in wait-stable-active.test.ts. Anchored on the declaration,
 * not a bare name, so a comment cannot satisfy it.
 */
const SRC = readFileSync(join(__dirname, '..', 'ocs-controller.ts'), 'utf-8');

function configureOcsBody(): string {
  const start = SRC.indexOf('export async function configureOcs(');
  expect(start).toBeGreaterThan(-1);
  const end = SRC.indexOf('\nexport ', start + 1);
  return SRC.slice(start, end === -1 ? undefined : end);
}

describe('configureOcs wiring', () => {
  it('waits for SMF to settle instead of reading is-active once after a fixed sleep', () => {
    const body = configureOcsBody();
    expect(body).toContain("waitForStableActive(() => isCodecOrServiceActive('open5gs-smfd'), SERVICE_SETTLE)");
    expect(body).not.toMatch(/setTimeout\(r, 3000\)/);
  });

  it('persists the new identity as soon as sys.config is written, before any restart can fail', () => {
    const body = configureOcsBody();
    const sysConfigWrite = body.indexOf('fs.writeFileSync(cfgPath, ocsSysConfig(');
    const earlyPersist = body.indexOf('writeState({ ...state, configuredWithVersion: existing?.configuredWithVersion })');
    const ocsRestart = body.indexOf("nsenter('systemctl', ['restart', SYSTEMD_UNIT])");
    const smfRestart = body.indexOf("nsenter('systemctl', ['restart', 'open5gs-smfd'])");
    expect(sysConfigWrite).toBeGreaterThan(-1);
    expect(earlyPersist).toBeGreaterThan(sysConfigWrite);
    expect(ocsRestart).toBeGreaterThan(earlyPersist);
    expect(smfRestart).toBeGreaterThan(earlyPersist);
  });
});
