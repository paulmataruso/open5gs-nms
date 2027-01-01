// The Subscribers category reported itemCount 0 for a dump holding every
// collection of the open5gs database, so the restore dialog showed no count.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { countDumpedCollections } from '../backup-restore';

describe('countDumpedCollections', () => {
  it('counts one item per collection, not per file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dump-'));
    for (const c of ['subscribers', 'nms_charging_plans', 'accounts']) {
      fs.writeFileSync(path.join(dir, `${c}.bson`), '');
      fs.writeFileSync(path.join(dir, `${c}.metadata.json`), '{}');
    }
    expect(countDumpedCollections(dir)).toBe(3);
    fs.rmSync(dir, { recursive: true });
  });

  it('is 0 for a missing directory', () => {
    expect(countDumpedCollections('/nonexistent/dump')).toBe(0);
  });
});
