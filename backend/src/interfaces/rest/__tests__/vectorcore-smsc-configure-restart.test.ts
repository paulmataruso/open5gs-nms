import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * configureVectorcoreSmsc() must RESTART the SMSC, not `enable --now` it.
 *
 * `systemctl enable --now` starts a stopped unit and does nothing to a
 * running one, so a Configure that rewrote smsc.yaml — the PLMN Migration
 * Wizard moving the IMS domain, for one — left the running SMSC presenting
 * the old fqdn and realm. Pinned at source level because the function drives
 * systemd and host files directly; anchored on the declaration.
 */
const SRC = readFileSync(join(__dirname, '..', 'vectorcore-smsc-controller.ts'), 'utf-8');

function body(): string {
  const start = SRC.indexOf('export async function configureVectorcoreSmsc(');
  expect(start).toBeGreaterThan(-1);
  const end = SRC.indexOf('\nexport ', start + 1);
  return SRC.slice(start, end === -1 ? undefined : end);
}

describe('configureVectorcoreSmsc', () => {
  it('restarts the unit after writing smsc.yaml', () => {
    const b = body();
    const write = b.indexOf('fs.writeFileSync(`${HOST_ROOT}${VC_CFG}`');
    const restart = b.indexOf("nsenter('systemctl', ['restart', SYSTEMD_UNIT])");
    expect(write).toBeGreaterThan(-1);
    expect(restart).toBeGreaterThan(write);
  });

  it('does not rely on enable --now, which leaves a running SMSC on the old config', () => {
    expect(body()).not.toContain("'enable', '--now'");
  });
});
