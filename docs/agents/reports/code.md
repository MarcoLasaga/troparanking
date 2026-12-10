# Lane report: code — #15, #11, #21

Branch: `lane/hardening-uploads-quotas`
Worktree: `/home/lance/orca/workspaces/troparanking/code-uploads-quotas`
Commit: _(filled in after commit — see final report)_

## Issues

- #15 — close storage cleanup bypasses (per-file upload failures + direct client deletes)
- #11 — bulk add cap 100, visible limit, overflow notice, retry idempotency
- #21 — finish quota enforcement and tests

## What changed

### #15 — storage cleanup bypasses

- `src/hooks/BoardContext.tsx`: the per-file upload catch now tracks the generated
  destination path and best-effort calls
  `api.requestStorageCleanup(boardId, [path])` when `prepareImage`/`uploadImage`
  fails after a path exists. The browser never deletes a Storage object.
- `supabase/migrations/20261210000014_storage_delete_policy.sql` (new): drops
  `ranked_images_delete`, so `authenticated`/`anon` cannot DELETE from
  `storage.objects` even for a board they can edit. The service role keeps
  `DELETE` (and bypasses RLS), so the cleanup worker is unaffected.
- `supabase/tests/storage_cleanup.sql`: adds the editor-direct-DELETE denial
  check, the failed-upload → pending `storage_cleanup_queue` row check, and the
  service-role claim + delete + completion check.
- `supabase/setup.sql` regenerated with `npm run setup:sql` (18 migrations).

### #11 — bulk cap 100

- `src/components/board/AddFriendsDialog.tsx`:
  - `MAX_BATCH = 100`;
  - the limit is visible in the dialog description and helper copy;
  - selecting more than the remaining room keeps the first N and shows a
    non-destructive inline notice (`data-testid="bulk-limit-notice"`) plus an
    info toast; nothing is silently dropped;
  - the row list is updated through a ref so a large `FileList` cannot race a
    stale state update.
- Server `add_friends` validation was already 100; no change needed.
- `e2e/bulk-add.spec.ts` (new): 61 accepted, 100 accepted, 101 limited to 100
  with notice, reload persistence, a dropped `add_friends` response retried with
  the same request id (checks the request ids match and no duplicates), a failed
  batch, and a failed individual upload. The failure cases compare the bucket
  listing with the worker queue and fail if any object is unqueued.

### #21 — quotas

- `supabase/migrations/20261210000013_quotas.sql`: `request_storage_cleanup`
  no longer calls `enforce_write_rate_limit()`. This closes a real orphan path:
  if the friend row write was the 61st write in the minute (or the batch failed
  for any reason), a rate-limited cleanup call would leave the uploaded object
  unqueued. Cleanup still requires `can_edit(board)`, validates every path
  against the board prefix, and the worker re-checks `friends.image_path`.
- `supabase/tests/quotas.sql` added coverage for:
  - the server-side 100-item `add_friends` cap (100 accepted, 101 rejected,
    nothing inserted);
  - a 100-friend bulk add consuming exactly one write slot;
  - a different user having an independent rate-limit bucket;
  - grandfather boards still deleting without reopening writes;
  - an over-quota grandfather board remaining readable and deletable, with its
    image queued for the worker;
  - a retried request id returning the original row, not duplicating, and not
    consuming a second write slot.
- Existing race coverage (two-session friend cap, tier cap, `SKIP LOCKED`
  claims) already exercised advisory locks; it still passes.

## Validation (final tree)

| Command | Result |
|---|---|
| `npm install` | up to date, 176 packages |
| `npm run typecheck` | pass (exit 0) |
| `npm run typecheck:e2e` | pass (exit 0) |
| `npm run build` | pass, 2063 modules transformed |
| `npm run test:sql` | all SQL checks passed on `postgres:16-alpine` |
| `PG_IMAGE=postgres:17-alpine npm run test:sql` | all SQL checks passed on `postgres:17-alpine` |
| E2E bulk add (locked) | **6 passed** (1.3m) |

E2E command used:

```bash
flock /home/lance/.tmp/ranked-e2e.lock -c \
  'E2E_PORT=5273 npm run test:e2e -- --workers=1 --project=desktop-chromium e2e/bulk-add.spec.ts'
```

**Port note:** the brief's exact command (without `E2E_PORT`) failed before any
test ran because `127.0.0.1:5173` was already held by another worktree's Vite
server (`/home/lance/Codes/troparanking`, pid 7111). It was not killed. The run
above uses `E2E_PORT=5273` with the same lock and the same spec/project. All six
tests then passed. Future lanes should expect the same collision; the
coordinator may want to standardise `E2E_PORT`.

Test cases in `e2e/bulk-add.spec.ts`:

1. 61 images accepted and persist after reload.
2. 100 images accepted (100 rows, 100 distinct names, 100 image paths, reload).
3. 101 images → notice “Only the first 100 were kept”, exactly 100 rows
   selected, 100 accepted, `bulk-101` absent, reload.
4. 100-image add: first `add_friends` response dropped after the server commit;
   retry reuses the same request id; 100 rows, 100 unique names/paths, no
   duplicates, no cleanup rows.
5. Failed batch (`add_friends` 500): 3 uploads, 0 friends, 3 pending cleanup
   rows, every bucket object has a queued path.
6. Failed individual upload (object written, response dropped on every retry):
   0 friends, 1 pending cleanup row, the written object is queued.

## Defects found / fixed

- `request_storage_cleanup` was rate-limited. A client whose row write failed
  *because* of the 60/min limiter could then fail to queue its already-uploaded
  files. Removed the limiter from the cleanup path (see migration 13 comment).
- `ranked_images_delete` still allowed editors to DELETE `storage.objects`
  directly, bypassing the queue's reference check. Dropped by migration 14.
- Per-file upload failures did not queue their path at all. Fixed in
  `BoardContext.addFriends`.

No defects were found in the existing cap/quota arithmetic, advisory locking,
grandfathering, or `SKIP LOCKED` claim logic; they passed on PG 16 and 17.

## Follow-ups

- #14 (hosted apply) must apply migrations 13 and 14 together; #14 also owns any
  hosted verification of the dropped Storage DELETE policy.
- The `cleanup-storage` worker treats a Storage `remove` of a never-written path
  according to the Storage API; if that ever returns an error for a missing
  object, cleanup rows for paths that failed before the object write could
  retry with backoff. Not observed locally; worth a hosted check in #14.
- `request_storage_cleanup` is intentionally outside the rate limiter. It only
  accepts editor-owned board-prefixed paths and dedupes pending rows. If abuse
  becomes a concern, add a separate, much larger cleanup-specific budget rather
  than sharing the 60-write window (which would reintroduce the orphan bug).
- Local E2E runs leave claimed `storage_cleanup_queue` rows behind because no
  worker runs in the local stack; `supabase db reset` clears them. Not a product
  issue.
- No shared files touched. `README.md`, `SPEC.md`, `docs/ARCHITECTURE.md`,
  `docs/TESTING.md`, `playwright.config.ts`, `package.json`, and
  `e2e/support/index.ts` are unchanged.

## Proposed doc text for #16

### README.md

In the storage section/table (near the current “The browser never deletes files
directly” sentence):

> Browser roles have no DELETE policy on `storage.objects`
> (`ranked_images_delete` is dropped). Image deletion happens only through the
> service-role `cleanup-storage` worker after it re-checks
> `friends.image_path`. When an individual upload fails after the object may have
> been written, the client calls `request_storage_cleanup` for that path; it
> never deletes the object itself.

In the limits section (after the 100-friends-per-bulk-add line):

> The bulk-add dialog accepts up to 100 pictures at a time. Selecting more keeps
> the first 100 and shows an inline notice; the server rejects a direct
> `add_friends` call with more than 100 items. A retried request id replays the
> original rows and does not consume another write slot.

### SPEC.md

In “Quota enforcement” (or immediately after it):

> `add_friends` accepts at most 100 items per call. The browser caps the dialog
> at 100, keeps the first 100 when more are selected, and shows a non-destructive
> notice. `request_storage_cleanup` is deliberately outside the per-user write
> limiter: the failed row write may itself have been the 61st write of the
> minute, and its already-uploaded paths must still be queued. Cleanup still
> requires edit access to the board, accepts only paths under that board's
> prefix, and the worker re-checks references before deleting.

### docs/ARCHITECTURE.md

In the storage-cleanup paragraph:

> Browser DELETE on `storage.objects` is denied by RLS; migration
> `20261210000014_storage_delete_policy.sql` drops the old editor policy. The
> service-role worker keeps direct delete (and bypasses RLS) and is the only
> path that removes objects. A failed per-file upload calls
> `request_storage_cleanup`, so a path that may have been written is queued
> rather than deleted in the browser. Cleanup enqueue is the only mutating RPC
> that does not consume a rate-limit slot; it is bounded to editor-owned
> board-prefixed paths and deduped while pending.

### docs/TESTING.md

Add to the quota/limits row or as new rows:

> | Bulk add UI (#11) | `e2e/bulk-add.spec.ts`: 61 and 100 images accepted; 101 limited to 100 with notice; reload persists; a dropped `add_friends` response retried with the same request id does not duplicate; failed batch/individual upload leaves no unqueued object |
> | Storage delete policy (#15) | editor direct `storage.objects` DELETE is denied; service-role worker still deletes a queued unreferenced object; a failed upload leaves a pending `storage_cleanup_queue` row (`supabase/tests/storage_cleanup.sql`) |
> | Quota edge cases (#21) | 100-item server cap enforced (101 rejected); 100-friend bulk add counts one write; different users have independent buckets; retried request id does not consume a second slot; grandfathered boards read/delete but cannot grow |

The existing README/SPEC limits (500 friends, 30 tiers, 250 MB, 60 writes/min,
100 per bulk add) already match the code after this lane; #16 should verify them
rather than rewrite them.
