import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { easycoreImsSoftwareScript, EASYCORE_KAMAILIO_STAGE, EASYCORE_PYHSS_STAGE } from '../ims-easycore';

const bashSyntaxOk = (script: string): void => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ecims-')), 's.sh');
  fs.writeFileSync(f, script);
  execFileSync('bash', ['-n', f]);
};

describe('easycoreImsSoftwareScript (fresh EasyCore host IMS Install)', () => {
  const repoDir = '/home/op/open5gs-nms';

  it('builds and installs Kamailio through the migration scripts, CSCFs stopped first', () => {
    const s = easycoreImsSoftwareScript({ repoDir, needKamailio: true, needPyhss: false });
    bashSyntaxOk(s);
    expect(s).toContain(`bash "$EC/kamailio/build-kamailio.sh" --stage ${EASYCORE_KAMAILIO_STAGE}`);
    const stop = s.indexOf('systemctl stop "$u"');
    const install = s.indexOf(`migrate-host.sh" kamailio-install ${EASYCORE_KAMAILIO_STAGE}`);
    expect(stop).toBeGreaterThan(-1);
    expect(install).toBeGreaterThan(stop);
    expect(s).not.toContain('build-pyhss.sh');
    // never cp over a live Kamailio tree; install-stage.sh renames
    expect(s).not.toMatch(/cp[^\n]*\/usr\/(sbin|lib)/);
  });

  it('builds pyHSS and moves an existing /opt/pyhss aside instead of deleting it', () => {
    const s = easycoreImsSoftwareScript({ repoDir, needKamailio: false, needPyhss: true });
    bashSyntaxOk(s);
    expect(s).toContain(`bash "$EC/build-pyhss.sh" --stage ${EASYCORE_PYHSS_STAGE}`);
    expect(s).toContain('mv /opt/pyhss "/opt/pyhss.pre-easycore-$ts"');
    expect(s).not.toMatch(/rm -rf? [^\n]*\/opt\/pyhss/);
    expect(s).toContain(`cp -a ${EASYCORE_PYHSS_STAGE} /opt/pyhss`);
    expect(s).not.toContain('build-kamailio.sh');
  });

  it('fails fast and points at the repo it was given', () => {
    const s = easycoreImsSoftwareScript({ repoDir, needKamailio: true, needPyhss: true });
    expect(s.startsWith('set -euo pipefail\n')).toBe(true);
    expect(s).toContain(`EC='${repoDir}/backup-restore/easycore'`);
  });

  it('refuses a repoDir that could break out of the quoting', () => {
    expect(() => easycoreImsSoftwareScript({ repoDir: "/x'; rm -rf / #", needKamailio: true, needPyhss: false })).toThrow(/unsafe repoDir/);
    expect(() => easycoreImsSoftwareScript({ repoDir: 'relative/path', needKamailio: true, needPyhss: false })).toThrow(/unsafe repoDir/);
  });
});
