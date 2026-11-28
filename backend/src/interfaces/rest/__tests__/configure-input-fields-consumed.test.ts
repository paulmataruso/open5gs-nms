import * as fs from 'fs';
import * as path from 'path';

/**
 * A field on a module's configure input that nothing ever reads is a UI
 * control that silently does nothing.
 *
 * The request still succeeds, the setting still appears in the form and still
 * round-trips through the state file, so from the browser it looks applied --
 * it just never reaches a config file or a systemctl call. That failure is
 * invisible from both ends: the frontend cannot tell that the backend ignored
 * a key, and TypeScript is satisfied because the field genuinely exists on
 * the interface.
 *
 * The scan is CODEBASE-WIDE on purpose. Several of these fields are legitimately
 * read by a different file than the one declaring them -- sms-controller's
 * `previousMcc`/`previousMnc` and vowifi-controller's `previousPubDomain` are
 * consumed by plmn-migration-usecase.ts, and genieacs-controller's
 * `sasLocationSource` by sercomm-nr-controller.ts. A per-file check reports all
 * four as dead, which is how a narrower version of this test would have earned
 * an allow-list four times longer than the real one.
 */

const BACKEND_SRC = path.resolve(__dirname, '../../..');
const REST_DIR = path.join(BACKEND_SRC, 'interfaces/rest');

export function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ');
}

/** Field names declared by every `*Input` / `*Settings` interface in a file. */
export function declaredInputFields(src: string): { iface: string; field: string; decl: [number, number] }[] {
  const out: { iface: string; field: string; decl: [number, number] }[] = [];
  const re = /(?:export )?interface ([A-Za-z0-9_]*(?:Input|Settings))\s*\{([\s\S]*?)\n\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    const body = m[2];
    for (const f of body.matchAll(/^[ \t]*([a-zA-Z][A-Za-z0-9_]*)\??\s*:/gm)) {
      out.push({ iface: m[1], field: f[1], decl: [m.index, m.index + m[0].length] });
    }
  }
  return out;
}

function tsFilesUnder(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (e.name !== '__tests__' && e.name !== 'node_modules') walk(p);
      } else if (e.name.endsWith('.ts') && !e.name.endsWith('.d.ts')) out.push(p);
    }
  };
  walk(dir);
  return out;
}

/**
 * Fields accepted over the wire that nothing reads, each with why it is
 * tolerated. Held EXACT in both directions by the tests below, so it cannot
 * become a place where dead settings accumulate.
 */
const KNOWN_UNREAD: Record<string, string> = {
  antennaModelId:
    'RF Planning sends which catalogue panel the operator picked, but the engine has no '
    + 'model-id concept -- it simulates from the numeric pattern (gain, beamwidths, tilt), '
    + 'which ARE read, so results are correct. The consequence is only that the PDF report '
    + 'cannot name the panel it was planned with.',
};

describe('every configure-input field reaches something', () => {
  const restFiles = fs.readdirSync(REST_DIR).filter((f) => f.endsWith('.ts'));
  const allSrc = tsFilesUnder(BACKEND_SRC).map((p) => ({ p, text: fs.readFileSync(p, 'utf-8') }));

  /** Is `field` read anywhere in the backend, outside the declaration that owns it? */
  const isRead = (field: string, ownerPath: string, decl: [number, number]): boolean => {
    const tok = new RegExp(`(?<![A-Za-z0-9_])${field}(?![A-Za-z0-9_])`);
    for (const { p, text } of allSrc) {
      const body = p === ownerPath ? text.slice(0, decl[0]) + text.slice(decl[1]) : text;
      if (tok.test(stripComments(body))) return true;
    }
    return false;
  };

  it('scans a real set of interfaces and files', () => {
    // Without this the suite passes vacuously if a directory layout changes.
    expect(restFiles.length).toBeGreaterThan(20);
    expect(allSrc.length).toBeGreaterThan(200);
  });

  it('has a consumer for every declared field', () => {
    const dead: string[] = [];
    for (const f of restFiles) {
      const full = path.join(REST_DIR, f);
      const src = fs.readFileSync(full, 'utf-8');
      for (const { iface, field, decl } of declaredInputFields(src)) {
        if (field in KNOWN_UNREAD) continue;
        if (!isRead(field, full, decl)) dead.push(`${f} :: ${iface}.${field}`);
      }
    }
    // A new entry here is a setting the UI can send and the backend ignores.
    expect(dead).toEqual([]);
  });

  it('keeps the tolerated list exact, so it cannot grow stale', () => {
    const nowRead: string[] = [];
    for (const f of restFiles) {
      const full = path.join(REST_DIR, f);
      const src = fs.readFileSync(full, 'utf-8');
      for (const { field, decl } of declaredInputFields(src)) {
        if (field in KNOWN_UNREAD && isRead(field, full, decl)) nowRead.push(field);
      }
    }
    // If this fails the field is wired up now: delete its entry rather than
    // leaving a note claiming it is ignored.
    expect(nowRead).toEqual([]);
  });

  it('still declares every tolerated field, so the list describes reality', () => {
    const declared = new Set(
      restFiles.flatMap((f) =>
        declaredInputFields(fs.readFileSync(path.join(REST_DIR, f), 'utf-8')).map((d) => d.field),
      ),
    );
    const gone = Object.keys(KNOWN_UNREAD).filter((k) => !declared.has(k));
    // Removed outright is the better fix -- drop its entry here too.
    expect(gone).toEqual([]);
  });

  it('does not count a mention in a comment as a consumer', () => {
    // A field discussed in prose but never read would otherwise look wired up,
    // which is the same self-satisfying-corpus trap the IMS define contract hit.
    expect(stripComments('// we no longer apply fooBar here')).not.toContain('fooBar');
    expect(stripComments('/* fooBar was removed */')).not.toContain('fooBar');
    expect(stripComments('const x = input.fooBar;')).toContain('fooBar');
  });

  it('matches whole tokens, so a prefix-sharing sibling cannot vouch for a field', () => {
    // `mnc` must not be satisfied by `mncLength`, nor `port` by `portRange` --
    // the exact class of false clean reading that word boundaries exist for.
    const tok = (f: string, s: string): boolean =>
      new RegExp(`(?<![A-Za-z0-9_])${f}(?![A-Za-z0-9_])`).test(s);
    expect(tok('mnc', 'const n = cfg.mncLength;')).toBe(false);
    expect(tok('port', 'const r = cfg.portRange;')).toBe(false);
    expect(tok('mnc', 'const n = cfg.mnc;')).toBe(true);
  });
});
