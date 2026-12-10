# Test report

> **E2E is now covered by Playwright against the real local stack.** See
> [docs/E2E.md](./E2E.md) for prerequisites, commands, fixtures and how to add a
> test. The old ad-hoc headless check against a mocked Supabase HTTP API has been
> replaced by the committed Playwright suite; the historical results below still
> document the SQL and mocked-API checks that were run before the harness existed.
> `npm run test:e2e` is the repeatable end-to-end proof.

Environment: Linux sandbox, Node 20+, PostgreSQL 16 and 17 containers with stubbed `auth`/`storage` schemas and roles, linked Supabase project (PostgreSQL 17), headless Chromium (Playwright). The worker and cron are deployed and tested against the hosted project. The hosted browser smoke test used disposable email users created for the run because anonymous sign-ins were disabled on that project at the time; they are now enabled. The app UI was driven through local Vite against the hosted API.

Reproduce the SQL checks with `npm run test:sql` (Docker + psql; defaults to `postgres:16-alpine`). Set `PG_IMAGE=postgres:17-alpine` for PostgreSQL 17.

## Verified by actually running it
| Area | Result |
|---|---|
| `npm install`, `tsc` (strict), `vite build` | pass |
| `supabase/setup.sql` on PostgreSQL 16 and 17 (with stubbed `auth`/`storage` schemas and roles) | applies cleanly, twice-run safe (idempotent statements) |
| Hosted Supabase deployment (7 migrations) | applied; queue, worker RPCs, reconcile RPC, bucket, 7 RLS tables, and Realtime publication present |
| Hosted cleanup worker and cron | deployed with a custom secret; minute cleanup and daily reconciliation scheduled; real upload → queue → delete and orphan → reconcile → delete both passed; cron requests returned HTTP 200 |
| Idempotent mutations | replayed request ids return the same board/friends/tier/invitation and log activity once; verified locally and against the hosted database |
| Activity cosmetic semantics (D6 B) | layout calls log one server-derived `layout_applied` (caller `p_action`/`p_meta` ignored) and retries log once; no `rankings_*`/`tiers_reordered` actions are written; the feed orders by `created_at` then the `id` cursor and pages older rows; `prune_board_activity` clamps 7–3650 days and is service-role-only; a copy guard checks README/SPEC/UI no longer claim an unforgeable history |
| Hosted PostgREST API | a real auth user called `create_board`, `add_friends`, `add_tier`, `apply_friend_layout`, `reorder_tiers`, `create_invitation`, and `duplicate_board` through PostgREST; all replays returned the original result |
| Explicit grants | `authenticated` can select the API tables and call the client RPCs, but cannot read `mutation_log`, call worker RPCs, or execute internal helpers; `service_role` can only call the worker RPCs/read friend references it needs |
| Hardening (WS9 subset) | FK/read indexes present; non-object or >16 KiB `boards.settings` / `board_activity.metadata` rejected; null/non-array/oversized `add_friends` and `apply_friend_layout` payloads fail with `invalid_payload`; `ranked.bulk` is cleared on commit and rollback; `prune_mutation_log` clamps 1–365 days and is service-role-only |
| Storage cleanup triggers | replaced/deleted friend images queue; re-referencing a path cancels its pending deletion; board delete and owner-account cascade queue every path; queued rows survive the cascade |
| Storage cleanup worker RPCs | claim increments attempts, `SKIP LOCKED` prevents double claims, crashed claims are reclaimed after 10 minutes, failures back off and cap at 60 minutes, success clears the claim/error |
| Orphan reconciliation | referenced, pending, and other-bucket objects are skipped; limited passes walk the whole orphan set; re-referencing a reconciled path cancels it; service-role-only |
| Image path guards | cross-board, malformed, traversal, and duplicate paths are rejected; a legacy path does not block an unrelated rename |
| Cleanup privileges | clients and `anon` cannot read the queue or claim/complete/enqueue/reconcile; `service_role` can only use the intended RPCs |
| Board creation creates owner membership + 6 default tiers | pass |
| Bulk add logs one activity entry, a move logs one entry, tier delete logs one entry | pass |
| Invitation locking | a redeem concurrent with a revoke serializes on the invitation row; a revoke that commits first makes the redeem fail with `invitation_revoked`; an `expires_at <= now()` invite fails with `invitation_expired`; no membership/use_count change on failure |
| Invitation policy (D4 B) | two concurrent redeems of a `max_uses = 1` link produce exactly one membership and one `invitation_exhausted`; the default TTL is 72 hours with per-link override; `max_uses` outside 1–100 is rejected; a viewer redeeming an editor link becomes editor (one `member_role_changed` with from/to, no extra `use_count`); an editor redeeming a viewer link stays editor; upgrades never consume a use |
| Invitation tokens are not stored in plaintext (only hashes) | pass |
| Realtime presence privacy (WS3 / D3 A) | `board_topic_id` rejects malformed/foreign/hostile topics without casting; `realtime.messages` RLS lets only that board's members read and track presence; non-members with the UUID, members of another board, and removed members are denied; members keep the board-row access used by Postgres Changes |
| Board concurrency (WS5 / D7 A) | board version bumps only on visible content changes; stale board edits and stale tier reorders conflict instead of overwriting; `respace_tier` locks container rows and a concurrent move survives; guarded `reorder_tiers` keeps the expected-order check |
| Ownership lifecycle (WS6 / D5 A + RESTRICT) | exactly one owner membership matches `boards.owner_id`; transfer is owner-only, atomic, and leaves the old owner as editor; duplicate/mismatched owners are rejected; owner-account deletion is blocked while a board is owned and succeeds after transfer |
| Quotas and rate limits (WS8 / D8 C) | 500-friend and 30-tier caps hold under concurrent calls; 250 MB referenced-image cap accepts/rejects correctly; grandfathered boards keep data but cannot grow; 60 writes/min/user trips and resets; direct writes hit the same backstops |
| Hosted migrations (2026-12-10) | all 17 migrations applied to `Ranked`; project started and ended with zero users, boards, activity, invitations, mutation-log rows, rate-limit rows, queue rows, and storage objects |
| Hosted browser smoke (2026-12-10) | Chromium through local Vite against the hosted API: create board, six default tiers, add friends with/without a real image, signed-URL rendering, move in Classic, Iceberg view, reload persistence, edit friend/activity, viewer invitation, viewer→editor upgrade, two-session Presence, live row update, image replacement, mobile 390 px overflow check, remove friend/board; no console/page errors |
| Hosted Realtime privacy (2026-12-10) | owner subscribed to the private `board:<id>` channel and saw Presence; an authenticated outsider and an unauthenticated client both got `Unauthorized: You do not have permissions to read from this Channel topic` |
| Hosted storage cleanup (2026-12-10) | replaced/deleted images and the deleted board prefix were removed by the hosted worker; pending queue drained; test rows were cleared afterward |
| Stranger sees no boards; editor can move cards; editor cannot create invitations, read invitations, delete the board, write members or activity directly | pass |
| Viewer can read, cannot move, add friends, insert tiers or reorder tiers | pass |
| Bogus token rejected; revoked token rejected; revoke-and-remove-members removes the editor and he loses access | pass |
| Cross-board tier assignment and cross-board image path rejected | pass |
| Layout RPC, tier reorder, tier delete, duplicate board, `anon` role has no table or function access | pass |
| UI in headless Chromium against a **mocked** Supabase HTTP API: landing, create dialog, board load, 6 tiers + Not ranked, friend dialog, activity panel | pass |
| Dragging a card to another tier sends the expected update; UI reflects it | pass |
| Same data in Iceberg (card moved in Classic appears in the S layer; a drag in Iceberg sends the update) | pass |
| Network failure: drag reverts, indicator shows "Not saved", toast appears | pass |
| Mobile viewport (390 px): no horizontal overflow, dock layout, iceberg scaled | pass |
| Light/dark theme toggle, no console errors | pass |
| PNG export (Classic and Iceberg) downloads a correct image | pass |

## Not verified (needs a browser/device or hosting)
- Supabase anonymous sign-in and the email-linking flow end-to-end in a hosted project. Anonymous sign-ins are now
  enabled on the hosted `Ranked` project (2026-12-10), but the hosted smoke suite still uses disposable email users
  and has not been re-run with anonymous sessions; email linking remains unverified.
- Touch-drag on physical phones (the touch sensor is configured: 200 ms press-and-hold; not exercised on a device).
- Deployment to Vercel/Netlify (no credentials configured). Use `docs/DEPLOYMENT.md` as the checklist.
- Image CORS during PNG export with real pictures is not separately exercised; normal image rendering and signed
  URLs are verified on hosted.

Suggested manual check once deployed: create a board in one browser, open the invite link in a second browser (or a phone), move a
card in each and confirm both update; change the title; upload pictures; revoke the link; open the board as a viewer and confirm it is read-only.
