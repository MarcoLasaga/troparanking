# Lane report — realtime (#4)

Status: **reported** (verification only; no production code changes needed)

- Worktree: `/home/lance/orca/workspaces/troparanking/verify-realtime`
- Branch: `verify/realtime-presence`
- Issue: #4 — Verify two-client Realtime, presence, and reconnect/persistence end to end

## Files changed

- `e2e/collaboration.spec.ts` (new) — four two-context scenarios against the real local stack.
- `e2e/support/realtime.ts` (new) — collaboration-only helpers (drag, presence, save-state log,
  invite/join, diagnostics). Not exported from `e2e/support/index.ts`.
- `docs/agents/reports/realtime.md` (this file).

No changes to `src/hooks/useBoardRealtime.ts` or `src/hooks/BoardContext.tsx`. The implementation
passed every scenario, so there was no realtime defect to fix.

## Coverage against #4

| Acceptance criterion | How it is covered |
| --- | --- |
| Owner creates a board + editor invitation; second context joins via `/join` | `createBoardViaUi`, the real Share dialog, then `joinBoardWithInvite` opens `/join/:token` and submits the real join form in a separate guest context. |
| Move appears in the other context within 2 s, both directions, no reload/refetch | `dragCardToTier` uses a real dnd-kit mouse drag; `expectCardInTier(..., 2_000)` polls the DOM with a 2000 ms budget. Owner→editor and editor→owner are both asserted. |
| Presence shows both, updates on leave, no double-count for same-user tabs | `expectPresence` asserts `2 people viewing` on both clients, `1 person viewing` after the editor context closes. A second tab in the owner context is opened and closed while the count stays at 2. Presence is keyed by `userId` (`presence: { key: userId }`), so tabs of one user intentionally collapse to one viewer; `useBoardRealtime` also reads only `state[key][0]`. |
| Access loss after removal / board deletion, refetch/resync | Removal through the owner's Settings UI: the open editor is blocked live with “You no longer have access”, then reload shows “No access to this board”. Board deletion through Settings: the editor reloads to “No access to this board”. |
| Transient failure does not clear a ready board | While offline, the `online` event is dispatched manually; the resync retries for ~3.5 s, fails, and the board title stays visible (no “Could not load the board”). |
| Save indicator Saving → Saved, and Not saved after failure with rollback | A MutationObserver records every `data-state` transition. A confirmed drag logs `saving` then `saved`. An offline drag logs `saving` then `error`, and the optimistic card returns to its confirmed tier. |
| Offline → online resync | `context.setOffline(true/false)` around a write; the owner moves the same card while the editor is offline; after reconnect the editor converges to the owner's tier (poll 20 s) and presence returns to 2. |
| Reload restores latest confirmed state | Owner reload after both moves; the card is still in the last confirmed tier. |
| `online` event path | Explicitly dispatched in the unavoidable-failure case and fired by `setOffline(false)` in the reconnect case. |
| Visibility path | Not simulated deterministically (Chromium cannot keep `document.hidden` true for the 60 s threshold under Playwright). Documented as a manual check below. |
| No uncaught console errors | Live scenario asserts zero `pageerror` and zero console errors on both pages. The offline scenario asserts zero `pageerror` only; browser network errors are expected while the context is offline. |

## Commands and results

```bash
npm install                 # 175 packages added; node_modules was absent
npm run typecheck           # pass
npm run typecheck:e2e       # pass
npm run build               # pass (vite build, 4.21 s)
flock /home/lance/.tmp/ranked-e2e.lock -c \
  'E2E_PORT=5175 npm run test:e2e -- --workers=1 --project=desktop-chromium e2e/collaboration.spec.ts'
# 4 passed (42.8 s), 1 worker, desktop-chromium
```

The spec was run twice end to end: 4/4 both times (37.4 s and 42.8 s). The second run included the
live membership-removal assertion.

## Defects found

None in the realtime implementation. The private channel (`config: { private: true }`),
`realtime.setAuth` refresh, Postgres Changes dispatch, presence keying and reconnect resync all
behaved as intended.

## Observations / follow-ups (not blocking #4)

1. **Save indicator stays `Not saved` after a successful reconnect.** `BoardContext` only changes
   `save` inside `track()`; `load()` does not reset it. After the offline write rolls back and the
   online resync restores the confirmed board, the indicator remains `error` until the next write.
   The board data is correct, but the label is stale. This belongs to the `BoardContext.tsx` owner
   (code lane), not `useBoardRealtime.ts`. Minimal repro: open two contexts, take the editor offline,
   drag a card (wait for “Not saved”), move the same card in the owner, bring the editor online and
   wait for the resync — the card is correct while the indicator still says “Not saved”.
2. **Membership removal is surfaced live, but presence authorization caching is separate.** The
   editor is blocked as soon as the `board_members` DELETE arrives (observed ~1 s after
   `remove_member`), even though the private-channel authorization can remain cached until reconnect
   or JWT refresh, as documented in `docs/REALTIME_PRESENCE.md`. The two behaviours are consistent
   but easy to conflate; docs should keep the distinction explicit.
3. **Board deletion is verified by refetch only.** The test does not depend on the `boards` DELETE
   event being delivered to a now-non-member; reload is the contract in #4.
4. **Hosted re-check after #18** remains part of release gate #12. This lane proves the behaviour
   against the real local Realtime server and the private-channel RLS migration, not against the
   hosted project with “Allow public access” toggled.

## Manual visibility check

1. Open a board in two browsers/contexts, confirm “2 people viewing”.
2. Hide one tab for at least 60 seconds (background another window, keep the tab alive).
3. In the other context, move a card.
4. Return to the hidden tab: the card should appear without a manual reload
   (`visibilitychange` → `resync` when hidden > 60 s).

## Proposed doc text for #16

### `docs/TESTING.md` — add to the verified table

| Area | Result |
|---|---|
| Realtime collaboration (local Playwright, 2026-12-10) | `E2E_PORT=5175 npm run test:e2e -- --workers=1 --project=desktop-chromium e2e/collaboration.spec.ts` → 4 passed. Two independent guest contexts joined through the real `/join/:token` page: owner→editor and editor→owner moves appeared within 2 s (`expect.poll` 2000 ms, no reload); presence showed 2 viewers, dropped to 1 when the editor context closed, and did not double-count a second tab for the same user (presence is keyed by user id); removing the editor blocked the open client live and a reload showed “No access to this board”; deleting the board and reloading showed the same no-access state; a resync attempted during an outage left the ready board intact; an offline move showed “Not saved” and rolled the card back; reconnect resynced a move made while offline; reload restored the last confirmed tier; no uncaught page errors (network console errors excluded only in the deliberate-outage test). |

### `docs/TESTING.md` — replace/extend the “Not verified” entries

- Realtime tab-visibility resync (returning to a tab hidden for more than 60 s) is a **manual
  browser check**: Playwright cannot make `document.hidden` true for a deterministic 60 s interval.
  The `online` event path, which calls the same resync function, is covered by
  `e2e/collaboration.spec.ts`.
- The local E2E run uses the real local Realtime server, private `board:<id>` channel and
  `realtime.messages` RLS. Repeat the two-browser Presence and live-row check against the hosted
  project as part of release gate #12 (it complements the hosted privacy check already recorded).

### `SPEC.md` — annotate success criteria 2 and 5 in “Current state / Verified”

- **Live collaboration (criterion 2):** verified locally by `e2e/collaboration.spec.ts`; confirmed
  moves propagate in both directions within the two-second target without a refresh.
- **Persistence (criterion 5):** verified locally: reload restores the latest confirmed board,
  offline→online resync picks up changes made while disconnected, and the save indicator shows
  `Saving` → `Saved` for confirmed writes and `Not saved` with an optimistic rollback for failed
  writes. Tab-visibility resync after a long hidden interval remains a manual check.

### `README.md`

No correction required for this lane. The Realtime/presence descriptions match observed behaviour;
keep the existing distinction between immediate membership-driven UI lockout and cached
private-channel authorization.

### `docs/ARCHITECTURE.md`

No correction required for this lane. “On reconnect, tab refocus after a long absence, and the
browser `online` event, the bundle is refetched” matches the code and the E2E evidence for the
`online` path; visibility is the only manually checked branch.
