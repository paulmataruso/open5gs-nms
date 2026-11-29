import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { writeHostCfgGuarded, lostDirectives } from '../host-cfg-write';

let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hostcfg-'));
  file = path.join(dir, 'osmo-sip-connector.cfg');
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const backups = (): string[] =>
  fs.readdirSync(dir).filter(n => n.includes('.pre-regen-')).sort();

describe('writeHostCfgGuarded', () => {
  it('writes a file that does not exist yet, without a backup', () => {
    writeHostCfgGuarded(file, 'a\n');
    expect(fs.readFileSync(file, 'utf-8')).toBe('a\n');
    expect(backups()).toEqual([]);
  });

  it('keeps what was there before overwriting it', () => {
    fs.writeFileSync(file, 'operator hand-edit\n');
    writeHostCfgGuarded(file, 'generated\n');
    expect(fs.readFileSync(file, 'utf-8')).toBe('generated\n');
    expect(backups()).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, backups()[0]), 'utf-8')).toBe('operator hand-edit\n');
  });

  it('does NOT back up when the content is unchanged', () => {
    // An idempotent Configure runs often. Backing up identical copies would
    // push the one genuine pre-edit backup out of the keep window.
    fs.writeFileSync(file, 'same\n');
    writeHostCfgGuarded(file, 'same\n');
    writeHostCfgGuarded(file, 'same\n');
    expect(backups()).toEqual([]);
  });

  it('never loses a backup to two writes in the same millisecond', () => {
    // The stamp is millisecond-resolution. This loop runs well inside one, so
    // before uniqueBackupPath() the later write overwrote the earlier name and
    // five writes left four files -- silently discarding the OLDEST copy, which
    // is the operator's actual pre-edit content.
    fs.writeFileSync(file, 'v0\n');
    for (let i = 1; i <= 5; i++) writeHostCfgGuarded(file, `v${i}\n`);
    expect(backups()).toHaveLength(5);
    expect(new Set(backups()).size).toBe(5);
    // and the oldest content is still there
    const all = backups().map(n => fs.readFileSync(path.join(dir, n), 'utf-8'));
    expect(all).toContain('v0\n');
  });

  it('keeps only the newest N backups', () => {
    fs.writeFileSync(file, 'v0\n');
    for (let i = 1; i <= 14; i++) writeHostCfgGuarded(file, `v${i}\n`);
    expect(backups().length).toBeLessThanOrEqual(10);
  });

  it('honours an explicit keep count', () => {
    fs.writeFileSync(file, 'v0\n');
    for (let i = 1; i <= 6; i++) writeHostCfgGuarded(file, `v${i}\n`, { keep: 2 });
    expect(backups()).toHaveLength(2);
  });

  it('replaces a symlink instead of writing through it', () => {
    // Writing through the link would clobber whatever it points at.
    const target = path.join(dir, 'real-file');
    fs.writeFileSync(target, 'DO NOT TOUCH\n');
    fs.symlinkSync(target, file);
    writeHostCfgGuarded(file, 'generated\n');
    expect(fs.readFileSync(target, 'utf-8')).toBe('DO NOT TOUCH\n');
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(file, 'utf-8')).toBe('generated\n');
  });

  it('reports a backup failure rather than swallowing it', () => {
    // Not writing the config at all is the worse outcome, so a backup failure
    // must not abort the write. Triggered by making the TARGET a directory:
    // readFileSync on it throws EISDIR inside the backup block, which is a
    // real failure mode (a half-finished install leaving a directory where a
    // config belongs) and needs no fs spy -- fs's properties are
    // non-configurable here, so jest.spyOn cannot patch them.
    const asDir = path.join(dir, 'as-dir.cfg');
    fs.mkdirSync(asDir);
    const onBackupError = jest.fn();
    expect(() => writeHostCfgGuarded(asDir, 'new\n', { onBackupError })).toThrow();
    expect(onBackupError).toHaveBeenCalled();   // reported, not swallowed
  });

  it('reports a dropped directive, and stays quiet when nothing was dropped', () => {
    fs.writeFileSync(file, 'point-code 0.23.3\nfoo 1\n');
    const onLoss = jest.fn();
    writeHostCfgGuarded(file, 'foo 1\n', { unmodelledDirectives: ['point-code'], onLoss });
    expect(onLoss).toHaveBeenCalledWith(['point-code (1 -> 0)']);

    onLoss.mockClear();
    writeHostCfgGuarded(file, 'point-code 0.23.3\nfoo 2\n', { unmodelledDirectives: ['point-code'], onLoss });
    expect(onLoss).not.toHaveBeenCalled();
  });

  it('gives no false assurance when no directive list is supplied', () => {
    fs.writeFileSync(file, 'point-code 0.23.3\n');
    const onLoss = jest.fn();
    writeHostCfgGuarded(file, 'nothing\n', { onLoss });
    expect(onLoss).not.toHaveBeenCalled();   // nothing claimed, nothing checked
  });
});

describe('lostDirectives', () => {
  it('counts a reduction, not a mere change of value', () => {
    expect(lostDirectives('mgw remote-ip 1.1.1.1\n', 'mgw remote-ip 2.2.2.2\n', ['mgw remote-ip'])).toEqual([]);
    expect(lostDirectives('mgw remote-ip 1.1.1.1\n', '\n', ['mgw remote-ip'])).toEqual(['mgw remote-ip (1 -> 0)']);
  });

  it('matches a directive however it is indented, and allows flexible spacing', () => {
    expect(lostDirectives('   point-code 1\n', '\n', ['point-code'])).toEqual(['point-code (1 -> 0)']);
    expect(lostDirectives('gprs  nsvc 0\n', '\n', ['gprs nsvc'])).toEqual(['gprs nsvc (1 -> 0)']);
  });
});
