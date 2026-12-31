import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import pino from 'pino';
import { BackupRestoreUseCase } from '../backup-restore';
import type { IHostExecutor } from '../../../domain/interfaces/host-executor';
import type { IConfigRepository } from '../../../domain/interfaces/config-repository';

jest.mock('../../../domain/services/easycore-stack', (): object => {
  const actual = jest.requireActual<typeof import('../../../domain/services/easycore-stack')>('../../../domain/services/easycore-stack');
  return { ...actual, readStack: (): { stack: 'easycore' } => ({ stack: 'easycore' }) };
});

// A full backup records which core wrote its configs, so the restore dialog can
// say when a backup comes from the other one. Older archives have no field and
// can only have come from the stock core.
const local: Partial<IHostExecutor> = {
  executeLocalCommand: (cmd: string, args: string[]) => {
    const r = spawnSync(cmd, args, { encoding: 'utf-8' });
    return Promise.resolve({ exitCode: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' });
  },
};

function archive(dir: string, manifest: object): string {
  const root = path.join(dir, 'open5gs-full-backup-x');
  fs.mkdirSync(path.join(root, 'core-configs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify(manifest));
  const out = path.join(dir, `b-${Date.now()}-${Math.random()}.tar.gz`);
  expect(spawnSync('tar', ['-czf', out, '-C', dir, 'open5gs-full-backup-x']).status).toBe(0);
  fs.rmSync(root, { recursive: true, force: true });
  return out;
}

describe('full backup core stack', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-stack-'));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  const uc = new BackupRestoreUseCase(local as IHostExecutor, {} as IConfigRepository, pino({ level: 'silent' }), dir, dir);

  it('reports the stack the manifest recorded, and the host stack', async () => {
    const r = await uc.inspectFullBackup(archive(dir, { version: '2.2', categories: {}, coreStack: 'easycore' }));
    expect(r.success).toBe(true);
    expect(r.coreStack).toBe('easycore');
    expect(r.hostCoreStack).toBe('easycore');
  });

  it('treats a manifest without the field as the stock core', async () => {
    const r = await uc.inspectFullBackup(archive(dir, { version: '2.2', categories: {} }));
    expect(r.coreStack).toBe('legacy');
  });
});
