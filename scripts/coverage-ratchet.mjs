#!/usr/bin/env node
// Coverage ratchet: a one-way floor on test coverage, PER FILE, PER WORKSPACE.
//
// Sibling of lint-ratchet.mjs, and takes a workspace argument the same way it
// does: `coverage-ratchet.mjs <frontend|backend> [--update]`. The two
// workspaces share this file and one baseline, with a block each, exactly as
// lint-baseline.json carries one block per workspace.
//
// There is deliberately NO default workspace. Defaulting would mean a typo, or
// a caller that forgot the argument, silently measures the other workspace --
// and since each workspace's report lives at its own path, that reads as
// "nothing lost" and PASSES while checking the wrong tree.
//
// Why per file rather than a global percentage. The honest starting number is
// about 0.08%, and the goal is 100%, so the gate has to survive a long climb.
// A global-percentage floor fails that: adding one new page drops the
// percentage, so a commit that touches no tested code at all goes red, and the
// only way out is to re-baseline — which trains everyone to re-baseline, and a
// floor that is routinely lowered is not a floor. Ratcheting each file's own
// covered-statement count instead means a new file starts at zero and blocks
// nothing, while a file that has been covered can never quietly lose it.
//
// The baseline therefore records only what has been WON. A file with no
// coverage has no entry, because there is nothing to protect; it gains one the
// first time a test reaches it. At 0.04% the file is nearly empty, and it
// grows into the real record of the climb.
//
// A FLOOR IS MEASURED WHERE IT IS ENFORCED. Coverage is not identical across
// environments: several backend tests mock `fs` for their own target path
// while delegating every other path to the real one, so code under test that
// probes /proc/1/root/... branches differently on a host running a live
// Open5GS deployment than on a bare CI runner. The tests pass either way --
// only which statements execute differs. Measured when this gate was added:
// 9,340 covered backend statements here against 9,321 on CI, over six files,
// with no file higher on CI. So the backend floor carries the CI figures and a
// local run reports those six as "gained", which passes. Baselining the local
// number instead makes CI fail on a tree nobody changed, which is why the
// "gained" message below says not to raise a file you did not touch.
//
//   cd frontend && npm run -s test:coverage && node ../scripts/coverage-ratchet.mjs frontend
//   cd backend  && npm run -s test:coverage && node ../scripts/coverage-ratchet.mjs backend
//
// `--update` rewrites that workspace's block instead of checking it.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BASELINE = join(ROOT, 'coverage-baseline.json');

const WORKSPACES = ['frontend', 'backend'];
const args = process.argv.slice(2);
const update = args.includes('--update');
const workspace = args.find((a) => !a.startsWith('--'));

if (!workspace || !WORKSPACES.includes(workspace)) {
  console.error('usage: coverage-ratchet.mjs <frontend|backend> [--update]');
  process.exit(2);
}

const SUMMARY = join(ROOT, workspace, 'coverage', 'coverage-summary.json');
// Each workspace produces coverage through its own runner, so the command to
// re-make a missing report differs. Naming the wrong one sends a reader to a
// command that cannot produce the file they are missing.
const COVERAGE_CMD = `cd ${workspace} && npm run -s test:coverage`;

if (!existsSync(SUMMARY)) {
  // The same discipline as lint-ratchet's "no JSON on stdin": a missing
  // report means the coverage run did not happen or did not finish, and
  // reporting that as a pass — or, with --update, writing a baseline of
  // nothing — is worse than failing.
  console.error(`coverage: no ${relative(ROOT, SUMMARY)} — the coverage run did not produce a report.`);
  console.error(`Run \`${COVERAGE_CMD}\` first.`);
  process.exit(2);
}

let summary;
try {
  summary = JSON.parse(readFileSync(SUMMARY, 'utf-8'));
} catch {
  console.error(`coverage: ${relative(ROOT, SUMMARY)} is not valid JSON — the run probably crashed.`);
  process.exit(2);
}

const total = summary.total?.statements;
if (!total || typeof total.total !== 'number' || total.total === 0) {
  // Zero instrumented statements means the `include` glob matched nothing, or
  // the provider failed to load. Every file would then read as "lost no
  // coverage" and the ratchet would pass while measuring nothing.
  console.error('coverage: the report instruments 0 statements — nothing was measured. Refusing to report a pass.');
  process.exit(2);
}

/** Covered statements per file, keyed by path relative to the repo root. */
const covered = {};
const foreign = [];
for (const [abs, m] of Object.entries(summary)) {
  if (abs === 'total') continue;
  const rel = relative(ROOT, abs).split('\\').join('/');
  // A report whose paths are not under this checkout is a report of somebody
  // else's tree -- a stale copy, a different worktree, a container path. The
  // keys would then be `../../..` strings that match nothing in the baseline,
  // so every file would read as "lost no coverage" and the gate would pass
  // while comparing nothing. Found by running this script against a report
  // copied in from another directory, which is exactly how it would happen.
  if (rel.startsWith('..')) { foreign.push(abs); continue; }
  const n = m.statements?.covered ?? 0;
  if (n > 0) covered[rel] = n;
}
if (foreign.length) {
  console.error(`coverage: ${foreign.length} file(s) in the report are outside this checkout, ` +
    `starting with ${foreign[0]}.\nThe report does not describe this tree — re-run the ` +
    `coverage suite here rather than trusting it.`);
  process.exit(2);
}

// STATEMENTS and LINES only, deliberately -- for BOTH workspaces, though the
// reason is sharpest on the frontend. Measured on the frontend's first real
// run:
// 210 files in the report, 2 with any coverage, and v8 synthesises statement
// and line totals for a file it never loaded but NOT branch or function
// totals. So the report read `branches 17.62%` and `functions 11.37%` while
// the honest figure was 0.08% — those two percentages were coverage of the
// two loaded files, not of the frontend, and they will keep LOOKING high and
// drifting as the loaded set changes. Reporting them next to the real number
// would invite exactly the wrong conclusion.
//
// The backend runs jest with the BABEL provider, where branch and function
// totals are real rather than synthesised -- so this is a stricter rule than
// that workspace needs. It is kept uniform on purpose: one shape, one
// comparison, and no per-workspace exception for a future reader to have to
// hold in mind. (The backend is on babel because v8 was measured at 3,144s
// against babel's 634s there AND reported 97,967 lines against the real
// 31,359, since with ts-jest it instruments transpiled output.)
const shape = {
  files: Object.keys(covered).length,
  statements: total.covered,
  statementsTotal: total.total,
  pct: {
    statements: summary.total.statements?.pct ?? 0,
    lines: summary.total.lines?.pct ?? 0,
  },
};

if (update) {
  const next = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, 'utf-8')) : {};
  next._comment = [
    'Per-file covered-STATEMENT counts, one block per workspace. A one-way',
    'floor: a file listed here may not come back with fewer covered statements',
    'than it has now. A file absent from `perFile` has no coverage to protect',
    'and is free to stay that way, so adding an untested file never fails this',
    'gate.',
    '',
    'Written by scripts/coverage-ratchet.mjs <workspace> --update, which',
    'rewrites only that workspace\'s block. Each `total` is reporting only —',
    'the gate is `perFile`.',
    '',
    'Only statements and lines are reported. v8 synthesises those totals for a',
    'file it never loaded, but not branch or function totals, so a branches or',
    'functions percentage here would describe only the files the suite happens',
    'to load. On the first run that read 17.62% branches against 0.08%',
    'statements, which is a number that can only mislead.',
  ];
  next.measuredAt = new Date().toISOString().slice(0, 10);
  next[workspace] = {
    total: shape,
    perFile: Object.fromEntries(Object.entries(covered).sort(([a], [b]) => a.localeCompare(b))),
  };
  writeFileSync(BASELINE, JSON.stringify(next, null, 2) + '\n');
  console.log(`coverage[${workspace}]: baseline updated -> ${shape.files} covered file(s), ` +
    `${shape.statements}/${shape.statementsTotal} statements (${shape.pct.statements}%)`);
  process.exit(0);
}

if (!existsSync(BASELINE)) {
  console.error('coverage: no baseline recorded. Run with --update to set one.');
  process.exit(2);
}
const baseline = JSON.parse(readFileSync(BASELINE, 'utf-8'));
const block = baseline[workspace];
// A workspace with no block has nothing to compare against. Treating that as
// an empty floor would PASS -- and pass loudest exactly when someone has just
// added a workspace, or renamed one, and most needs to be told. The frontend
// block also moved here from the top level, so a stale baseline in that older
// shape must fail rather than silently protect nothing.
if (!block?.perFile) {
  console.error(`coverage[${workspace}]: no baseline block for this workspace in ` +
    `${relative(ROOT, BASELINE)}.\nRun \`${COVERAGE_CMD}\` then ` +
    `\`node scripts/coverage-ratchet.mjs ${workspace} --update\` to set one.`);
  process.exit(2);
}
const prev = block.perFile;

const label = `coverage[${workspace}]: ${shape.files} covered file(s), ` +
  `${shape.statements}/${shape.statementsTotal} statements (${shape.pct.statements}%) ` +
  `— baseline ${block.total?.files ?? '?'} file(s), ${block.total?.statements ?? '?'} statements`;

const lost = [];
for (const [file, was] of Object.entries(prev)) {
  const now = covered[file];
  if (now === undefined) {
    // Deleted or renamed files are a legitimate reason for an entry to
    // vanish, and this gate cannot tell that from a test being removed. Say
    // which it looks like rather than guessing.
    lost.push(`  ${file}: ${was} -> absent (file deleted or renamed? re-run with --update if so)`);
  } else if (now < was) {
    lost.push(`  ${file}: ${was} -> ${now} covered statements`);
  }
}

if (lost.length) {
  console.error(`${label}\nFAIL: ${lost.length} file(s) lost coverage:\n${lost.join('\n')}\n` +
    'Restore the coverage, or — if a file was deliberately deleted or renamed — ' +
    're-run with --update and say why in the commit message.');
  process.exit(1);
}

const gained = Object.entries(covered).filter(([f, n]) => (prev[f] ?? 0) < n).length;
if (gained) {
  console.log(`${label}\n${gained} file(s) gained coverage. Raise the floor in the same commit:\n` +
    `  ${COVERAGE_CMD} && node ../scripts/coverage-ratchet.mjs ${workspace} --update\n` +
    'If a file you did not touch reads as gained, do NOT raise it from a local\n' +
    'run: coverage is environment-dependent where a test mocks fs for its own\n' +
    'path but delegates others to the real one, so a host with a live Open5GS\n' +
    'deployment covers MORE than CI and a locally-raised floor fails there on a\n' +
    'tree nobody changed. The floor belongs at the CI figure — see\n' +
    'coverage-baseline.json\'s own comment.');
  process.exit(0);
}

console.log(`${label}\nUnchanged.`);
