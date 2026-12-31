import * as fs from 'fs';
import * as path from 'path';

/**
 * The IMS config is split across a boundary that has broken twice.
 *
 * `ims-controller.ts` GENERATES a small include file per Kamailio instance
 * carrying `#!define` lines. The large static templates under
 * config/ims-templates/ CONSUME them, either as `#!ifdef` switches or as bare
 * tokens that Kamailio substitutes textually. The two sides are only ever
 * joined at run time by Kamailio's own preprocessor, which does not complain
 * about a define nobody reads, or an `#!ifdef` for a define nobody emits.
 *
 * Both halves of that silence have cost real outages here. A define the
 * TEMPLATE needed and the generator stopped emitting is how `trace_on` ended
 * up depending on statement order, and how `sipTracingEnabled` was persisted
 * but never read back. A define the GENERATOR emits that no template consumes
 * is the quieter failure: nothing breaks, but the generated config advertises
 * a feature that is not wired to anything, so the next person to read it
 * believes a switch is on when it controls nothing.
 *
 * This pins the contract in the direction that can be checked exactly.
 */

const SRC = path.resolve(__dirname, '../../..');
// One contract per host stack: the legacy templates are fed by
// ims-controller.ts's generators, the EasyCore ones by ims-easycore.ts's
// (plus the P-CSCF Diameter XML, which both share and which carries no
// defines). Checking the stacks separately is the point: a define emitted
// for one stack and consumed only by the other's templates is an orphan.
const STACKS = [
  {
    stack: 'legacy',
    templateDir: path.join(SRC, 'config/ims-templates/legacy'),
    generator: path.join(SRC, 'interfaces/rest/ims-controller.ts'),
  },
  {
    stack: 'easycore',
    templateDir: path.join(SRC, 'config/ims-templates/easycore'),
    generator: path.join(SRC, 'interfaces/rest/ims-easycore.ts'),
  },
] as const;

/** Every `#!define NAME` the generator emits. All names are literal. */
export function emittedDefines(generatorSrc: string): string[] {
  return [...new Set([...generatorSrc.matchAll(/#!define\s+([A-Z_0-9]+)/g)].map((m) => m[1]))].sort();
}

/**
 * True when `name` is referenced as a WHOLE token.
 *
 * The word boundary is load-bearing, not defensive tidiness. `WITH_NAT` is a
 * dead define and `WITH_NATPING` is a live one, so a substring match reports
 * the dead one as live -- which is precisely the finding this file exists to
 * record. A test below pins the matcher itself for that reason.
 */
export function referencesToken(corpus: string, name: string): boolean {
  return new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`).test(corpus);
}

/**
 * Strip commentary before looking for consumers.
 *
 * This is not tidiness. ims-controller.ts has a comment reading "is gated
 * behind WITH_NATPING, which was never defined", and a corpus that keeps it
 * lets the GENERATOR satisfy its own contract: the define reads as consumed
 * because the file that emits it also talks about it. A template-side rename
 * then passes unnoticed, which is exactly the drift being checked for.
 *
 * `#!` is kept: `#!ifdef` and `#!define` are preprocessor directives, not
 * comments, and are the whole point of the corpus.
 */
export function stripCommentary(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')       // TS block comments
    .replace(/^[ \t]*\/\/.*$/gm, ' ')          // TS line comments
    .replace(/^[ \t]*#(?!!).*$/gm, ' ');       // Kamailio '#' comments, never '#!'
}

function readAll(dir: string): string {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(fs.readFileSync(p, 'utf-8'));
    }
  };
  walk(dir);
  return out.join('\n');
}

/**
 * Defines the generator emits that nothing consumes, each with why it is
 * tolerated. This list must stay EXACT in both directions: a test asserts
 * every entry really is unreferenced, so when one starts being used the suite
 * says to delete it from here rather than letting a suppression list grow.
 */
const KNOWN_UNREFERENCED_BY_STACK: Record<'legacy' | 'easycore', Record<string, string>> = {
  legacy: {
  WITH_NAT: 'no template tests it; the P-CSCF NAT path is driven by WITH_NATPING and FORCE_RTPRELAY instead',
  NETWORKNAME_ESC: 'the escaped form is unused; templates reference NETWORKNAME, which is live',
  SMS_3GPP: 'left from an earlier SMS draft; delivery mode is carried by BLOCK_IMS_SMS and ROUTE_SMS_TO_VECTORCORE',
  SMS_TEXT: 'left from an earlier SMS draft, same as SMS_3GPP',
  },
  easycore: {
    WITH_NAT: 'kept from the legacy include for parity; the EasyIMS P-CSCF keys its NAT handling off WITH_NATPING and FORCE_RTPRELAY',
    NETWORKNAME_ESC: 'kept from the legacy include for parity; the EasyIMS S-CSCF reads HOSTNAME_ESC and NETWORKNAME only',
  },
};

describe.each(STACKS)('the IMS generated-define / template contract ($stack)', ({ stack, templateDir, generator: generatorPath }) => {
  const KNOWN_UNREFERENCED = KNOWN_UNREFERENCED_BY_STACK[stack];
  const TEMPLATE_DIR = templateDir;
  const generator = fs.readFileSync(generatorPath, 'utf-8');
  const emitted = emittedDefines(generator);
  // Consumers: the static templates, plus the generator's OWN generated config
  // text -- a value define like DB_URL is substituted inside a block the same
  // file writes. The `#!define` lines themselves are stripped first, because a
  // define is not its own consumer.
  const corpus = stripCommentary(
    readAll(TEMPLATE_DIR) + '\n' + generator.replace(/#!define\s+[A-Z_0-9]+/g, ''),
  );

  it('finds the generator and its templates', () => {
    // Guards against the whole suite passing vacuously if a path moves.
    expect(emitted.length).toBeGreaterThan(stack === 'legacy' ? 40 : 60);
    expect(fs.existsSync(path.join(TEMPLATE_DIR, 'kamailio_pcscf/kamailio_pcscf.cfg'))).toBe(true);
  });

  it('has a consumer for every define it emits', () => {
    const orphans = emitted.filter((d) => !referencesToken(corpus, d) && !(d in KNOWN_UNREFERENCED));
    // A new orphan means a define was renamed on one side only, or a feature
    // was half-removed. Either way the generated config now advertises
    // something no template reads.
    expect(orphans).toEqual([]);
  });

  it('keeps the tolerated list exact, so it cannot grow stale', () => {
    const nowUsed = Object.keys(KNOWN_UNREFERENCED).filter((d) => referencesToken(corpus, d));
    // If this fails, the define is live now: delete its entry rather than
    // leaving a note claiming it is dead.
    expect(nowUsed).toEqual([]);
  });

  it('still emits every tolerated define, so the list describes reality', () => {
    const gone = Object.keys(KNOWN_UNREFERENCED).filter((d) => !emitted.includes(d));
    // If this fails the define was removed outright, which is the right fix --
    // drop its entry here too.
    expect(gone).toEqual([]);
  });

  it('does not let a comment count as a consumer', () => {
    // The generator discusses WITH_NATPING in prose. If commentary counted,
    // the generator would satisfy its own contract and a template-side rename
    // would pass unnoticed.
    expect(referencesToken(stripCommentary('// gated behind WITH_NATPING'), 'WITH_NATPING')).toBe(false);
    expect(referencesToken(stripCommentary('# a Kamailio comment about WITH_RX'), 'WITH_RX')).toBe(false);
    // ...while the directives themselves must survive the strip.
    expect(referencesToken(stripCommentary('#!ifdef WITH_RX'), 'WITH_RX')).toBe(true);
    expect(referencesToken(stripCommentary('#!define WITH_RX'), 'WITH_RX')).toBe(true);
  });

  it('matches whole tokens only — WITH_NAT must not be satisfied by WITH_NATPING', () => {
    // The trap that produced a false clean reading of this contract. Without
    // the word boundary, every dead define with a live prefix-sharing sibling
    // reads as consumed.
    expect(referencesToken('#!ifdef WITH_NATPING', 'WITH_NAT')).toBe(false);
    expect(referencesToken('#!ifdef WITH_NATPING', 'WITH_NATPING')).toBe(true);
    // ...and the real corpus genuinely contains the sibling, so the case above
    // is the situation actually on disk rather than a hypothetical.
    expect(referencesToken(corpus, 'WITH_NATPING')).toBe(true);
  });

  it('wires the defines the IMS features documented as load-bearing depend on', () => {
    // Each of these switches a feature whose breakage was traced to this
    // boundary: N5/VoNR, Ro charging, Rx dedicated bearers, CDR accounting,
    // SIP capture, and the SMS delivery-mode block.
    for (const d of ['WITH_N5', 'WITH_RO', 'WITH_RX', 'WITH_CDR', 'CAPTURE_NODE', 'CAPTURE_TRACE_ON', 'BLOCK_IMS_SMS']) {
      expect(emitted).toContain(d);
      expect(referencesToken(corpus, d)).toBe(true);
    }
  });

  /*
   * The reverse direction -- an `#!ifdef` in a template for a define the
   * generator never emits -- is deliberately NOT asserted. These templates
   * descend from the upstream kamailio-ims examples and carry many optional
   * features this deployment leaves off on purpose (WITH_TLS, WITH_WEBSOCKET,
   * WITH_XMLRPC, WITH_SBC, PEERING and others). An unemitted define there is
   * the normal, correct state, so a check would need a suppression list longer
   * than the thing it checks.
   */
});
