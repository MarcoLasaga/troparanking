# Live collaboration: cursors and live actions

**Status:** shipped 2026-12-11 (phases #23–#27); kept as the implementation record
**Created:** 2026-12-11
**Depends on:** `docs/REALTIME_PRESENCE.md` (private channel + authorization)
**Shipped behavior:** `docs/LIVE_COLLABORATION.md`

## 1. Goal

Let board members see each other working in real time, the way Figma does:

1. **Live cursors** — a colored pointer with the member's board display name.
2. **Live actions** — you can see that someone is dragging a card, and where they are
   about to drop it, before the write lands.

"Presence" (who is online) already ships. This plan adds the ephemeral, high-frequency
layer on top of it.

**Not in scope for v1:** a shared/undoable multiplayer document history, follow mode,
comments, or server-side cursor persistence. Cursors are disposable; nothing about them
is written to Postgres.

### Success criteria

- Two members on the same board and view mode see each other's cursor within ~300 ms.
- The cursor label matches `board_members.display_name` and the existing presence color.
- A stale cursor disappears within ~6 s of the last move, immediately when the member's
  presence leaves, and when the tab is hidden.
- Drags show a remote "moving this card" indicator before the drop commits.
- No new UI on mobile, no effect on PNG export, no cursor shown to non-members.
- No Realtime rate-limit warnings; roughly ≤ 8 messages/s per client.

## 2. Current state (what we reuse)

| Capability | Location |
| --- | --- |
| Private `board:<uuid>` channel, auth/refresh/reconnect | `src/hooks/useBoardRealtime.ts` |
| Presence state (userId, name, color) | same hook → `BoardContext` → `PresenceStack` |
| Per-user color | `src/lib/colors.ts` (`colorForId`) |
| Board membership check in SQL | `supabase/migrations/20261210000009_presence_privacy.sql` |
| Drag lifecycle hooks | `src/components/board/BoardDnd.tsx` (`onDragStart/Over/End`) |
| Committed-edit feed | `ActivityPanel.tsx`, `board_activity` table |
| Two-context Realtime E2E harness | `e2e/collaboration.spec.ts`, `e2e/support/realtime.ts` |

What this plan added: broadcast authorization, an ephemeral message layer, a throttled
pointer sender, the cursor overlay, remote drag rendering, and a synthetic message-budget
harness (`scripts/measure-live-collaboration.mjs`).

## 3. Constraints that shape the design

1. **Private channel.** Broadcast is checked against `realtime.messages` too. The current
   policies allow `extension = 'presence'` only, so broadcast is denied until widened.
2. **Client rate cap.** `src/lib/supabase.ts` sets `realtime.params.eventsPerSecond = 10`,
   shared by presence updates, Postgres writes re-reads (none) and broadcasts. Send cursors
   at ~8 Hz and interpolate on the receiver.
3. **Reflowing layout, not an infinite canvas.** The board is a responsive tier column
   (classic) or an iceberg (different geometry). Raw viewport coordinates do not survive a
   different window width; raw board-normalized coordinates do not survive classic ↔ iceberg.
4. **Two view modes.** A cursor is only meaningful to a viewer in the same mode.
5. **Presence is keyed by user id.** A second tab for the same user deliberately does not
   add a presence entry (`e2e/collaboration.spec.ts`). Cursors should match: one cursor per
   user, latest tab wins.
6. **Client-authored payloads.** A member can send any payload they like. Cursors must not
   be used for authorization or to render trusted text beyond the presence name.
7. **CI-only browser tests.** Per `AGENTS.md`, local work is limited to typecheck, build and
   SQL tests; Playwright runs on the `E2E` GitHub workflow.

## 4. Decisions

| # | Question | Recommended default | Why |
| --- | --- | --- | --- |
| D1 | Transport: broadcast vs presence metadata | **Broadcast** | Presence re-broadcasts whole state on every track; broadcast is per-message and cheaper for cursors. Fall back to presence only if the SQL change is undesirable. |
| D2 | Coordinate anchoring | **Semantic anchor with normalized fallback** | Send the element under the pointer (`friend`/`tier`) plus a pixel offset; fall back to normalized board-box coordinates over gaps/background. Survives reflow. |
| D3 | Cadence | **8 Hz send, 120 ms CSS transition on receive** | Under the 10 events/s cap, still reads as smooth. |
| D4 | Cursor identity | **`sessionId` per connection, display deduped by `userId`** | Multiple tabs don't stack cursors; consistent with presence. |
| D5 | Cross-mode | **Hide the cursor, keep presence** | Coordinates are meaningless across classic/iceberg. |
| D6 | Mobile | **Don't render cursors below `md`; show a “Name is moving X” chip for remote drags** | No pointer, and card geometry scrolls; a single chip stays useful and cheap. Confirmed in Phase 4. |
| D7 | Viewers | **May broadcast and receive cursors; may not broadcast drag/edit events** | Watching is a viewer feature; mutating actions stay with `canEdit`. |
| D8 | Remote drag preview | **Ring + target-container highlight + ghost card at the sender's cursor** | Confirmed 2026-12-11: the ghost makes it obvious *who* is moving *what*; ring alone is easy to miss. |

## 5. Data contracts

Versioned, small, and never trusted for authorization.

```ts
// broadcast event: 'cursor'
interface CursorMsg {
  v: 1;
  sid: string;              // per-tab session id (crypto.randomUUID)
  uid: string;              // auth user id; matched against presence
  mode: 'classic' | 'iceberg';
  ts: number;               // Date.now() on the sender
  // Anchored position (preferred):
  anchor?: { kind: 'friend'; id: string } | { kind: 'tier'; id: string };
  dx?: number;              // px from anchor top-left
  dy?: number;
  // Board-box-relative fallback, 0..1:
  x?: number;
  y?: number;
}

// broadcast event: 'drag'
interface DragMsg {
  v: 1;
  sid: string;
  uid: string;
  phase: 'start' | 'over' | 'end' | 'cancel';
  friendId: string;
  container?: string;       // 'c:<tierId>' | 'c:unranked'
}
```

Rules for the receiver:

- Drop messages with an unknown `v`, an unknown `uid` (not in current presence), or
  `ts` older than 5 s.
- Keep at most one cursor per `uid`; replace on newer `ts`.
- Resolve `anchor` via `document.querySelector('[data-friend-id="…"]')` (CSS-escaped);
  if the node is missing or has zero size, use `x`/`y`; if the mode differs, hide.
- Prune on presence `sync` for users that left, and via a 1 s TTL sweep.
- Drag state clears on `end`/`cancel`, on presence leave, and after a 10 s TTL.

## 6. Implementation phases

Suggested sequencing: **M1 = Phase 0–2** (cursors ship), **M2 = Phase 3** (drag previews),
**M3 = Phase 4–5** (hardening + tests). Each phase is independently shippable.

### Phase 0 — Broadcast authorization (≈ 2–3 h)

- New migration `supabase/migrations/20261211000001_broadcast_policies.sql`:
  - `ranked_broadcast_read` (select) and `ranked_broadcast_write` (insert) on
    `realtime.messages`, guarded exactly like the presence policies:
    `extension = 'broadcast' and public.can_view(public.board_topic_id(realtime.topic()))`.
  - Reuse the existing `do $$ … to_regclass('realtime.messages') …` guard so plain
    PostgreSQL setup still works.
- Run `npm run setup:sql` and commit the regenerated `supabase/setup.sql`.
- Extend `supabase/tests/presence.sql` (or add `broadcast.sql`):
  - board member can insert/read a broadcast row on `board:<uuid>`;
  - outsider and other-board member cannot;
  - a non-`board:` topic is still denied (parser regression).

**Acceptance:** `npm run test:sql` green; policies exist with only `authenticated` able to use them.

### Phase 1 — Ephemeral transport (≈ 4–6 h)

- Extend `useBoardRealtime` with a typed ephemeral surface, e.g.:

  ```ts
  useBoardRealtime(...) => {
    connection, presence,
    cursors: RemoteCursor[],
    remoteDrags: RemoteDrag[],
    sendCursor(msg): void,
    sendDrag(msg): void,
  }
  ```

- Replace the `LooseChannel` type hole with a narrow typed adapter for
  `broadcast` send/receive, keeping the existing `postgres_changes` listeners untouched.
- `channel.send({ type: 'broadcast', event: 'cursor', payload })`; default `self: false`.
  Buffer sends until `SUBSCRIBED`.
- Handle `presence sync/leave` to map `uid → { name, color }` and prune cursors.
- TTL sweep (1 s interval) and `document.hidden` / offline pause (stop sending; on return,
  re-anchor and resume).
- Add `sendCursor`/`sendDrag` to `BoardCtx` so components don't talk to the channel directly;
  keep the high-frequency cursor/drag arrays in the overlay store, not the board context.
- Rollout guard: one check (`src/lib/liveCollaboration.ts`) that drops the listeners/senders
  when the layer is disabled, without ripping out call sites.

**Acceptance:** with two clients, a `sendCursor` call from one is logged on the other;
no messages while hidden; no stale entries after presence leave.

### Phase 2 — Cursor overlay (≈ 6–8 h)

- Add a `BoardSurface` wrapper in `src/pages/BoardPage.tsx` around the active board, with
  `position: relative` and a `surfaceRef` (shared coordinate space for both modes).
- New `src/components/collaboration/LiveCursors.tsx`:
  - `pointer-events-none absolute inset-0 overflow-hidden` layer, `aria-hidden`;
  - one cursor per remote user: arrow glyph + name pill, color from presence;
  - `transform: translate3d(...)` + `transition: transform 120ms linear`;
  - rendered only when `connection === 'connected'` and viewport ≥ `md`.
- New `useCursorBroadcast(surfaceRef, mode)`:
  - `pointermove` → coalesce with `requestAnimationFrame` + minimum 120 ms interval;
  - compute `elementFromPoint` → `closest('[data-friend-id]')` / `[data-tier-id]`;
  - else normalized `x/y` within the surface rect;
  - skip when `document.hidden`, offline, or the role is not a member.
- Add `data-friend-id={friend.id}` to the sortable node in `FriendCard.tsx` and
  `data-tier-id={tier.id}` to the section in `TierRow.tsx` (and the equivalent nodes in
  `IcebergBoard.tsx`).
- Include the sender's own cursor? **No** — only remote users, matching Figma's local
  pointer being the OS pointer.
- Verify export: the overlay is a sibling of `exportRef` content and so is outside the
  captured node; `data-export-hide` (filtered by `src/lib/exportPng.ts`) is the defence if
  it ever moves inside. `IcebergBoard.tsx` already has an inert overlay to copy from.

**Acceptance:** two same-mode desktop clients see accurate cursors over cards and gaps;
clicking and dragging still work (layer is inert); narrow/wide windows keep the cursor on
the same card; classic ↔ iceberg hides the remote cursor.

### Phase 3 — Live drag and action previews (≈ 7–9 h)

- In `BoardDnd.tsx`, call `sendDrag({ phase: 'start' | 'over' | 'end' | 'cancel', … })`
  from the existing handlers, gated on `canEdit` and throttled to one `over` per animation
  frame.
- Render remote drags in the board:
  - outline/ring the moved card with the actor's color and a "Name is moving this" chip;
  - highlight the target container using the existing `overContainer` styling path, with a
    distinct remote style;
  - **required:** a ghost card that follows the sender's cursor, offset ~14 px down/right so
    it does not sit under the pointer. Reuse `FriendCardFace` with `size="sm"`, `rotate-2`,
    `shadow-xl`, a slight opacity, and an actor-colored ring + name tag. Clamp it inside the
    board surface so it never overflows the viewport.
- The ghost uses the sender's latest `cursor` message for position; if no cursor message has
  arrived yet, fall back to the original card's rect until the first `over`/cursor frame.
- Ignore a remote `friendId` that is not in local state (deleted/unknown) and any message
  from a viewer.
- Do **not** move the card locally until the Postgres change arrives; the drag preview is
  cosmetic and must never race the mutation path.
- Keep the last-confirmed state authoritative for undo/redo.

**Acceptance:** while A drags, B sees the ring, the target container, and the ghost card at
A's cursor within ~300 ms; the ghost follows the cursor and stays inside the board; on drop
the card lands through the normal realtime path and all three previews clear; cancel clears
them too.

### Phase 4 — Hardening and polish (≈ 3–4 h) — shipped

- Pruned on board unmount / channel removal; all ephemeral state clears on `resync`,
  reconnect, presence leave, and expiry.
- Moved cursor/drag state into an external store (`src/hooks/ephemeralStore.ts`) so only the
  overlays re-render, at most once per frame; the board no longer re-renders on cursor traffic.
- Name/color always come from presence (`colorForId`), never from the payload.
- Reduced motion: the global rule in `src/styles/index.css` zeroes transitions; cursors jump
  rather than glide and remain usable.
- Mobile: no cursor send/render and no ghost/ring; a single “Name is moving X” chip is shown.
- Added both rollout switches: build-time `VITE_LIVE_COLLABORATION=off` and per-browser
  `localStorage['ranked.live-collaboration'] = 'off'`.
- Documented the shipped behavior in `docs/LIVE_COLLABORATION.md` and linked it from
  `docs/REALTIME_PRESENCE.md`.
- Kept `eventsPerSecond: 10` and the ≈8 Hz sender; recorded the 5-peer message budget and
  measurement script (`scripts/measure-live-collaboration.mjs`).

### Phase 5 — Verification (≈ 4–6 h)

Local fast checks (per `AGENTS.md`):

```bash
npm run test:sql      # after Phase 0
npm run typecheck
npm run typecheck:e2e
npm run build
```

Browser coverage on the `E2E` workflow (CI-only): extend
`e2e/collaboration.spec.ts` (or add `live-cursors.spec.ts`) with:

1. Two contexts on the same board, `COLLAB_VIEWPORT`:
   - owner moves the mouse to a known card;
   - editor asserts a cursor element with the owner's display name appears;
   - move away / close the context → cursor disappears within 6 s.
2. Drag preview: owner starts a drag (pointer down + move); editor sees the "moving"
   indicator before drop; after drop the card lands and the indicator clears.
3. Mode mismatch: owner switches to iceberg; editor's cursor is hidden.
4. Second tab of the same user does not produce a second cursor.
5. No console/page errors (existing diagnostics helpers).

Document the residual manual check: presence revocation on JWT refresh / reconnect, same as
the existing presence doc, because broadcast inherits the same authorization cache.

## 7. File-by-file change list

| File | Change |
| --- | --- |
| `supabase/migrations/20261211000001_broadcast_policies.sql` | New: broadcast read/write policies |
| `supabase/setup.sql` | Regenerated by `npm run setup:sql` |
| `supabase/tests/presence.sql` or `broadcast.sql` | Broadcast authorization assertions |
| `src/hooks/useBoardRealtime.ts` | Typed broadcast adapter, cursors/drags state, TTL, prune |
| `src/hooks/BoardContext.tsx` | Expose `sendCursor`, `sendDrag`; cursor/drag state stays out of the board render path |
| `src/hooks/ephemeralStore.ts` | New: external store + `useEphemeral()` for the overlays |
| `src/lib/liveCollaboration.ts` | New: build-time and localStorage rollout switches |
| `src/hooks/useCursorBroadcast.ts` | New: pointer capture, anchoring, throttling |
| `src/components/collaboration/LiveCursors.tsx` | New: cursor overlay |
| `src/pages/BoardPage.tsx` | Board surface wrapper + mount overlay |
| `src/components/board/BoardDnd.tsx` | Broadcast drag lifecycle; render remote drag state |
| `src/components/board/FriendCard.tsx` | `data-friend-id` anchor |
| `src/components/board/TierRow.tsx`, `IcebergBoard.tsx` | `data-tier-id` anchors |
| `src/lib/supabase.ts` | Only if the cadence/budget decision changes |
| `e2e/collaboration.spec.ts` or `e2e/live-cursors.spec.ts` | Two-context cursor/drag tests (#28) |
| `scripts/measure-live-collaboration.mjs` | Five-peer, 30-minute local Realtime budget check |
| `docs/REALTIME_PRESENCE.md` / `docs/LIVE_COLLABORATION.md` | Policies, contracts, cadence, lifecycle, manual checks |

No changes to the mutation/optimistic/undo path. No schema changes beyond Realtime policies.

## 8. Risks and mitigations

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Broadcast denied despite a joined channel | Feature silently dead | Phase 0 SQL test + a logged `CHANNEL_ERROR`; verify in the two-context E2E |
| Client rate limiter drops cursor frames | Choppy cursors | 8 Hz sender, 120 ms interpolation, coalesce drag `over` events |
| Responsive reflow puts cursors in the wrong place | Looks broken | Semantic anchors first, normalized fallback, hide on mode mismatch |
| Message volume becomes a cost problem | Quota/bill | 8 Hz cap, pause when hidden/idle, measure before raising `eventsPerSecond` |
| Stale "ghost" cursor after crash/close | Confusing | 5 s TTL + presence-leave prune + hidden-tab pause |
| Multi-tab duplicates | Visual noise | Dedupe by `uid`, latest `sid` wins (matches presence) |
| Someone spoofs another member's cursor | Cosmetic only | Payload is untrusted; name/color always from presence; never used for authz |
| Remote drag preview races the DB write | Flicker/revert | Preview is read-only; card move still comes from the Postgres change |
| Export captures the overlay | Ugly PNG | Overlay outside `exportRef`, `data-export-hide` defense |

## 9. Effort

| Phase | Estimate |
| --- | --- |
| 0 — broadcast policies + SQL test | 2–3 h |
| 1 — transport + lifecycle | 4–6 h |
| 2 — cursor overlay + anchoring | 6–8 h |
| 3 — drag previews + ghost card | 7–9 h |
| 4 — hardening + docs | 3–4 h |
| 5 — CI E2E + manual checks | 4–6 h |
| **Total** | **≈ 26–36 h (3–4 focused days)** |

A cursor-only cut (Phase 0–2, no drag previews) is **≈ 12–17 h (1.5–2 days)** and is the
recommended first milestone; drag previews are confirmed for the second milestone.

## 10. Decisions confirmed and remaining questions

**Confirmed 2026-12-11:**

1. **Viewers broadcast and receive cursors.** They cannot broadcast drag events (they cannot
   drag), and are excluded on receipt as a defensive check.
2. **Remote drags render a ghost card** at the sender's cursor, alongside the ring and target
   highlight (see D8).
3. **One cursor per user**, latest tab wins, matching presence (D4).
4. **Keep the 10 events/s client cap and the ≈8 Hz sender.** The 5-peer, 30-minute synthetic
   load run (62,477 sends, 249,908/249,908 deliveries, no failed sends) is recorded with
   `scripts/measure-live-collaboration.mjs` and on #27; re-measure before raising the cap.
5. **Ship both rollout kill switches:** `VITE_LIVE_COLLABORATION=off` for a deploy-wide
   disable and the per-browser `ranked.live-collaboration` localStorage key.
6. **Phones show only the remote-drag chip** (“Name is moving X”); cursors, ring, and ghost
   stay hidden below `md`.
