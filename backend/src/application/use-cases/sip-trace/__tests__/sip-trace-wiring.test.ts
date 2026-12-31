import * as fs from 'fs';
import * as path from 'path';
import { CAPTURE_PORTS } from '../sip-trace-store';

// Static wiring guard, same idea as dns-boot-gate-wiring.test.ts.
//
// scscfIncludeCfg() regenerates the WHOLE include, and four separate setters
// call it. If a new caller forgets `sipTracing`, flipping an unrelated toggle
// (SMS delivery mode, voice charging, CDR accounting) silently rewrites the
// config without CAPTURE_TRACE_ON -- capture then dies at the next restart of
// that CSCF while state still claims it is on, and nothing fails loudly.
// ims-controller.ts's own comments warn about exactly this class of bug for
// the other three toggles; this makes it a test rather than a comment.
//
// The suite also pins the two properties the restart-free design rests on:
// CAPTURE_NODE (the loadmodule switch) must be UNCONDITIONAL, and nothing in
// the toggle may restart a service. Losing either one brings back a P-CSCF
// restart -- and with it every registered handset's IPsec SA -- as the price
// of looking at a call flow.

const SRC = path.resolve(__dirname, '../../../..');
const IMS = fs.readFileSync(path.join(SRC, 'interfaces/rest/ims-controller.ts'), 'utf-8');

/** Strip comments so an assertion can never be satisfied by prose about it. */
function code(s: string): string {
  return s
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map(l => l.replace(/\/\/.*$/, ''))
    .join('\n');
}
const IMS_CODE = code(IMS);
// Line comments only. code()'s non-greedy block-comment strip loses whole
// regions of this file (see the deploy-order test below), including some of
// the include writes the dispatcher tests must see; none of the dispatcher
// names appear inside a block comment, so this copy is safe for them.
const IMS_LINES = IMS.split('\n').map(l => l.replace(/^\s*\/\/.*$/, '')).join('\n');
// The EasyCore stack's generators (ims-easycore.ts); ims-controller.ts picks
// between them and its own legacy ones per host stack.
const EASY = fs.readFileSync(path.join(SRC, 'interfaces/rest/ims-easycore.ts'), 'utf-8');
const EASY_CODE = code(EASY);
const STACKS = ['legacy', 'easycore'] as const;
const STACK_TEMPLATES = STACKS.flatMap(stack => [
  [stack, 'kamailio_pcscf/kamailio_pcscf.cfg'],
  [stack, 'kamailio_icscf/kamailio_icscf.cfg'],
  [stack, 'kamailio_scscf/kamailio_scscf.cfg'],
] as const);

/** Every argument object literal passed to `fn(` in real code. */
function callArgs(src: string, fn: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`\\b${fn}\\s*\\(`, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    // skip the declaration itself
    const before = src.slice(Math.max(0, m.index - 30), m.index);
    if (/function\s+$/.test(before) || /export function\s+$/.test(before)) continue;
    let depth = 0;
    let i = m.index + m[0].length - 1;
    const start = i;
    for (; i < src.length; i++) {
      if (src[i] === '(') depth++;
      else if (src[i] === ')') { depth--; if (depth === 0) break; }
    }
    out.push(src.slice(start, i + 1));
  }
  return out;
}

describe('SIP tracing config wiring', () => {
  it.each(['pcscfIncludeCfg', 'icscfIncludeCfg', 'scscfIncludeCfg'])(
    '%s accepts a sipTracing parameter',
    fn => {
      // The flag may be declared inline or in a named parameter interface --
      // scscfIncludeCfg uses ScscfIncludeParams so five call sites cannot each
      // repeat (and quietly diverge from) the same shape. Either satisfies the
      // real requirement, which is that the generator takes the flag at all.
      const inline = new RegExp(`function ${fn}\\(p: \\{[^)]*sipTracing\\?: boolean`);
      const named = new RegExp(`function ${fn}\\(p: (\\w+)\\)`);
      const namedMatch = named.exec(IMS_CODE);
      if (namedMatch) {
        const iface = IMS_CODE.slice(IMS_CODE.indexOf(`interface ${namedMatch[1]} {`));
        expect(iface.slice(0, iface.indexOf('\n}'))).toMatch(/sipTracing\?: boolean/);
      } else {
        expect(IMS_CODE).toMatch(inline);
      }
    },
  );

  it.each([
    ['pcscfIncludeCfg', 'pcscf'],
    ['icscfIncludeCfg', 'icscf'],
    ['scscfIncludeCfg', 'scscf'],
  ])('%s emits the capture defines for its own instance', (fn, role) => {
    // Each generator must name its OWN role: passing another instance's would
    // point two CSCFs at one collector port and mislabel every message's
    // source, which the parser cannot detect afterwards.
    const body = IMS_CODE.slice(IMS_CODE.indexOf(`function ${fn}(`));
    const end = body.indexOf('\n}');
    expect(body.slice(0, end)).toMatch(
      new RegExp(`captureNodeDefine\\('${role}', p\\.sipTracing === true\\)`),
    );
  });

  /**
   * The flags are now supplied centrally.
   *
   * This suite originally required every scscfIncludeCfg call site to pass
   * sipTracing by hand, because four setters regenerate this one file and one
   * that forgot a flag would silently turn that feature off. The flags now
   * come from scscfParamsFromState(), so the guarantee is structural rather
   * than repeated five times -- which is strictly stronger, since a NEW flag
   * is added in one place instead of needing five edits and a test to catch
   * the one that was missed.
   *
   * So the requirement is restated: the builder must set every flag, and a
   * call site must either use the builder or pass the flags itself.
   */
  /**
   * The generator's OPTIONAL fields ARE its feature flags, read from the
   * interface declaration itself.
   *
   * This replaces a hardcoded ['sipTracing','cdrAccounting','voiceCharging'].
   * That list could not fail for a NEW flag -- which is the single case this
   * suite exists to catch. Every field of ScscfIncludeParams is optional, so
   * adding a 12th flag, wiring it in configureIms() and forgetting
   * scscfParamsFromState() compiles cleanly, and then any setter-triggered
   * regeneration silently rewrites scscf.cfg with that feature off. That is
   * not hypothetical: it is exactly how sipTracing behaved before this suite
   * existed. Deriving the list means the guard grows with the generator
   * instead of needing an edit nobody remembers to make.
   *
   * Required fields (scscfIp, scscfPort, imsDomain, mcc, mnc) are identity
   * rather than features, so `?` is the right discriminator.
   */
  function declaredScscfFlags(): string[] {
    const m = /interface ScscfIncludeParams\s*\{([\s\S]*?)\n\}/.exec(IMS_CODE);
    expect(m).not.toBeNull();
    const flags = [...m![1].matchAll(/^\s*(\w+)\?\s*:/gm)].map(x => x[1]);
    // A regex that matched nothing would make every assertion below vacuous.
    expect(flags).toEqual(expect.arrayContaining(['sipTracing', 'cdrAccounting', 'voiceCharging']));
    expect(flags.length).toBeGreaterThanOrEqual(6);
    return flags;
  }

  it('the shared builder sets every scscf.cfg feature flag the generator declares', () => {
    const start = IMS_CODE.indexOf('function scscfParamsFromState(');
    expect(start).toBeGreaterThan(-1);
    const body = IMS_CODE.slice(start, IMS_CODE.indexOf('\n}', start));
    // Anchored on an assignment, so prose mentioning a flag cannot vouch for it
    // -- the builder is comment-stripped here, but the anchor matters anyway.
    for (const flag of declaredScscfFlags()) {
      expect(body).toMatch(new RegExp(`\\b${flag}\\s*:`));
    }
  });

  /**
   * Every write goes through the per-stack dispatcher (scscfIncludeForStack
   * and friends), which forwards its params untouched to the legacy or the
   * EasyCore generator. So the requirement moves to the dispatcher's call
   * sites, and the generators themselves may only be called from inside it.
   */
  function dispatcherBody(fn: string): string {
    const start = IMS_LINES.indexOf(`function ${fn}(`);
    expect(start).toBeGreaterThan(-1);
    return IMS_LINES.slice(start, IMS_LINES.indexOf('\n}', start));
  }

  it('every scscf include write supplies the flags, directly or via the builder', () => {
    const calls = callArgs(IMS_LINES, 'scscfIncludeForStack');
    // configureIms, three setters, writeCscfIncludes, renderImsCscfFiles
    expect(calls.length).toBeGreaterThanOrEqual(6);
    const unsafe = calls.filter(c =>
      !c.includes('scscfParamsFromState') && !c.includes('sipTracing'));
    expect(unsafe).toEqual([]);
    // ...and nothing bypasses the dispatcher.
    expect(callArgs(IMS_LINES, 'scscfIncludeCfg')).toEqual(['(p)']);
    expect(dispatcherBody('scscfIncludeForStack')).toMatch(/easycoreScscfIncludeCfg\(p, icscf\)/);
    expect(dispatcherBody('scscfIncludeForStack')).toMatch(/scscfIncludeCfg\(p\)/);
  });

  it.each([
    ['pcscfIncludeForStack', 'pcscfIncludeCfg'],
    ['icscfIncludeForStack', 'icscfIncludeCfg'],
  ])('every %s call site passes sipTracing, and the dispatcher forwards it', (dispatcher, legacy) => {
    const calls = callArgs(IMS_LINES, dispatcher);
    // configureIms, writeCscfIncludes, renderImsCscfFiles
    expect(calls.length).toBeGreaterThanOrEqual(3);
    expect(calls.filter(c => !c.includes('sipTracing'))).toEqual([]);
    const inner = callArgs(IMS_LINES, legacy);
    expect(inner).toHaveLength(1);
    expect(inner[0]).toMatch(/sipTracing: p\.sipTracing/);
    expect(dispatcherBody(dispatcher)).toMatch(new RegExp(`easycore${legacy[0].toUpperCase()}${legacy.slice(1)}\\(p\\)`));
  });

  it.each([
    ['easycorePcscfIncludeCfg', 'pcscf'],
    ['easycoreIcscfIncludeCfg', 'icscf'],
    ['easycoreScscfIncludeCfg', 'scscf'],
  ])('%s emits the capture defines for its own instance', (fn, role) => {
    const body = EASY_CODE.slice(EASY_CODE.indexOf(`function ${fn}(`));
    expect(body.slice(0, body.indexOf('\n}'))).toMatch(
      new RegExp(`easycoreCaptureDefines\\('${role}', p\\.sipTracing === true\\)`),
    );
  });

  it('the EasyCore capture defines come from CAPTURE_PORTS and are unconditional', () => {
    const fn = EASY_CODE.slice(EASY_CODE.indexOf('export function easycoreCaptureDefines'));
    const body = fn.slice(0, fn.indexOf('\n}'));
    expect(EASY_CODE).toMatch(/import \{ CAPTURE_PORTS \} from '\.\.\/\.\.\/application\/use-cases\/sip-trace\/sip-trace-store'/);
    expect(body).toMatch(/#!define CAPTURE_NODE "sip:\$\{HEP_COLLECTOR_BIND\}:\$\{CAPTURE_PORTS\[role\]\}"/);
    expect(body).toMatch(/traceOn \? '#!define CAPTURE_TRACE_ON/);
    expect(body).not.toMatch(/return '';/);
    expect(EASY_CODE).toMatch(/const HEP_COLLECTOR_BIND = '127\.0\.0\.1'/);
    for (const port of Object.values(CAPTURE_PORTS)) {
      expect(EASY_CODE).not.toMatch(new RegExp(`sip:127\\.0\\.0\\.1:${port}`));
    }
  });

  it('on EasyCore, switching siptrace also keeps the P-CSCF $shv(trace_on) mirror in step', () => {
    const fn = IMS_CODE.slice(IMS_CODE.indexOf('async function siptraceRpc('));
    const body = fn.slice(0, fn.indexOf('\n}'));
    expect(body).toMatch(/'pv\.shvSet', 'trace_on', 'int'/);
    // RPC only -- never a restart.
    expect(body).not.toMatch(/systemctl/);
  });

  it('CAPTURE_NODE does not depend on tracing being on, so siptrace stays loaded', () => {
    // The module can only be loaded at startup. If this define went back to
    // tracking the on/off state, enabling capture would need a CSCF restart,
    // and restarting P-CSCF drops every registered UE's IPsec SA.
    const fn = IMS_CODE.slice(
      IMS_CODE.indexOf('function captureNodeDefine'),
      IMS_CODE.indexOf('export function pcscfIncludeCfg'),
    );
    expect(fn).toMatch(/#!define CAPTURE_NODE/);
    // the on/off state rides on its own define, not on CAPTURE_NODE's presence
    expect(fn).toMatch(/traceOn \? '#!define CAPTURE_TRACE_ON/);
    // exactly ONE early return, and only for the old-template fallback below
    expect(fn.match(/return '';/g) ?? []).toHaveLength(1);
    expect(fn).toMatch(/if \(!traceOn && !templateHandlesCaptureTraceOn\(instance\)\) return '';/);
  });

  it.each(STACK_TEMPLATES)('%s %s starts tracing off unless CAPTURE_TRACE_ON is defined', (stack, rel) => {
    // A template hardcoding `trace_on 1` would make merely loading the module
    // start duplicating every SIP message to a port nobody asked for.
    const cfg = fs.readFileSync(path.join(SRC, 'config/ims-templates', stack, rel), 'utf-8');
    // (The EasyCore P-CSCF also sets its $shv(trace_on) mirror in each branch.)
    expect(cfg).toMatch(/#!ifdef CAPTURE_TRACE_ON\nmodparam\("siptrace", "trace_on", 1\)\n(?:modparam\("pv", "shvset", "trace_on=i:1"\)\n)?#!else\nmodparam\("siptrace", "trace_on", 0\)\n(?:modparam\("pv", "shvset", "trace_on=i:0"\)\n)?#!endif/);
    expect(cfg).toMatch(/modparam\("siptrace", "trace_to_database", 0\)/);
  });

  it.each(STACK_TEMPLATES)('%s %s traces the whole transaction, not just the one message', (stack, rel) => {
    // The bug this pins, found live 2026-10-13: siptrace's default mode is
    // "message", so a bare sip_trace() mirrors the single message in hand and
    // NO replies. The capture then contains requests and not one 100/180/200,
    // which is not a call flow at all -- and it looks like a working feature,
    // because messages are being stored.
    //
    // Worse, the mode was order-dependent: sip_trace() with no argument picks
    // transaction mode only if `msg->flags & trace_flag` is already set, and
    // the template called sip_trace() BEFORE setflag(FLT_CAPTURE). Stating the
    // mode explicitly removes the dependency on line order entirely.
    const cfg = fs.readFileSync(path.join(SRC, 'config/ims-templates', stack, rel), 'utf-8');
    expect(cfg).toMatch(/sip_trace_mode\("t"\);/);
    // No bare sip_trace() anywhere -- that is the call that silently means
    // "message mode" unless a flag happens to have been set first.
    expect(cfg).not.toMatch(/\bsip_trace\(\)\s*;/);
    // Belt and braces: the flag still precedes the trace call, so even the
    // implicit path would choose transaction mode.
    const flag = cfg.indexOf('setflag(FLT_CAPTURE);');
    const trace = cfg.indexOf('sip_trace_mode("t");');
    expect(flag).toBeGreaterThan(-1);
    expect(trace).toBeGreaterThan(flag);
  });

  it('lists calls, not every SIP dialog, unless explicitly asked for all', () => {
    // Measured on this deployment the day the flow view shipped: 187 captured
    // dialogs, of which 1 was a call -- 184 were P-CSCF->I-CSCF OPTIONS
    // keepalives and 2 were CANCEL fragments. Defaulting to the unfiltered
    // list puts the one thing the page is open for on page 8.
    const store = fs.readFileSync(
      path.join(SRC, 'application/use-cases/sip-trace/sip-trace-store.ts'), 'utf-8');
    expect(store).toMatch(/if \(\(f\.kind \?\? 'calls'\) === 'calls'\) pipeline\.push\(\{ \$match: \{ methods: 'INVITE' \} \}\)/);

    // After $group, not before: matching INVITE on raw messages would return a
    // dialog holding only its INVITE, losing the replies, ACK and BYE.
    const group = store.indexOf('$group');
    const kindMatch = store.indexOf("(f.kind ?? 'calls') === 'calls'");
    expect(group).toBeGreaterThan(-1);
    expect(kindMatch).toBeGreaterThan(group);

    // Only an explicit 'all' widens it, so a caller that never considered the
    // question still gets the useful view.
    const ctl = fs.readFileSync(path.join(SRC, 'interfaces/rest/sip-trace-controller.ts'), 'utf-8');
    expect(ctl).toMatch(/kind: q\.kind === 'all' \? 'all' : 'calls'/);
  });

  it('every scscf include write still preserves the three pre-existing toggles', () => {
    // Guards the reverse mistake too: adding tracing must not have dropped
    // what the existing setters were careful to preserve.
    for (const c of callArgs(IMS_LINES, 'scscfIncludeForStack')) {
      // A call through the shared builder inherits all three; the test above
      // asserts the builder really sets them.
      if (c.includes('scscfParamsFromState')) continue;
      expect(c).toMatch(/cdrAccounting:/);
      expect(c).toMatch(/voiceCharging:/);
      expect(c).toMatch(/blockImsSms:|routeSmsToVectorcore:/);
    }
  });

  it('falls back to the old define meaning against a template that predates CAPTURE_TRACE_ON', () => {
    // An old template reads CAPTURE_NODE itself as "trace" (it hardcodes
    // trace_on 1), so emitting it while tracing is off would start a capture
    // nobody asked for at that CSCF's next restart, with the UI still
    // reporting tracing off.
    const fn = IMS_CODE.slice(
      IMS_CODE.indexOf('function templateHandlesCaptureTraceOn'),
      IMS_CODE.indexOf('export function pcscfIncludeCfg'),
    );
    expect(fn).toMatch(/includes\('CAPTURE_TRACE_ON'\)/);
    // a missing file is a fresh install, where Configure is about to write the
    // current template -- it must not be read as "old template"
    expect(fn).toMatch(/catch \{\s*return true;/);
    expect(fn).toMatch(/if \(!traceOn && !templateHandlesCaptureTraceOn\(instance\)\) return '';/);
  });

  it('Configure deploys the static templates BEFORE generating the includes', () => {
    // The includes are written to match what the deployed template
    // understands, so reading the outgoing template and then replacing it
    // leaves the two disagreeing until the next Configure.
    //
    // Deliberately against the RAW source, not IMS_CODE: code() strips block
    // comments with a non-greedy /*...*/ and this file has more `*/` than
    // `/*` (several live inside string literals and regexes), so the stripped
    // copy loses whole regions -- including this loop. The two strings matched
    // below are statements, which cannot appear in a comment.
    const cfgStart = IMS.indexOf('export async function configureIms');
    expect(cfgStart).toBeGreaterThan(-1);
    const body = IMS.slice(cfgStart);
    const deploy = body.indexOf('for (const entry of imsStaticTemplates(stack)) {');
    const include = body.indexOf('pcscfIncludeForStack(stack, {');
    expect(deploy).toBeGreaterThan(-1);
    expect(include).toBeGreaterThan(-1);
    expect(deploy).toBeLessThan(include);
  });

  it('the capture define is driven off CAPTURE_PORTS, not a second hardcoded list', () => {
    // A duplicated port list is how the config and the collector would drift
    // apart and silently mislabel every message's source instance.
    expect(IMS_CODE).toMatch(/import \{ CAPTURE_PORTS \} from '\.\.\/\.\.\/application\/use-cases\/sip-trace\/sip-trace-store'/);
    expect(IMS_CODE).toMatch(/CAPTURE_PORTS\[instance\]/);
    for (const port of Object.values(CAPTURE_PORTS)) {
      // the literal port numbers must NOT appear in ims-controller
      expect(IMS_CODE).not.toMatch(new RegExp(`sip:127\\.0\\.0\\.1:${port}`));
    }
  });

  it('binds the collector to loopback only', () => {
    // HEP is unauthenticated; a routable bind would let anything on the RAN
    // inject forged SIP into the operator's trace.
    expect(IMS_CODE).toMatch(/const HEP_COLLECTOR_BIND = '127\.0\.0\.1'/);
  });

  it('Configure preserves an explicit opt-out instead of silently re-enabling', () => {
    // Polarity matters: `=== false`, so only a deliberate "off" survives a
    // Configure. Matching on `=== true` would pin a deployment that predates
    // the flag to off forever, which is the old default by another route.
    expect(IMS_CODE).toMatch(/prevSaved\?\.sipTracingEnabled === false\) sipTracingEnabled = false/);
  });

  it('Configure PERSISTS the tracing flag into the state file', () => {
    // The regression this exists for, and the reason the opt-out above was
    // self-defeating: Configure carried the old value into the generated
    // includes -- so the CSCFs really did come up with CAPTURE_TRACE_ON and
    // really were tracing -- and then omitted the key from the state file it
    // wrote. getSipTracingEnabled() therefore read false and the UI reported
    // tracing off while all three CSCFs filled the trace store, and the next
    // Configure saw no key at all. The sibling toggles were always persisted;
    // this one was not, and nothing covered it.
    const start = IMS_CODE.indexOf('fs.writeFileSync(HOST_IMS_STATE, JSON.stringify({');
    expect(start).toBeGreaterThan(-1);
    const payload = IMS_CODE.slice(start, IMS_CODE.indexOf('}, null, 2), \'utf-8\');', start));
    expect(payload).toMatch(/\bvoiceChargingEnabled,/);
    expect(payload).toMatch(/\bcdrAccountingEnabled,/);
    expect(payload).toMatch(/\bsipTracingEnabled,/);
  });

  it('Configure comes up tracing, because enabling costs no restart', () => {
    // Reversed deliberately on 2026-10-19, on the operator's instruction.
    //
    // This previously asserted `= false`, on the reasoning that "Configure
    // makes capture available; it does not begin duplicating every SIP
    // message on an operator's behalf." The privacy/storage half of that is
    // real, but it was weighed against a restart cost that does not exist:
    // siptrace is loaded unconditionally and the toggle is a pure RPC
    // (pinned by the restart test below, and verified live -- all three CSCFs
    // went Disabled -> Enabled with HEP arriving in seconds and their
    // ActiveEnterTimestamps unchanged). Defaulting off therefore bought no
    // restart saving at all, and cost the operator a capture that is empty
    // the first time they look at a real call.
    //
    // The storage half is answered separately by keepalive suppression, which
    // removed 68% of what always-on used to store.
    expect(IMS_CODE).toMatch(/let sipTracingEnabled = true;/);
  });

  it('neither direction of the toggle restarts anything', () => {
    // The entire reason siptrace is loaded unconditionally. A restart here
    // would drop every registered UE's IPsec SA (CLAUDE.md gotcha) as the
    // price of starting a capture.
    const fnStart = IMS_CODE.indexOf('export async function setSipTracingEnabled');
    expect(fnStart).toBeGreaterThan(-1);
    const body = IMS_CODE.slice(fnStart, IMS_CODE.indexOf('export function getSipTracingEnabled'));
    expect(body).toMatch(/siptraceRpc\(inst\.ctl, 'off'\)/);
    expect(body).toMatch(/siptraceRpc\(inst\.ctl, 'on'\)/);
    expect(body).not.toMatch(/systemctl/);
    expect(body).not.toMatch(/restart/);
  });

  it('an instance with no module loaded is reported, not restarted', () => {
    const body = IMS_CODE.slice(
      IMS_CODE.indexOf('export async function setSipTracingEnabled'),
      IMS_CODE.indexOf('export function getSipTracingEnabled'),
    );
    expect(body).toMatch(/needsConfigure = true/);
    expect(body).toMatch(/action: 'not-loaded'/);
  });

  it('SIP_TRACE_INSTANCES carries no systemd unit names', () => {
    // Nothing needs them any more, and having them to hand is how a restart
    // path quietly grows back.
    const list = IMS_CODE.slice(
      IMS_CODE.indexOf('const SIP_TRACE_INSTANCES'),
      IMS_CODE.indexOf('export interface SipTracingApplyReport'),
    );
    expect(list).not.toMatch(/kamailio-(pcscf|icscf|scscf)/);
  });

  it('treats a kamcmd "command not found" body as a failed probe, not a success', () => {
    // Found live: kamcmd prints `error: 500 - command siptrace.status not found`
    // on STDOUT and exits 0 when the module is not loaded. Trusting the exit
    // code reported the module as loaded, which made the enable path skip the
    // restart that loads it -- tracing would silently never start.
    const fn = IMS_CODE.slice(
      IMS_CODE.indexOf('async function siptraceRpc'),
      IMS_CODE.indexOf('function writeCscfIncludes'),
    );
    expect(fn).toMatch(/\/\^error:\/i\.test\(raw\)/);
    expect(fn).toMatch(/not found\/i\.test\(raw\)/);
    expect(fn).toMatch(/return \{ ok: false/);
    // nsenter() resolves to { stdout, stderr }; String()-ing it yields
    // "[object Object]" and the checks above can then never match. Assert the
    // fields are read explicitly.
    expect(fn).toMatch(/res\?\.stdout/);
    expect(fn).toMatch(/res\?\.stderr/);
    expect(fn).not.toMatch(/String\(\(await nsenter/);
  });

  it('covers all three CSCFs', () => {
    const list = IMS_CODE.slice(IMS_CODE.indexOf('const SIP_TRACE_INSTANCES'));
    for (const r of ['scscf', 'icscf', 'pcscf']) {
      expect(list).toContain(`role: '${r}' as const`);
    }
  });
});
