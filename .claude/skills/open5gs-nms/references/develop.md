# Changing this repository

- Read `CLAUDE.md` (architecture, the 21 patterns, UI rules) before editing.
- Backend: Node/Express/TypeScript, layered `domain/application/infrastructure/interfaces`.
  Host actions go through `IHostExecutor` / `nsenter`; a recurring poller must
  use `safeNsenter` (process-group kill on timeout).
- Frontend: React + Vite + Tailwind; `nms-*` theme tokens only, no `text-white`,
  no hex, accessible names, Escape closes modals, pages lazily imported.
- Tests: `cd backend && npx jest --maxWorkers=2 <files>` (the host may run a live
  core; never default workers). Typecheck tests via jest — `tsc -p backend`
  excludes `__tests__`. Frontend: vitest.
- Mutation-check a new regression test: break the fix, see it fail, restore.
- Before pushing: `scripts/verify.sh` (10 gates, ~15 min; run in background and
  wait on `pgrep -f '^bash scripts/verify.sh'`). Never `--update` the coverage
  baseline to clear "gained" files — the floor is measured on CI.
- Never change git state (checkout, rebase) while verify.sh runs.
- Commits: only when asked; no AI attribution / Co-Authored-By lines. Merge PRs
  with a merge commit; integrate community PRs with `git merge`, never a plain
  rebase.
- Don't commit runtime data: `mongo_docker/`, `hlr.db*`, `sms.db`,
  `backend/radio-backups/`, `.env`.
- Version: `backend/package.json`, `frontend/package.json` and the top of
  `CHANGELOG.md` move together.
- Deploying a change to a host: `git pull`, `docker compose build <svc>`,
  `docker compose up -d <svc>`, then verify on the host.
