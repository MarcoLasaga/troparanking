# Architecture

## Data flow
1. `BoardProvider` (src/hooks/BoardContext.tsx) loads one board bundle (board, tiers, friends, members, activity) and keeps it in a reducer.
2. `useBoardRealtime` subscribes to one channel per board: `postgres_changes` for the five tables plus Presence.
   INSERT/UPDATE use a `board_id` filter. DELETE events cannot be filtered by Realtime, so they are applied by primary key and ignored if unknown.
3. User actions update the reducer **optimistically**, call Supabase, then apply the server row. Server rows only replace local rows when
   `updated_at` is not older, so late echoes of earlier moves cannot revert newer state. Rows with an in-flight write ignore realtime updates.
4. Failures: network errors are retried with exponential backoff; other errors roll the optimistic change back and show a toast.
   The save indicator reflects confirmed persistence only.
5. On reconnect, tab refocus after a long absence, and the browser `online` event, the bundle is refetched.

## One dataset, two views
`ClassicBoard` and `IcebergBoard` both render `friendsByTier` from the same state and share `BoardDnd` (dnd-kit) and `placeFriend`.
There is no per-view ranking state.

## Ordering
Each friend has a fractional `position`. Dropping between two cards uses the midpoint. If the gap gets too small the container is respaced
atomically through `apply_friend_layout` before placing.

## Database
- Security-definer helpers (`can_view`, `can_edit`, `is_owner`) keep RLS policies free of recursion.
- Direct writes are allowed only on `boards` (update/delete), `tiers`, `friends`. Members, invitations and activity are written by RPCs/triggers.
- Triggers: version bump only when content changes (not when moving), tier/board consistency, image path must live in the board folder, activity logging
  (bulk operations log one entry through the `ranked.bulk` setting).

## Iceberg
`IcebergBoard` computes one continuous silhouette from a width profile over layer boundaries. Each layer clips its slice with a polygon whose top/bottom
edges use the same boundary values, so layers join seamlessly at any height. Water colour, ice tint and text contrast are interpolated by depth.
Decoration (sun, waterline, light rays, bubbles, grain) is CSS/SVG and local. Bubbles respect `prefers-reduced-motion`.
