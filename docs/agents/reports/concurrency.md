# Lane report — concurrency (#8, D7)

Status: **reported** — implementation verified; two client defects found in the
undo path and left as `test.fixme` for the code lane.

- Worktree: `/home/lance/orca/workspaces/troparanking/verify-concurrency`
- Branch: `verify/board-concurrency`
- Base commit: `489fcd9` (`docs(agents): add parallel rollout plan and serial E2E queue`)
- Issue: #8 — “Add boards.version, locked respacing, and conflict-safe undo (D7)”

## What changed

- `e2e/concurrency.spec.ts` — 12 real-stack scenarios: 10 run and pass, 2 are
  `test.fixme` markers for the client defects D3/D4 below.
- `e2e/support/concurrency.ts` — lane-local fixtures/helpers: two guest editors
  on one board, raw versioned PostgREST PATCHes with each browser's JWT, the
  real `respace_tier`/`reorder_tiers` RPCs, mouse drags (including into a tight
  fractional gap), offline-request detection, and calls into the app's own
  `src/lib/api.ts` for the lost-response retry path.
- `docs/agents/reports/concurrency.md` — this report.

No application code, migration, shared E2E helper, Config, or doc outside
`docs/agents/reports/` was changed. In particular `src/hooks/BoardContext.tsx`
was only read.

## Coverage against the #8 brief

1. **Same friend, stale save.** Both clients open FriendDialog; A saves a new
   name, B's save is rejected with the conflict toast; B can click “Load their
   version” and sees A's value; the stored row keeps A's name and version.
2. **Title/subtitle, stale save.** The editor is held on an old board version
   (offline), the owner commits title + subtitle, then the editor's retry
   reaches the server with the stale expected version. The conflict toast is
   shown, neither editor value is stored, and A's title/subtitle survive reload.
3. **Two clients move different cards.** Owner drags one card to S, editor
   drags another to A; both row writes (and both moves after reload) survive.
4. **Failed/offline move then remote move.** The editor's offline move retries,
   errors, and rolls back; the owner then ranks the card in D. Reconnecting
   resyncs to D and a reload stays in D — the stale card is not restored. The
   save indicator stays “Not saved” on this branch because the code lane's D2
   resync fix (`9eb1914`) is not in `489fcd9`; the row state is correct, and D2
   is already merged on `integration/parallel-hardening`.
5. **Move concurrent with auto-respacing.** The tier has three cards at
   positions `1`, `1.0001`, `1.0002`, so inserting between the first two trips
   `gapTooSmall` and the client calls `respace_tier` (the spec waits for the
   real `/rpc/respace_tier` response). Concurrently the owner moves the third
   card out of that container. Both intents survive: the inserted card is
   second in S, the moved-out card is unranked at its explicit position, and the
   remaining S positions are re-spaced (gaps > `MIN_GAP`).
6. **Tier reorder stale precondition.** The editor is held on the old tier
   order, the owner reverses the order, and the editor's retried `Move up`
   is rejected with `tier_order_conflict` and the toast “Someone else reordered
   the tiers. Refresh and try again.”; the UI reloads to the owner's order.
   A direct stale `reorder_tiers` call is also rejected and positions are
   unchanged.
7. **Undo/redo happy path.** A tier label edit undoes back to `SOLID` and redoes
   to the edited label; both toolbar buttons transition correctly.
8. **Stale undo (offline race).** After a remote tier edit, a failed online
   retry of the undo is rejected with “Someone else changed this tier. Your edit
   was not applied.”, and the remote label/version survive.
9. **Lost-response retry.** Calling the app's real `api.updateBoard` and
   `api.updateFriendRow` twice with the same values and the old expected version
   returns success both times (the second replays as “our values are already
   there”); a genuinely different value with the same stale version still
   raises `conflict`.
10. **`boards.version` semantics.** A no-op PATCH does not bump; title,
    description, and settings each bump by one; moving a card does not bump;
    an `updated_at`-only update through the service role leaves the version
    unchanged but keeps `updated_at` fresh.

## Validation

Run from the lane worktree:

| Command | Result |
| --- | --- |
| `npm install` | pass (`added 175 packages`; `esbuild` postinstall is blocked by the local npm policy but `vite build` works) |
| `npm run typecheck` | pass |
| `npm run typecheck:e2e` | pass |
| `npm run build` | pass (`✓ 2063 modules transformed`, `✓ built in 4.02s`) |
| `npm run test:sql` | pass (`== all SQL checks passed on postgres:16-alpine`) |
| `flock -w 1800 /home/lance/.tmp/ranked-e2e.lock bash -c 'PORT=5393; … E2E_PORT=$PORT npm run test:e2e -- --workers=1 --project=desktop-chromium e2e/concurrency.spec.ts'` | **10 passed, 2 skipped, 0 failed** (50.6s) |

`E2E_PORT` was chosen from 5393 upward because 5173/5174/5176/5273 were held by
other lanes' dev servers. The lock was acquired with `flock -w`; no Playwright
run happened outside it and `supabase stop` was never run.

The two skipped tests were also run once with the `fixme` markers removed to
capture the failures below: **2 failed**, at the assertions quoted in D3/D4.

## Defects found

### D3 — a stale undo overwrites a newer remote tier edit instead of conflicting

`BoardContext.updateTier` records an undo closure that reads
`latest = stateRef.current.tiers.find(...)` at undo time and sends
`api.updateTier(id, before, latest.version)` (`src/hooks/BoardContext.tsx:452-459`).
After a remote edit, `latest.version` is the *remote* version, so the undo is
accepted and rewrites the remote label. This contradicts #8 acceptance:
“Undo/redo is version-checked; … it cannot overwrite a newer remote edit.”

Minimal repro (both clients online, real local stack):

1. Editor opens the B tier, changes the label to `FIRST`, saves.
2. Owner PATCHes the same tier `{label: 'REMOTE'}` with the post-edit version.
3. Wait until the editor renders `B tier REMOTE` (Realtime delivered).
4. Click the editor's Undo button.

Expected: a conflict toast and `REMOTE` remains. Observed on `489fcd9`:
no toast, the B row becomes `SOLID`, Undo becomes disabled, Redo becomes
enabled. The committed test is
`test.fixme('undo after a remote tier edit is rejected (D3: …)')`; the failing
assertion is the conflict-toast `toBeVisible()`.

Suggested fix: capture the version produced by the original edit in the history
entry (or the version read for the undo) and use that as the expected version,
not `stateRef.current`; surface the conflict through `fail`. Redo has the same
code path and the same bug.

### D4 — a failed undo consumes the history entry

`BoardContext.undo` does `const e = undoStack.current.pop()` before awaiting
`e.undo()` and never puts `e` back on failure (`src/hooks/BoardContext.tsx:582-588`).
After a rejected stale undo, the toolbar is disabled and the entry is gone.

Minimal repro:

1. Editor edits the B tier label and saves (one history entry).
2. Editor goes offline; owner edits the same tier (newer version).
3. Editor clicks Undo (first fetch fails), then goes online; the retry is
   rejected with the conflict toast.
4. The Undo button is now disabled.

Expected: the failed entry is retained (Undo enabled). Observed on `489fcd9`:
`Received: disabled` at `expect(toolbar.undo(page)).toBeEnabled()`. The
committed test is `test.fixme('a failed undo keeps its history entry (D4: …)')`.

Suggested fix: only pop on success, or push the entry back in the `catch`.
`redo` has the symmetric issue.

### Observation — optimistic rollback can force-restore a newer row

`rawMove`/`rawLayout` still `dispatch({ ..., force: true })` the pre-write
snapshot on failure (`src/hooks/BoardContext.tsx:223-225, 245-247`), while
`useBoardRealtime` deliberately skips UPDATE events for friends with a pending
write (`src/hooks/useBoardRealtime.ts:88-91`). If a remote move arrives inside
that pending window, the skipped event plus the forced rollback can leave the
stale card locally until a resync. This is the remaining half of “a failed
optimistic write does not force-revert a newer confirmed remote row.” It was
not reproduced deterministically without intercepting requests, so no failing
test is committed. A version/`updated_at` comparison before the forced rollback
(or applying the rollback without `force`) would close it; the code lane owns
the file.

### Observation — `updateBoard` still has the artificial `updated_at` arithmetic

The #8 text asks to remove it, but `updateBoard` still dispatches
`updated_at: Date.parse(cur.updated_at) + 1` optimistically and `+ 2` on
failure (`src/hooks/BoardContext.tsx:518, 524`). Our conflict/reload scenarios
pass because server timestamps are newer than those offsets, but the hack is
still present. Assign to the code lane if #8 is to be closed literally.

## Follow-ups

- Code lane: fix D3 (store the version in the history entry; send the recorded
  expectation, surface the conflict) and D4 (retain the entry on failure), then
  remove the two `test.fixme` markers in `e2e/concurrency.spec.ts` and re-run
  it. D3/D4 are still present on `integration/parallel-hardening`.
- Code lane: review the forced rollback in `rawMove`/`rawLayout` (observation
  above) and remove the `updated_at` arithmetic.
- Coordinator: after the merge, run the serial queue
  (`./scripts/e2e-queue.sh concurrency`) on the integration branch; this spec
  is independent of the other lane specs and uses no shared helper changes.
- D2 is already fixed on the code lane (`9eb1914`). If the concurrency branch is
  merged after the code lane, the “Not saved → reconnect” indicator assertion
  can be re-enabled in test 4; it is intentionally not asserted here.

## Proposed #16 doc text

Add a concurrency subsection to `docs/TESTING.md` (the existing file already
describes the local stack and the serialized E2E queue):

```markdown
## Board concurrency matrix

`boards.version` is an optimistic-concurrency token on board metadata
(name/title/description/settings). It increments on a real metadata change and
stays put on a no-op or `updated_at`-only update. A versioned board/friend PATCH
that affects zero rows re-reads the row: matching values mean a lost-response
retry succeeded, anything else is surfaced as a conflict.

| Race | Expected behaviour | Covered by |
| --- | --- | --- |
| A and B edit one friend | one save wins; the stale save is rejected and can reload the winner | `e2e/concurrency.spec.ts › a stale friend save…` |
| A and B edit title/subtitle | stale board metadata is rejected; the winner survives reload | `… stale title and subtitle saves…` |
| A and B move different cards | both moves persist | `… two editors moving different cards…` |
| failed/offline move then remote move | reconnect resyncs to the remote row; the stale card is not restored | `… a failed offline move followed by a remote move…` |
| move concurrent with respacing | `respace_tier` locks the container; both the insert and the concurrent move survive | `… a move concurrent with auto-respacing…` |
| tier reorder with a stale precondition | `tier_order_conflict` is rejected and surfaced; the winner's order remains | `… a tier reorder with a stale precondition…` |
| stale tier undo | rejected and surfaced; it must not overwrite a newer remote edit | `… a stale undo is rejected…` (the online variant is currently `test.fixme` — D3) |
| failed undo | keeps its history entry | `test.fixme` until D4 is fixed |
| lost-response retry | same values + old expected version succeed; different values conflict | `… a retried versioned write…` |
| board version bumps | only name/title/description/settings changes bump it | `… boards.version bumps only when visible metadata changes` |

Undo/redo headroom is bounded at 50 entries. Moves remain last-writer-wins per
card (two clients moving the *same* card is not a conflict); board metadata and
tier edits are the version-checked operations.
```

If #16 prefers a single sentence in the E2E table instead of a subsection:

```markdown
| Board concurrency E2E (2026-12-10) | `e2e/concurrency.spec.ts` on the local stack (`--workers=1`, serialized with `flock`): stale friend/board/tier writes rejected with reloadable conflicts; independent card moves both persist; offline move + remote move resync; move vs locked respace; stale tier-reorder precondition; versioned-write lost-response retry; `boards.version` bumps only on metadata changes. 10 passed, 2 skipped (D3/D4 undo defects). |
```

Do **not** mark #8 verified in #16 until D3/D4 are fixed and the two `fixme`
markers are removed; everything else in the #8 acceptance list is covered by
running code.
