# Lane report — editing (#13, #20)

Date: 2026-12-10
Branch: `verify/board-editing`
Worktree: `/home/lance/orca/workspaces/troparanking/verify-editing`
Commit: see the commit that adds this report.

## Delivered

- `e2e/board-editing.spec.ts` — six running browser scenarios against the real
  local Supabase stack, plus one `test.fixme` for a server-level #20 gap (below).
- `e2e/support/editing.ts` — lane-local fixtures/helpers. It imports the shared
  support modules but does not edit `e2e/support/index.ts`.
- `docs/agents/reports/editing.md` — this report.

No production code or shared file (`BoardContext.tsx`, `README.md`, `SPEC.md`,
`docs/ARCHITECTURE.md`, `docs/TESTING.md`, `playwright.config.ts`, `package.json`)
was changed.

## Coverage

1. Tier lifecycle: add, rename + relabel, recolour, move up/down, delete; the
   friend in the deleted tier returns to Not ranked; activity shows
   `tier_added`, `tier_renamed`, `tier_recolored`, `tier_deleted`; deleting a
   tier disables both undo and redo and a keyboard undo cannot restore a broken
   state; state persists across reload.
2. Friend edits: name and description persist across reload; removal removes
   the row; the image path is queued in `storage_cleanup_queue`; the object is
   still in Storage; the browser sends no Storage DELETE.
3. Delete retry: a committed delete whose response is lost is retried, succeeds
   idempotently, logs one `friend_removed`, and queues the image once with no
   false permission/not-found toast.
4. Stale role: an editor whose client did not receive the demotion attempts a
   delete; Postgres rejects it, the UI shows the not-found/permission error, the
   row and signed image stay, and no cleanup row is created. Restoring the role
   and retrying succeeds.
5. History/bulk: randomize unranked → undo → redo, toolbar and `Ctrl+Z` /
   `Ctrl+Shift+Z`, clear rankings → undo, reload persistence, and exactly seven
   `layout_applied` rows for seven layout calls.
6. #20 semantics: forged `p_action` / `p_meta` values become one server-derived
   `layout_applied` (`{scope, count}`); `member_joined` and `tier_deleted` are
   not written; replaying one request id logs once; a real tier reorder retried
   with one request id logs one `layout_applied`; the panel says it is a cosmetic
   feed, not an audit log.

## Commands and results

| Command | Result |
|---|---|
| `npm install` | pass (up to date; 176 packages) |
| `npm run typecheck` | pass |
| `npm run typecheck:e2e` | pass |
| `npm run build` | pass (`vite build`, 2063 modules) |
| `E2E_PORT=5175 flock /home/lance/.tmp/ranked-e2e.lock -c 'npm run test:e2e -- --workers=1 --project=desktop-chromium e2e/board-editing.spec.ts'` | **6 passed, 1 skipped, 0 failed** (41.6s) |

The canonical command from the brief was tried first. It failed before running
any test because `127.0.0.1:5173` (and `:5174`) are occupied by long-running
Vite dev servers in `/home/lance/Codes/troparanking` and the `demo` worktree.
The lane run therefore used a free port through the same runner and lock. No
process belonging to another workspace was stopped.

## Defects found

### D1 — `reorder_tiers` logs activity for a no-op order (#20)

`supabase/migrations/20261210000013_quotas.sql` (also migration 12) updates the
positions and then calls `log_activity(..., 'layout_applied', ...)` without
checking whether `p_order` differs from the current order. Calling the public
RPC with the current order adds one `layout_applied` row.

Impact: low for the product today. `BoardContext.moveTier` returns before the
RPC when the target index is out of range, and the UI disables Move up/down at
the boundaries, so the editor cannot issue a no-op reorder. It is still a
server-contract gap against the #20 acceptance text.

Minimal repro (owner JWT, a board with six default tiers):

```sql
select array_agg(id order by position, id) from public.tiers where board_id = :board
  into current_order;
select public.apply_friend_layout(:board, '[]'::jsonb, null, '{}'::jsonb, gen_random_uuid()); -- no activity
select count(*) from public.board_activity where board_id = :board and action = 'layout_applied';
select public.reorder_tiers(:board, current_order, current_order, gen_random_uuid());
select count(*) from public.board_activity where board_id = :board and action = 'layout_applied'; -- +1
```

Suggested fix (code lane / migration owner):

```sql
if v_current is distinct from p_order then
  update public.tiers t set "position" = o.ord
    from unnest(p_order) with ordinality as o (id, ord)
   where t.id = o.id and t.board_id = p_board;

  perform public.log_activity(p_board, 'layout_applied', jsonb_build_object(
    'scope', 'tiers',
    'count', coalesce(array_length(p_order, 1), 0)
  ));
end if;
```

The spec keeps the expected assertion as `test.fixme('a no-op tier reorder logs
nothing')` with a comment pointing at this section. Remove the marker once the
guard lands.

### D2 — test-harness note, not a product defect

`storage_cleanup_queue` is intentionally unreadable by every client role,
including `service_role`; only `claim_storage_cleanup`/`complete_storage_cleanup`
are granted. The lane helper therefore inspects pending rows through
`claim_storage_cleanup(200)` and filters by object path. This claims rows
(`claimed_at`, `attempts`) but does not process them; no worker runs in the
local E2E stack.

## Follow-ups

- File/assign the D1 fix to the migration owner (one conditional around the
  update + log in `reorder_tiers`), then delete the `test.fixme` marker and
  re-run the spec.
- No BoardContext change is needed for this lane.
- Undo/redo assertions are self-contained; they do not import or depend on
  `e2e/concurrency.spec.ts` (#8).

## Proposed #16 doc text

Add to the “Verified by actually running it” table in `docs/TESTING.md`:

```markdown
| Board editing E2E (2026-12-10) | `e2e/board-editing.spec.ts` on the local stack (desktop Chromium, `--workers=1`, serialized with `flock`): tier add/rename/recolour/reorder/delete with friends returning to Not ranked; tier delete clears undo/redo; friend name/description persistence; stale-role delete leaves the row and image and queues nothing; retried committed delete succeeds once; removal queues the image with no browser Storage DELETE; randomize/clear and toolbar + keyboard undo/redo persist; layout parameters cannot forge `member_joined`/`tier_deleted`; one server-derived `layout_applied` per layout and one on a request-id retry; the feed labels itself cosmetic. 6 passed, 1 skipped (server no-op reorder gap below). |
```

Add under “Not verified” (or a short “Known gaps” note):

```markdown
- `reorder_tiers` still writes one `layout_applied` when `p_order` equals the
  current order. The editor UI never sends that call (boundary moves are
  disabled), so users do not see it; `e2e/board-editing.spec.ts` keeps the
  expected no-op assertion as `test.fixme` until the server guard is added.
```

README and `docs/ARCHITECTURE.md` already describe the feed as cosmetic and
already name `layout_applied`; no correction is needed there for this lane. If
#16 wants one sentence about the user-visible rule, use:

```markdown
A layout action produces one generic `layout_applied` entry, never one entry per
moved card; retries with the same request id do not add another. A no-op layout
or tier reorder should add nothing.
```
