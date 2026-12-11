# Architecture

## Data flow
1. `BoardProvider` (src/hooks/BoardContext.tsx) loads one board bundle (board, tiers, friends, members, activity) and keeps it in a reducer.
2. `useBoardRealtime` subscribes to one channel per board: `postgres_changes` for the five tables plus Presence.
   INSERT/UPDATE use a `board_id` filter. DELETE events cannot be filtered by Realtime and expose only the deleted
   row's primary key; the client removes the matching local row by id and ignores unknown ids. This is accepted:
   no board content or metadata is delivered for a delete. The same private channel carries ephemeral cursor/drag
   broadcast events; they live in `src/hooks/ephemeralStore.ts` so only the overlays repaint, and never touch the
   reducer or mutation path. See `docs/LIVE_COLLABORATION.md`.
3. User actions update the reducer **optimistically**, call Supabase, then apply the server row. Server rows only replace local rows when
   `updated_at` is not older, so late echoes of earlier moves cannot revert newer state. Rows with an in-flight write ignore realtime updates.
4. Failures: network errors are retried with exponential backoff; other errors roll the optimistic change back and show a toast.
   The save indicator reflects confirmed persistence only. A failed optimistic move restores its pre-write snapshot; a remote move that
   lands inside that narrow window is reconciled by the next resync rather than being kept permanently.
5. On every successful Realtime (re)subscribe, on reconnect, on tab refocus after a long absence, and on the browser `online` event, the bundle is refetched, so events that land while the subscription is being established are not missed. A successful resync clears a
   save error only when the last failure was transient, no write is in flight, and no write started during the fetch; a server-rejected
   write stays **Not saved**. The `online` path is covered by E2E; long-hidden tab refocus remains a manual browser check.

## One dataset, two views
`ClassicBoard` and `IcebergBoard` both render `friendsByTier` from the same state and share `BoardDnd` (dnd-kit) and `placeFriend`.
There is no per-view ranking state.

## Ordering
Each friend has a fractional `position`. Dropping between two cards uses the midpoint. If the gap gets too small the container is respaced
atomically through `apply_friend_layout` before placing. `respace_tier` locks the container's rows, so a move concurrent with respacing
still survives.

## Conflict safety
`boards.version` is an optimistic-concurrency token for board metadata and is bumped only when visible content changes.
Friend and tier content edits send the expected row version; a stale write is rejected and surfaced instead of overwriting a
newer value. Tier undo/redo records the version its forward write produced and sends that expectation, so an undo after a
remote edit conflicts rather than silently reverting the remote label; a failed undo stays on the history stack. Tier reorder
sends the expected tier order and conflicts when another client reordered first. Moves remain last-writer-wins per card.

## Database
- Security-definer helpers (`can_view`, `can_edit`, `is_owner`) keep RLS policies free of recursion.
- Direct writes are allowed only on `boards` (update/delete), `tiers`, `friends`. Members, invitations and activity are written by RPCs/triggers.
- Public tables and functions have explicit grants. `PUBLIC` execute is revoked and future functions do not inherit it; `authenticated` gets only the client reads/RPCs it needs, and `service_role` only the worker RPCs and friend-reference reads.
- Triggers: version bump only when content changes (not when moving), tier/board consistency, image path must live in the board folder, activity logging
  (bulk operations log one entry through the `ranked.bulk` setting).

## Activity feed
The feed is cosmetic, not an audit log. Friend/tier/member triggers keep their server-verified actions distinct, but
`apply_friend_layout` and `reorder_tiers` write one generic `layout_applied` row with metadata derived from the
request (`scope` and `count`), never the caller's `p_action`/`p_meta`. The panel loads the newest 100 rows and pages
older rows by the `id` cursor (`created_at desc, id desc`). `board_activity.metadata` is bounded to 16 KiB; a
service-role-only `prune_board_activity(p_days)` RPC (1–3650 days, default 365) plus
`supabase/snippets/board-activity-retention.sql.example` provide retention.

## Idempotent writes
Non-idempotent mutations take a client-generated `p_request_id`. `mutation_log` stores the result per
`(user_id, request_id)`; a retry replays it instead of inserting again, and activity is logged only on
the first execution. Versioned direct edits re-read the row when the version check returns nothing and
treat matching values as success, so a lost response is not reported as a conflict. Uploads upsert the
same generated path. The browser still needs no service-role key.

`mutation_log` rows contain short-lived invitation tokens in stored results and grow with use. A service-role-only
`prune_mutation_log(p_days)` RPC deletes rows older than the clamped window (1–365 days, default 7); the documented
daily pg_cron snippet is `supabase/snippets/mutation-log-retention.sql.example`. The RPC is not executable by
`authenticated` or `anon`.

## Storage lifecycle
Image files are never deleted from the browser. Triggers on `friends` and `boards` enqueue removed or
replaced paths in `storage_cleanup_queue`; the scheduled `cleanup-storage` Edge Function claims rows with
`FOR UPDATE SKIP LOCKED`, re-checks `friends.image_path`, deletes unreferenced objects through the Storage
API with the service role, and retries failures with backoff. Board deletion queues every friend path
before the cascade, and `auth.users` deletion reaches the same trigger. The worker also has an explicit
`?reconcile=1` mode that compares `storage.objects` with `friends.image_path` and queues pre-existing
orphans; it is opt-in so the minute-by-minute job stays cheap. Deletion is eventual: if the worker is not deployed and
scheduled, queued objects remain in the private bucket. The browser has no DELETE policy on `storage.objects`; a failed
per-file upload calls `request_storage_cleanup` so a path that may have been written is queued rather than deleted client-side.

## Iceberg
`IcebergBoard` computes one continuous silhouette from a width profile over layer boundaries. Each layer clips its slice with a polygon whose top/bottom
edges use the same boundary values, so layers join seamlessly at any height. Water colour, ice tint and text contrast are interpolated by depth.
Decoration (sun, waterline, light rays, bubbles, grain) is CSS/SVG and local. Bubbles respect `prefers-reduced-motion`.
