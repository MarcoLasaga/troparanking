# Lane report: storage — #5

Branch: `verify/storage-images`
Worktree: `/home/lance/orca/workspaces/troparanking/verify-storage`
Base: `57e75b2` (includes the code lane's #15/#11/#21 work and migration
`20261210000014_storage_delete_policy.sql`)
Commit: _(filled in after commit — see final report)_

## Issue

#5 — verify real Storage images, signed URLs, asynchronous image cleanup, PNG
export CORS, and duplicate-board image copy.

## Deliverables

- `e2e/images.spec.ts` (new, 9 tests)
- `e2e/support/storage.ts` (new helper; imported directly because
  `e2e/support/index.ts` is a shared rollout file)
- this report

No product code, migration, shared test helper, package script, or doc outside
this report was changed.

## What the spec covers

Everything runs against the real local stack: Chromium encodes real
JPEG/PNG/WebP bytes, the app's XHR upload path writes them to the private
`friend-images` bucket, images are read back through user-scoped signed URLs,
and the real `cleanup-storage` Edge Function drains the queue.

1. **Uploads / resize / type rejection / private bucket.** Uploads a 1600×1200
   PNG ("oversized source"), a 640×480 JPEG and a 480×320 WebP through the Add
   friends dialog, plus a `text/plain` file. Asserts the dialog rejects the text
   file client-side, stores all three under `<board-id>/…`, and that the
   oversized source decodes as exactly 900×675 (≤900 px max edge) with every
   stored object ≤5 MB. `storage.getBucket` reports `public: false` and a 5 MiB
   limit; an unauthenticated public URL does not serve the object; signed URLs
   return real image bytes.
2. **Signed URLs / role boundary.** Owner, editor and viewer can sign; a
   stranger and a removed member cannot. A viewer cannot upload (Storage RLS),
   cannot PATCH `friends.image_path` (PostgREST RLS), and sees no Add friend or
   Replace controls. An editor can upload and PATCH. Editor **and owner** raw
   Storage `DELETE` requests are denied with a 4xx and the object survives
   (migration 14), while the service-role worker still deletes later.
3. **Async cleanup, no browser DELETE.** A UI friend delete queues
   `friend_deleted`; a UI image replacement queues `image_replaced` for the old
   path; a friend row inserted and deleted server-side after the page loaded
   (never in local state) queues `friend_deleted` too. The page issues no
   Storage `DELETE` at any point. The worker deletes the two unreferenced
   objects and the ghost object.
4. **Re-reference cancellation.** After a replacement leaves the old path
   pending, a server-side update re-links that path. The pending row is
   cancelled, the worker deletes the now-unreferenced replacement instead, and
   the re-referenced object survives and still renders.
5. **Board cascade.** Deleting a board with two UI-uploaded pictures and one
   row the browser never loaded queues all three paths as `board_deleted`, with
   no browser DELETE. The worker removes all three objects.
6. **Duplicate board.** Duplicating through Settings gives the copy its own
   object paths under the new board id; the copy displays them. Deleting the
   source and draining the queue leaves the copy's objects intact and still
   rendering. An empty board duplicates to an empty copy with six tiers.
7. **Failed duplicate copy.** A Storage `copy` response is dropped after the
   server wrote it. The client queues the generated destination path for the
   new board (`client_requested`, under the copy's prefix); the copy has no row
   referencing a missing file, and the worker removes the orphan destination.
8. **Retry / idempotency.** A dropped upload response is retried against the
   same path with `x-upsert`, producing one object and one friend. A retried
   `add_friends` with the same request id returns the original row. A retried
   `duplicate_board` with the same request id returns the same board and creates
   one copy. Re-uploading to the same path overwrites rather than duplicates.
9. **PNG export.** Classic and Iceberg exports of a board with 13 real
   pictures. A uniquely-coloured marker picture is placed in the last tier,
   asserted to be fully below the fold in both views, and then found by decoding
   the downloaded PNG in the browser (magenta pixel count > 50). Both exports
   are valid PNGs, report no export failure, and produce no CORS/taint/failed
   Storage request.

## Defect found (not fixed: file not owned by this lane)

**Read-only cards are exposed as `aria-disabled="true"`.** `FriendCard` passes
`disabled: !canEdit` to `useSortable` and spreads dnd-kit's attributes onto the
clickable card. dnd-kit then adds `aria-disabled="true"` for viewers, even
though the card is still clickable and opens the read-only friend dialog.

- Impact: assistive technology announces a working control as disabled, and
  Playwright (correctly) refuses `click()` with "element is not enabled" — a
  real viewer cannot be driven by the documented click path (the keyboard `E`
  shortcut still works, which is how the spec opens the viewer dialog).
- Minimal repro: invite a viewer, open the board, inspect a card's outer
  `div[role="button"]` — `aria-disabled="true"`; `locator.click()` retries until
  timeout.
- Suggested fix (in `src/components/board/FriendCard.tsx`, owned by another
  lane): do not spread the disabled sortable's `aria-disabled`, e.g.
  `{...attributes, 'aria-disabled': canEdit ? attributes['aria-disabled'] : undefined}`
  or only spread `attributes` when `canEdit`. Keep the click/keyboard handlers.

No other product defects surfaced. Note that `supabase-js`
`storage.remove()` reports an RLS-denied delete as `{ data: [], error: null }`;
the spec asserts the raw Storage HTTP status instead, which is what proves the
policy.

## Local prerequisites (for `docs/TESTING.md`)

- **Cleanup worker:** `supabase start` does **not** serve Edge Functions. The
  spec starts the real function once per file in `beforeAll`:
  `supabase functions serve cleanup-storage --no-verify-jwt --env-file <tmp>`
  with `CLEANUP_SECRET=ranked-e2e-cleanup-secret` (override with
  `E2E_CLEANUP_SECRET`), waits for `POST /functions/v1/cleanup-storage` to
  return 200, and stops it in `afterAll`. Requires Docker and the CLI's
  `public.ecr.aws/supabase/edge-runtime` image (pulled on first use). If a
  server is already listening with a different secret the spec fails with an
  actionable message; with the same secret it is reused.
- **Queue inspection:** `storage_cleanup_queue` has no grants for any API role,
  so the spec reads it with `psql` through the runner-provided `E2E_DB_URL`.
  `psql` must be on `PATH` (same as the SQL tests' toolchain).
- **Port:** 5173 is held by a long-running dev server. The run below used
  `E2E_PORT=5201` under the global E2E lock.

## Validation (final tree)

| Command | Result |
|---|---|
| `npm install` | 175 packages added |
| `npm run typecheck` | pass (exit 0) |
| `npm run typecheck:e2e` | pass (exit 0) |
| `npm run build` | pass, built in 7.44 s |
| `flock … 'E2E_PORT=5201 npm run test:e2e -- --workers=1 --project=desktop-chromium e2e/images.spec.ts'` | **9 passed (1.0 m)** |

Exact E2E command:

```bash
flock /home/lance/.tmp/ranked-e2e.lock -c \
  'E2E_PORT=5201 npm run test:e2e -- --workers=1 --project=desktop-chromium e2e/images.spec.ts'
```

An earlier run of the same spec (before two test-harness fixes) was 7 passed /
2 failed: one was the `aria-disabled` viewer-card issue above (worked around via
the keyboard path), the other was a heading accessible-name assertion on the
empty duplicated board (the title is an editable button inside the `h1`; the
spec now asserts `h1` text).

## Follow-ups

- Fix the `aria-disabled` viewer card in `FriendCard.tsx` (other lane) and then
  switch `openReadOnlyCard()` back to a normal click.
- #14 owns the hosted check of migration 14 (browser `DELETE` denial) and of the
  deployed `cleanup-storage` cron. The local spec starts the same function but
  does not run the scheduler.
- The spec starts a local Edge Function runtime; the serial E2E queue should
  keep that in mind if it ever runs specs in parallel across worktrees. Under
  the current `flock` it is safe.
- Local queue rows left by other specs are drained by this spec's worker
  (`runCleanupWorker` loops until a pass processes nothing); `supabase db reset`
  still clears anything else. The worker affects the shared local stack, which
  is why it must stay inside the lock.

## Proposed doc text for #16

### README.md

In the storage section:

> Pictures are stored in the private `friend-images` bucket under
> `<board-id>/<uuid>.<ext>`. JPG, PNG and WEBP up to 15 MB are accepted; the
> browser downscales the longest edge to 900 px and re-encodes (WEBP when
> available), and the bucket itself caps objects at 5 MB. Images are only
> readable through short-lived signed URLs issued to board members. The browser
> never deletes a file: removing a friend, replacing a picture or deleting a
> board enqueues the path, and the `cleanup-storage` worker re-checks
> `friends.image_path` before deleting it with the service role. Locally the
> E2E suite starts that worker with
> `supabase functions serve cleanup-storage --no-verify-jwt`; `supabase start`
> alone does not serve Edge Functions.

> Duplicating a board copies the pictures into new objects under the copy's id,
> and PNG export downloads the current Classic or Iceberg view with its images
> (including cards below the fold) without CORS-tainted canvases.

### SPEC.md

In the storage / success-criteria section:

> Storage success criteria are verified end to end against local Supabase
> Storage, not mocks: uploads resize to ≤900 px and ≤5 MB in a private bucket;
> signed URLs succeed for owner/editor/viewer and fail for strangers and removed
> members; viewers cannot write; the browser never issues a Storage DELETE, and
> every friend/board/replacement path is queued and eventually removed by the
> service-role worker; re-referencing a queued path cancels its deletion; a
> failed duplicate copy queues its destination; retries with the same request id
> are idempotent; and Classic/Iceberg PNG exports include real off-screen
> pictures with no canvas taint.

### docs/ARCHITECTURE.md

In the image/storage paragraph:

> Images use the private `friend-images` bucket. The browser uploads with the
> user JWT (`x-upsert` for retries) and reads through `createSignedUrls`;
> Storage RLS allows select for `can_view` and insert/update for `can_edit`, but
> no browser role has DELETE (migration 14). Removal is asynchronous: triggers
> enqueue `friend_deleted`, `image_replaced` and `board_deleted` rows, and the
> service-role `cleanup-storage` function claims them with `SKIP LOCKED`,
> re-checks references, deletes the object and records completion with backoff.
> PNG export runs entirely in the browser (`html-to-image` + canvas); signed URLs
> are CORS-enabled, so the export is not tainted.

### docs/TESTING.md

Add a row:

> | Storage images (#5) | `e2e/images.spec.ts`: real JPEG/PNG/WebP uploads and 900 px resize; private bucket + member/stranger/removed-member signed URLs; viewer/editor write boundaries; no browser DELETE and `friend_deleted`/`image_replaced`/`board_deleted` queue rows (including unseen rows); re-reference cancellation; board cascade; duplicate-board copy and source deletion after drain; failed-copy destination queued; x-upsert/`add_friends`/`duplicate_board` retries; Classic + Iceberg PNG export of an off-screen picture with no CORS taint. Starts `supabase functions serve cleanup-storage` itself; needs `psql` + `E2E_DB_URL`. 9 passed. |

And record the exact command:

> `flock /home/lance/.tmp/ranked-e2e.lock -c 'E2E_PORT=5201 npm run test:e2e -- --workers=1 --project=desktop-chromium e2e/images.spec.ts'`
> locally requires Docker (Supabase CLI + edge-runtime image) and `psql`.
