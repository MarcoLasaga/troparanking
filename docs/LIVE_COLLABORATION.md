# Live collaboration: cursors and drag previews

**Status:** shipped 2026-12-11 (epic #22, phases #23–#27)
**Transport:** the existing private `board:<uuid>` Realtime channel
**Related:** `docs/REALTIME_PRESENCE.md` (authorization and private channels),
`docs/LIVE_COLLABORATION_PLAN.md` (implementation history)

Board members see each other's pointer and the card another editor is about to
move. Nothing is persisted: no tables, columns, or activity rows. The committed
move still travels exclusively through `postgres_changes`, so previews can never
race the mutation, optimistic-update, or undo/redo path.

## Transport and authorization

Cursors and drags are Supabase Realtime **broadcast** events on the same private
channel as presence. The channel is created with:

```ts
supabase.channel(`board:${boardId}`, {
  config: { private: true, presence: { key: userId }, broadcast: { self: false } },
});
```

Broadcast read/write is enforced by two `realtime.messages` policies added in
`supabase/migrations/20261211000001_broadcast_policies.sql`:

- `ranked_broadcast_read` (select) and `ranked_broadcast_write` (insert);
- `extension = 'broadcast'`;
- `public.can_view(public.board_topic_id(realtime.topic()))`, the same owner /
  editor / viewer membership check used by presence and table RLS.

RLS sees the extension, not the event name. Any member may therefore publish any
broadcast event; payloads are cosmetic and **untrusted**. Display name and color
always come from presence, never from a payload. Drag previews are additionally
filtered against local editor membership.

Hosted projects must keep **Realtime → Settings → Allow public access OFF** as
described in `docs/REALTIME_PRESENCE.md`.

## Rollout kill switches

Two switches ship with the layer. Both are read once per board subscription, so
toggling either requires a reload.

| Scope | How to disable | Effect |
| --- | --- | --- |
| Deploy-wide | build with `VITE_LIVE_COLLABORATION=off` | no cursor/drag listeners, senders, or TTL sweep in that build |
| One browser | `localStorage.setItem('ranked.live-collaboration', 'off')` then reload | same, without a redeploy |

Presence avatars and `postgres_changes` row sync are unaffected. Remove the
localStorage key (or unset the build variable) to restore the layer. The decision
was recorded on epic #22: ship the layer with both switches rather than holding it
behind a feature flag.

## Payload contracts (v1)

```ts
// broadcast event: 'cursor'
interface CursorMsg {
  v: 1;
  sid: string;              // per-tab session id (crypto.randomUUID)
  uid: string;              // auth user id; must match current presence
  mode: 'classic' | 'iceberg';
  ts: number;               // sender Date.now()
  anchor?: { kind: 'friend'; id: string } | { kind: 'tier'; id: string };
  dx?: number;              // px from anchor top-left
  dy?: number;
  x?: number;               // normalized 0..1 board-box fallback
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

Receivers parse every message defensively:

- unknown `v`, malformed ids, non-finite numbers, unknown `mode`, and unknown
  drag phases are dropped;
- a cursor with `ts` older than the TTL is dropped;
- a `uid` that is not currently present is dropped (before the first presence
  sync, the next sync/leave prune removes any stale entry);
- unknown `friendId`s, deleted friends, invalid containers, viewers, and
  unknown members never render as drags.

Anchors are preferred because they survive responsive reflow; a missing or
zero-sized anchor falls back to normalized board coordinates, and a cursor that
cannot be resolved at all is not drawn.

## Cadence, TTL, and dedupe

- Client cap: `realtime.params.eventsPerSecond = 10` in `src/lib/supabase.ts`.
- Sender: at most one cursor every **120 ms** (≈8 Hz), coalesced with
  `requestAnimationFrame`; drag `over` is also one per frame with the latest
  target only.
- Receiver: one cursor per `uid`, newest `ts` wins (one cursor per user; the
  latest tab wins, matching presence). Drag state is one entry per `uid`.
- Cursor TTL: **5 s** since receipt; drag TTL: **10 s**. A 1 s sweep removes
  expired entries and notifies React only when something actually expired.
- Drag `end` / `cancel` removes the preview immediately.
- Presence `sync` / `leave` prunes cursors and drags for departed users.
- Sends pause while `document.hidden` or offline; queued sends are dropped rather
  than replayed. Returning to the tab resumes on the next pointer move.

## Lifecycle and cleanup

- Leaving the page or switching boards unmounts `BoardProvider` and its Realtime
  effect. Cleanup clears the TTL interval, pending send queues, the sender ref,
  auth listeners, online/offline/visibility listeners, and removes the channel;
  the ephemeral store is reset.
- A resync (subscribe, reconnect, long-hidden tab, explicit reload) clears all
  previews before/with the refetch, so stale ghosts cannot survive a gap.
- `CHANNEL_ERROR`, `TIMED_OUT`, `CLOSED`, and `online` all clear previews.
- `useCursorBroadcast` cancels its pending timeout and animation frame on
  teardown; `BoardDnd` cancels its queued drag-over frame; both overlay layers
  cancel their layout frame and `ResizeObserver` subscriptions.
- No cursor or drag state is stored in the board reducer, browser storage, or
  the database.

## Performance

Cursor frames bypass React state on `BoardProvider`. They live in a small
external store (`src/hooks/ephemeralStore.ts`) that only the overlay components
(`LiveCursors`, `RemoteDragLayer`, `useRemoteDragPreviews`) subscribe to. A
cursor arriving from one of 5–8 peers therefore repaints the overlay, not the
board.

The store coalesces notifications to at most one repaint per animation frame.
The sender coalesces pointer moves the same way and caps sends at ~8 Hz. Overlay
anchor rectangles are recomputed once per frame on scroll, resize, or surface
reflow, and positions use `translate3d` with a 120 ms receiver-side transition.

## Accessibility and reduced motion

- Both overlays are `pointer-events-none`, `aria-hidden="true"`, and contain no
  focusable elements; they never intercept clicks, drags, keyboard sensors, or
  selection.
- The global `prefers-reduced-motion: reduce` rule already zeroes transitions and
  animations. Corrections jump to their new position instead of gliding, which
  remains usable and is the intended behavior.
- Names and colors are visual affordances only; nothing in the overlay is
  required to operate the board.

## Mobile (`< md`)

- Cursors are neither rendered nor broadcast: phones have no pointer and the
  layout reflows heavily. Touch movement is not treated as a cursor.
- A remote drag shows one compact **“Name is moving X”** chip at the top of the
  board surface. The ring, target highlight, and ghost card are desktop-only
  because the horizontally scrolling card geometry would be misleading.
- The chip is cosmetic and disappears on `end`, `cancel`, presence leave, or the
  10 s TTL.
- Confirmation decision for #22's open question: **yes, show the chip**; it is
  cheap and useful without pretending to track a pointer.

## Export behavior

The two overlay layers are siblings of the `exportRef` subtree and are also
marked `data-export-hide` (filtered by `src/lib/exportPng.ts`). PNG export never
captures cursors, chips, rings, or ghost cards.

## Message budget

A cursor is emitted only while the pointer is moving, but the measurement models
continuous movement to produce a defensible upper bound.

| Scenario | Sends / peer / 30 min | Sends / 5 peers | Deliveries / 5 peers |
| --- | --- | --- | --- |
| ≈8 Hz continuous | 14,400 | 72,000 | 288,000 |

Each send is delivered to the other four peers, so the 5-peer delivery count is
four times the send count. Eight continuously moving peers would be 115,200
sends and 806,400 deliveries in 30 minutes. This is not a per-client rate-cap
problem: every client stays below the 10 events/s client cap at 8 Hz.

**Measured 2026-12-11** with `node scripts/measure-live-collaboration.mjs 30`
on the local Supabase stack: five Node clients on one private board channel,
each sending a cursor broadcast every 120 ms for 30 minutes.

| Metric | Result |
| --- | --- |
| Duration | 1,800 s |
| Sender rate | ~6.9 Hz per peer (Node timer drift; the modeled 8 Hz row above is the upper bound) |
| Total sends | 62,477 |
| Expected deliveries | 249,908 (4 per send) |
| Received deliveries | 249,908 (ratio **1.0000**) |
| Failed sends | 0 |
| Client rate-limit warnings | 0 |

The local Realtime server logged one `MessagePerSecondRateLimitReached` in the
first five-second window, when all five synthetic senders started on the same
tick; no frame was lost. Production senders are pointer-driven, phase-offset by
`requestAnimationFrame`, and pause when idle, so the synchronized startup burst
is a harness artifact. The engagement is still bursty by nature: a Free-plan
project has a 100 events/s project limit including deliveries, so continuous
movement by 5 peers at 8 Hz is a worst case rather than an expected steady
state. The plan decision is unchanged.

The run output lives in the implementation comment on #27. Decision: **keep
`eventsPerSecond: 10` and the ≈8 Hz sender**; do not raise the cap from this
measurement. Re-run the harness if the payload or cadence changes.

```bash
node scripts/measure-live-collaboration.mjs 30
```

This is a synthetic transport check, not a UI test. The browser checks below
cover smoothness, long tasks, and the 5–8 peer experience.

## Manual two-browser checks

Use the hosted project (or a local stack started by the E2E workflow) and two
browsers with different accounts on the same board.

1. Both members are in classic mode, desktop width. Move the pointer over a card,
   a tier row, and a gap. Each sees the other's pointer, name, and color within
   ~300 ms; the cursor stays on the same card after resizing the window.
2. Open a second tab as the same user. Only one cursor is shown (latest tab wins),
   and presence still counts one viewer.
3. Switch one member to iceberg. The other's cursor disappears while the modes
   differ, and reappears after switching back.
4. As an editor, drag a card. The other member sees the actor-colored ring, the
   target-container highlight, and a ghost card following the pointer, clamped
   inside the board. Drop and cancel both clear all three; the final position
   arrives through `postgres_changes`, not the preview.
5. As a viewer, move the pointer: cursors are broadcast and received. The viewer
   cannot start a drag; a crafted drag payload from a viewer must be ignored.
6. Close or hide one member's tab. The cursor disappears on presence leave (and
   within ~6 s if leave is delayed); hiding the tab pauses sends.
7. Switch boards, leave the board, or reload. No cursor, chip, ring, or ghost
   from the previous board remains, and no timers or channels stay alive.
8. At a phone width, no cursors appear. While the other member drags, a
   “Name is moving X” chip appears; no ring/ghost is drawn.
9. With reduced motion enabled, cursor corrections jump rather than glide.
10. Export a PNG. None of the overlays appear in the image.
11. Set either kill switch and reload. Cursors, chips, and previews disappear;
    presence avatars and row edits keep working.

## Authorization cache caveat

Realtime caches channel authorization for the life of the connection. Removing a
member does not evict an already-connected client instantly; access is
re-evaluated on reconnect or JWT refresh. Cursors and drags inherit exactly the
same window as presence. The client refreshes auth before subscribing, on
`TOKEN_REFRESHED` / `SIGNED_IN`, and on channel reconnect. See
`docs/REALTIME_PRESENCE.md` for the full explanation.
