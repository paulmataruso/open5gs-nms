import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * configureIms() step 9 must go through upsertImsHssHostsLine(), which
 * replaces the previous IMS domain's HSS line. The inline code it replaced
 * appended a second line on every domain change (seen after a PLMN
 * migration: the 999/70 line survived beside the 001/01 one). The behaviour
 * is tested in bind-zone-records.test.ts; this pins that Configure uses it.
 */
const SRC = readFileSync(join(__dirname, '..', 'ims-controller.ts'), 'utf-8');

it('configureIms writes the HSS hosts line through upsertImsHssHostsLine', () => {
  const start = SRC.indexOf('// 9. /etc/hosts — FQDN entry for HSS peer');
  expect(start).toBeGreaterThan(-1);
  const step9 = SRC.slice(start, SRC.indexOf('// 10. BIND9 zones', start));
  expect(step9).toContain('upsertImsHssHostsLine(hostsContent, hssIp, hssFqdn)');
  expect(step9).not.toMatch(/hostsContent\.includes\(hssFqdn\)/);
});
