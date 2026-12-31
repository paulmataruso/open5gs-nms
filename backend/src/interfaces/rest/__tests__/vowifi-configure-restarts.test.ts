import * as fs from 'fs';
import * as path from 'path';

// configureVowifi() must RESTART the ePDG and AAA, not `enable --now` them:
// --now does nothing to a running unit, so an ePDG address change written by
// Configure (or by an IP Plan apply) was never loaded while the run reported
// "applied-live".
describe('configureVowifi reloads the config it writes', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../vowifi-controller.ts'), 'utf-8');
  const start = src.indexOf('export async function configureVowifi(');
  const end = src.indexOf('\nexport ', start + 1);
  // Code only: drop comment lines so a comment cannot satisfy the check.
  const body = src.slice(start, end).split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');

  it('finds the function', () => {
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
  });

  it.each(['vowifi-vectorcore-aaa', 'vowifi-vectorcore-epdg'])('restarts %s', (unit) => {
    expect(body).toMatch(new RegExp(`\\['restart', '${unit}'\\]`));
    expect(body).not.toMatch(new RegExp(`\\['enable', '--now', '${unit}'\\]`));
  });
});
