// IMS Remove on an EasyCore host must keep the stack's own software. Install
// there cannot rebuild the EasyCore pyHSS venv or the EasyCore Kamailio build
// (it only checks for them), so deleting /opt/pyhss or purging the kamailio*
// packages, whose files that build overwrote, leaves no way back from the UI.
import * as fs from 'fs';
import * as path from 'path';

const SRC = fs.readFileSync(path.join(__dirname, '..', 'ims-controller.ts'), 'utf-8');

function removeRoute(): string {
  const start = SRC.indexOf("router.post('/remove',");
  expect(start).toBeGreaterThan(-1);
  const end = SRC.indexOf('router.post(', start + 10);
  return SRC.slice(start, end);
}

// Strip // comments so a comment can never satisfy an assertion.
const code = (s: string): string => s.split('\n').map(l => l.replace(/\/\/.*$/, '')).join('\n');

describe('IMS Remove keeps EasyCore stack software', () => {
  const route = code(removeRoute());

  it('derives the gate from the stack file', () => {
    expect(route).toMatch(/const removeKeepsStackSoftware = readStack\(\)\.stack === 'easycore';/);
  });

  it('deletes /opt/pyhss only when the gate is off', () => {
    const rm = route.indexOf("fs.rmSync('/proc/1/root/opt/pyhss'");
    expect(rm).toBeGreaterThan(-1);
    const before = route.slice(route.lastIndexOf('if (removeKeepsStackSoftware)', rm), rm);
    expect(before).toMatch(/if \(removeKeepsStackSoftware\) \{[\s\S]*\} else try \{/);
  });

  it('purges the kamailio packages only when the gate is off', () => {
    expect(route).toMatch(/const kamailioPurgePkgs = removeKeepsStackSoftware \? '' :\s*'kamailio /);
    expect(route).toMatch(/const basePurgePkgs = kamailioPurgePkgs \+ /);
    // No other purge line names kamailio unconditionally.
    const purges = route.match(/apt-get purge[^\n]*/g) ?? [];
    for (const p of purges) expect(p).not.toMatch(/\bkamailio\b/);
  });
});
