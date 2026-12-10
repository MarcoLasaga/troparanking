## End-to-end tests: CI-only for agent work

Do **not** run Playwright/E2E on the development machine. Local Supabase plus the
browser suite is slow and serializes every lane, so browser coverage is deferred to
GitHub Actions.

Before reporting a task, run only the fast local checks:

```bash
npm run typecheck
npm run typecheck:e2e
npm run build        # plus `npm run test:sql` when migrations/SQL change
```

For browser coverage, use the `E2E` workflow (`.github/workflows/e2e.yml`), which boots
local Supabase and runs Playwright on the runner:

- With a PR: open a draft PR; the `pull_request` trigger runs the suite.
- Without a PR: push the branch, then
  `gh workflow run e2e.yml --ref <branch>`, find the run with
  `gh run list --workflow e2e.yml --branch <branch> --limit 1`, and watch it with
  `gh run watch <run-id>`.
- On failure: `gh run view <run-id> --log-failed` and download the
  `playwright-report`/`test-results` artifacts.
- Report the run URL and outcome. Do not reproduce a CI-only failure locally unless the
  user explicitly asks.

The local `test:e2e*` scripts and `scripts/e2e-queue.sh` remain available for manual
human debugging; they are not part of the agent loop.

## Agent skills

### Issue tracker

Issues and specs for this repo live as GitHub issues, managed with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` at the repo root plus `docs/adr/`. See `docs/agents/domain.md`.
