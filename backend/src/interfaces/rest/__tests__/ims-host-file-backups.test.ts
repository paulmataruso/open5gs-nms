// Which host configs IMS backs up before editing them, asserted against the
// source. The GUARD's own behaviour (what the failure message says) is tested
// in application/use-cases/__tests__/yaml-write-guard.test.ts, its canonical
// home -- this file only pins the IMS wiring around it.
import * as fs from 'fs';
import * as path from 'path';

const SRC = fs.readFileSync(path.join(__dirname, '../ims-controller.ts'), 'utf-8');
/**
 * Strip comments, so prose about a backup can never satisfy an assertion.
 * One left-to-right pass, so whichever comment STARTS first wins: stripping
 * block comments first read the `/*` in a line comment like `// route/*.cfg`
 * as a block opener and silently deleted real code up to the next `*\/`.
 */
const CODE = SRC.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');

describe('every Configure-edited host config has something to restore from', () => {
  // smf.yaml and upf.yaml always had a one-time backup; hss.yaml and pcrf.conf
  // did not. hss.yaml is one of the four DB-backed NFs, so a bad one takes 4G
  // S6a down; pcrf.conf carries the P-CSCF Rx peer, so losing it costs every
  // dedicated QCI=1 voice bearer.
  it.each([
    ['HOST_SMF_YAML',     'HOST_IMS_SMF_BAK'],
    ['HOST_UPF_YAML',     'HOST_IMS_UPF_BAK'],
    ['HOST_HSS_YAML',     'HOST_IMS_HSS_BAK'],
    ['HOST_PCRF_FD_CONF', 'HOST_IMS_PCRF_BAK'],
  ])('%s is copied to %s before it is first modified', (live, bak) => {
    expect(CODE).toMatch(
      new RegExp(`if \\(!fs\\.existsSync\\(${bak}\\)\\) fs\\.copyFileSync\\(${live}, ${bak}\\);`),
    );
  });

  it('each backup path is distinct, so one module cannot clobber another’s', () => {
    const paths = [...CODE.matchAll(/const (HOST_IMS_\w*BAK)\s*=\s*'([^']+)'/g)].map(m => m[2]);
    expect(paths.length).toBeGreaterThanOrEqual(4);
    expect(new Set(paths).size).toBe(paths.length);
  });

  it('no writeYamlGuarded call site omits its backup path', () => {
    // The declaration matches this shape too, so drop it explicitly: only it
    // names the `transform:` parameter. Filtering by that rather than by
    // position means reordering the file cannot quietly skip every call site.
    const calls = [...CODE.matchAll(/writeYamlGuarded\(([^;]*?)\);/gs)]
      .map(m => m[1])
      .filter(c => !c.includes('transform:'));
    expect(calls.length).toBeGreaterThanOrEqual(8);
    expect(calls.filter(c => !/HOST_IMS_\w*BAK/.test(c))).toEqual([]);
  });
});
