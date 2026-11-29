import * as fs from 'fs';
import * as path from 'path';

/**
 * Overwrite a generated host config file, keeping a timestamped copy of what
 * was there before.
 *
 * This existed three times with three different guarantees, all writing
 * Osmocom VTY configs, two of them under the SAME NAME `writeHostCfg`:
 *
 *   gsm-controller      backup + loss warning + symlink unlink
 *   hnbgw-controller    symlink unlink only
 *   asterisk-2g         a bare fs.writeFileSync
 *
 * Identical names with different protections is a trap -- reading
 * `writeHostCfg(...)` in hnbgw-controller reasonably suggests the protected
 * version. And asterisk-2g's bare write targets osmo-sip-connector.cfg, which
 * the GSM module ALSO regenerates and which gsm-controller registers in the
 * NMS config editor, so an operator can hand-edit it: a reconfigure of either
 * module replaced those edits with nothing to recover from.
 *
 * The backup is what makes a wholesale regeneration survivable at all. See
 * vty-config-ownership.ts for the stronger protection -- an ownership MERGE
 * that does not discard unmodelled lines in the first place -- which is what
 * osmo-bsc.cfg uses after a regeneration there was measured destroying 67
 * hand-maintained lines, including the point-code that carries all of 2G.
 */
export interface WriteHostCfgOptions {
  /**
   * Directives to report as lost when the new content has fewer of them.
   *
   * DELIBERATELY a parameter rather than a built-in list. The only list that
   * exists is osmo-bsc's, and the call site that passes it also writes
   * osmo-mgw.cfg, osmo-pcu.cfg and osmo-sip-connector.cfg, where a
   * BSC-keyed check matches nothing and silently reports clean. Keeping it
   * explicit means a caller that passes nothing gets no false assurance.
   */
  unmodelledDirectives?: readonly string[];
  /** Called with the lost directives, so logging stays with the caller. */
  onLoss?: (lost: string[]) => void;
  /** Called if the backup could not be written; the write still proceeds. */
  onBackupError?: (err: unknown) => void;
  /** How many timestamped backups to keep. */
  keep?: number;
}

/** Which of `directives` appear fewer times in `next` than in `prev`. */
export function lostDirectives(
  prev: string,
  next: string,
  directives: readonly string[],
): string[] {
  const lost: string[] = [];
  for (const d of directives) {
    const re = new RegExp(`^\\s*${d.replace(/ /g, '\\s+')}`, 'gm');
    const before = (prev.match(re) ?? []).length;
    const after = (next.match(re) ?? []).length;
    if (before > after) lost.push(`${d} (${before} -> ${after})`);
  }
  return lost;
}

/**
 * A `.pre-regen-<stamp>` path that does not already exist.
 *
 * The stamp is millisecond-resolution, so two regenerations of the same file
 * inside one millisecond produced the SAME name and the second silently
 * overwrote the first -- losing the older copy, which is the valuable one
 * (it is the operator's pre-edit content; the newer is just a previous
 * generated version). Measured, not theoretical: five successive writes in a
 * test produced four backups. A suffix is appended rather than switching to a
 * higher-resolution clock so the names stay sortable as plain strings, which
 * is what the prune step relies on.
 */
function uniqueBackupPath(filePath: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const base = `${filePath}.pre-regen-${stamp}`;
  if (!fs.existsSync(base)) return base;
  for (let n = 1; n < 1000; n++) {
    const candidate = `${base}-${String(n).padStart(3, '0')}`;
    if (!fs.existsSync(candidate)) return candidate;
  }
  return `${base}-${process.hrtime.bigint()}`;
}

export function writeHostCfgGuarded(
  filePath: string,
  content: string,
  opts: WriteHostCfgOptions = {},
): void {
  const keep = opts.keep ?? 10;
  try {
    if (fs.existsSync(filePath)) {
      const prev = fs.readFileSync(filePath, 'utf-8');
      // Only on a real change: an idempotent Configure would otherwise push a
      // genuine pre-edit backup out of the keep window with identical copies.
      if (prev !== content) {
        fs.writeFileSync(uniqueBackupPath(filePath), prev, 'utf-8');
        if (opts.unmodelledDirectives?.length && opts.onLoss) {
          const lost = lostDirectives(prev, content, opts.unmodelledDirectives);
          if (lost.length > 0) opts.onLoss(lost);
        }
        const dir = path.dirname(filePath);
        const base = path.basename(filePath);
        const olds = fs.readdirSync(dir)
          .filter((n: string) => n.startsWith(`${base}.pre-regen-`))
          .sort();
        for (const stale of olds.slice(0, Math.max(0, olds.length - keep))) {
          try { fs.unlinkSync(`${dir}/${stale}`); } catch { /* best effort */ }
        }
      }
    }
  } catch (err) {
    // Never fail the write because the BACKUP failed: not writing the config
    // at all is the worse outcome, and the caller logs this.
    opts.onBackupError?.(err);
  }
  // A symlink here would make the write follow it and clobber the target.
  try { if (fs.lstatSync(filePath).isSymbolicLink()) fs.unlinkSync(filePath); } catch { /* not there yet */ }
  fs.writeFileSync(filePath, content, 'utf-8');
}
