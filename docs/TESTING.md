# Test report

Evidence is grouped by environment so a local result is not mistaken for a hosted one:
**local SQL**, **local browser E2E**, **hosted**, and **mocked UI**. See
[docs/E2E.md](./E2E.md) for E2E prerequisites and how to add a spec.

> **Agent policy (2026-12-10):** browser coverage is **CI-only** for agent work. Agents run
> `npm run typecheck`, `npm run typecheck:e2e`, `npm run build`, and (when schema changes)
> `npm run test:sql` locally, then use the `E2E` GitHub Actions workflow for Playwright. The
> local `test:e2e*` commands below remain for manual human debugging and for reproducing a
> CI failure when genuinely needed.

Environment: Linux sandbox, Node 22+ (CI), PostgreSQL 16 and 17 containers with stubbed
`auth`/`storage` schemas and roles, local Supabase (GoTrue, PostgREST, Storage, Realtime,
Mailpit, Edge Runtime), headless Chromium/WebKit (Playwright), and the linked **Ranked**
Supabase project (all migrations applied, deployed at https://troparanking.vercel.app).

## Local SQL (PostgreSQL 16 and 17)

Run `npm run test:sql` (Docker + psql; defaults to `postgres:16-alpine`). Set
`PG_IMAGE=postgres:17-alpine` for PostgreSQL 17. This is safe to run alongside a browser
lane; it uses a PID-named disposable container and a random port.

| Area | Result |
|---|---|
| `supabase/setup.sql` and all 19 migrations | apply cleanly on PostgreSQL 16 and 17 with stubbed `auth`/`storage` schemas; twice-run safe |
| Idempotent mutations | replayed request ids return the same board/friends/tier/invitation and log activity once |
| Activity cosmetic semantics (D6 B) | layout calls log one server-derived `layout_applied` (caller `p_action`/`p_meta` ignored) and retries log once; no `rankings_*`/`tiers_reordered` actions; the feed orders by `created_at` then the `id` cursor and pages older rows; `prune_board_activity` clamps 7–3650 days and is service-role-only; a copy guard checks docs/UI no longer claim an unforgeable history |
| No-op tier reorder (#20 D1) | a same-order `reorder_tiers` writes no positions and no `layout_applied` row, and a same-request-id retry replays cleanly (`supabase/tests/activity.sql`, `idempotency.sql`) |
| Explicit grants | `authenticated` can select the API tables and call the client RPCs, but cannot read `mutation_log`, call worker RPCs, or execute internal helpers; `service_role` can only call the worker RPCs/read the references it needs |
| Hardening (WS9 subset) | FK/read indexes present; non-object or >16 KiB `boards.settings` / `board_activity.metadata` rejected; null/non-array/oversized `add_friends` and `apply_friend_layout` payloads fail with `invalid_payload`; `ranked.bulk` is cleared on commit and rollback; `prune_mutation_log` clamps 1–365 days and is service-role-only |
| Storage cleanup triggers | replaced/deleted friend images queue; re-referencing a path cancels its pending deletion; board delete and owner-account cascade queue every path; queued rows survive the cascade |
| Storage cleanup worker RPCs | claim increments attempts, `SKIP LOCKED` prevents double claims, crashed claims are reclaimed after 10 minutes, failures back off and cap at 60 minutes, success clears the claim/error |
| Orphan reconciliation | referenced, pending, and other-bucket objects are skipped; limited passes walk the whole orphan set; re-referencing a reconciled path cancels it; service-role-only |
| Image path guards | cross-board, malformed, traversal, and duplicate paths are rejected; a legacy path does not block an unrelated rename |
| Cleanup privileges | clients and `anon` cannot read the queue or claim/complete/enqueue/reconcile; `service_role` can only use the intended RPCs |
| Storage delete policy (#15) | an editor's direct `storage.objects` DELETE is denied, while the service-role worker still deletes a queued unreferenced object; a failed per-file upload leaves a pending `storage_cleanup_queue` row (`supabase/tests/storage_cleanup.sql`) |
| Board creation | creates the owner membership and six default tiers |
| Activity volume | bulk add logs one entry, a move logs one entry, tier delete logs one entry |
| Invitation locking | a redeem concurrent with a revoke serializes on the invitation row; a revoke that commits first makes the redeem fail with `invitation_revoked`; an `expires_at <= now()` invite fails with `invitation_expired`; no membership/`use_count` change on failure |
| Invitation policy (D4 B) | two concurrent redeems of a `max_uses = 1` link produce exactly one membership and one `invitation_exhausted`; default TTL is 72 hours with per-link override; `max_uses` outside 1–100 is rejected; a viewer redeeming an editor link becomes editor (one `member_role_changed`, no extra `use_count`); an editor redeeming a viewer link stays editor |
| Invitation tokens | only SHA-256 hashes are stored in `board_invitations` |
| Realtime presence privacy (WS3 / D3 A) | `board_topic_id` rejects malformed/foreign/hostile topics without casting; `realtime.messages` RLS lets only that board's members read and track presence; non-members with the UUID, members of another board, and removed members are denied; members keep the board-row access used by Postgres Changes |
| Board concurrency (WS5 / D7 A) | board version bumps only on visible content changes; stale board edits and stale tier reorders conflict instead of overwriting; `respace_tier` locks container rows and a concurrent move survives; guarded `reorder_tiers` keeps the expected-order check |
| Ownership lifecycle (WS6 / D5 A + RESTRICT) | exactly one owner membership matches `boards.owner_id`; transfer is owner-only, atomic, and leaves the old owner as editor; duplicate/mismatched owners are rejected; owner-account deletion is blocked while a board is owned and succeeds after transfer |
| Quotas and rate limits (WS8 / D8 C) | 500-friend and 30-tier caps hold under concurrent calls; the 250 MB referenced-image cap accepts/rejects correctly; grandfathered boards keep data but cannot grow; 60 writes/min/user trips and resets; direct writes hit the same backstops; 100-item `add_friends` cap and one write per retried request |
| `git diff --check` (docs pass) | clean |

## Local browser E2E (real local Supabase)

Every run starts local Supabase, resets the database, and holds
`/home/lance/.tmp/ranked-e2e.lock`. Never run Playwright outside the lock and never run
`supabase stop` while another lane is using the stack.

```bash
./scripts/e2e-queue.sh                # every spec
./scripts/e2e-queue.sh collaboration  # a subset
```

The queue runs desktop Chromium with `--workers=1`, then the mobile projects, and picks a
free `E2E_PORT` because a dev server often owns 5173.

| Spec | Tests | Coverage |
|---|---|---|
| `e2e/smoke.spec.ts` | 1 | landing → create board → six tiers → add friend → reload persists |
| `e2e/collaboration.spec.ts` | 4 | two real contexts joined through `/join/:token`: owner↔editor moves within 2 s, presence dedupes tabs, offline rollback + reconnect resync, removal/deletion lockout |
| `e2e/auth.spec.ts` | 6 | real GoTrue anonymous session and board ownership; Google sign-in page; cancelled redirect fragment; identity conflict auto-retries sign-in through the provider endpoint; provider redirect when Google credentials are configured (skipped otherwise); bundle contains no service-role key |
| `e2e/access-control.spec.ts` | 14 | invitation lifecycle/policy, viewer/editor/stranger boundaries, private presence, ownership transfer, owner-deletion `RESTRICT` |
| `e2e/concurrency.spec.ts` | 12 | stale friend/title saves, independent moves, failed offline move + remote move, move vs respacing, stale tier reorder, stale undo (D3), failed undo keeps history (D4), lost-response retries, version-bump scope |
| `e2e/board-editing.spec.ts` | 7 | tier CRUD/reorder, friend edits, stale-role delete, randomize/clear, undo/redo, cosmetic activity, no-op reorder |
| `e2e/bulk-add.spec.ts` | 7 | 61/100 images, 101 capped with notice, failed batch/per-file cleanup queueing, retried add, reconnect save state (D2) |
| `e2e/images.spec.ts` | 9 | real JPEG/PNG/WebP uploads + 900 px resize; private bucket; member/stranger/removed-member signed URLs; viewer/editor write boundary; no browser DELETE; `friend_deleted`/`image_replaced`/`board_deleted` queueing (including unseen rows); re-reference cancellation; board cascade; duplicate copy and source deletion; failed-copy destination queued; x-upsert/`add_friends`/`duplicate_board` retries; Classic + Iceberg PNG export with an off-screen picture and no CORS taint |
| `e2e/first-run.spec.ts` | 1 | **release gate (#12):** new guest owner → board → ten real PNG photos through bulk add → editor invite → second anonymous context joins with a display name → move reaches the owner within 2 s → Classic/Iceberg consistency → reload persists both moves → `Saved` → no console errors. Board creation to observed move: **10.6 s** (limit 300 s) |
| `e2e/mobile.spec.ts` | 5 per project | touch drag (CDP on Chromium, `document.createTouch` on WebKit) with persistence and tap-vs-drag; 320/390 px overflow across landing, boards, Classic, Iceberg, dialogs, activity, and dock; dock actions; dark/light theme persistence; reduced motion. CI run `48581316141`: **5/5 on mobile Chromium and 5/5 on mobile WebKit** |

**Release gate (#12):**

```bash
flock /home/lance/.tmp/ranked-e2e.lock -c 'npm run test:e2e:first-run'
```

**CI result (2026-12-10):**
[run 48581316141](https://github.com/MarcoLasaga/troparanking/actions/runs/48581316141) on
`ubuntu-24.04`, Node 22: **35 passed per shard, 0 failed** in the two-shard matrix. Shards
run `desktop-chromium` plus `mobile-chromium` and `mobile-webkit` for `mobile.spec.ts`.
This covers smoke, collaboration, images, auth, access-control, concurrency, board-editing,
bulk-add, first-run, and both mobile projects.

Local merged-tree evidence collected before the CI-only policy remains: `./scripts/e2e-queue.sh`
→ **51/51**, then **61/61** including images and first-run; `first-run` measured 10.6 s
locally and **3.2 s** in CI. Lane results before merge: collaboration 4/4, auth 6/6,
access-control 14/14, concurrency 12/12, board-editing 7/7, bulk-add 7/7, images 9/9,
mobile Chromium 5/5.

Notes:
- **Auth provider coverage:** the local stack has no Google OAuth credentials unless
  `[auth.external.google]` and `SUPABASE_AUTH_EXTERNAL_GOOGLE_CLIENT_SECRET` are set, so the
  provider-redirect test skips in CI. Guest sessions, the sign-in screen, redirect-fragment
  errors, and the identity-conflict auto sign-in (which intercepts `/auth/v1/authorize`) run
  everywhere. The full Google consent round trip is manual.
- **Storage spec prerequisites:** `scripts/e2e-run.mjs` seeds
  `supabase/functions/.env` with the test `CLEANUP_SECRET` before `supabase start`, so the
  auto-served functions runtime accepts the worker calls; if a stack was started without it,
  the spec starts `supabase functions serve cleanup-storage` itself. Needs Docker (Supabase
  CLI + edge runtime), `psql`, and `E2E_DB_URL`.
- **Realtime visibility:** returning to a tab hidden for more than 60 s remains a manual
  browser check; Playwright cannot hold `document.hidden` deterministically. The `online`
  resync path is covered by `e2e/collaboration.spec.ts`.
- **Known client follow-ups:** the concurrency lane found two `BoardContext` defects (D3
  stale undo, D4 failed undo consumed history); both are fixed in `3ed6437` and covered by
  the unskipped tests. `rawMove`/`rawLayout` still force-restore their pre-write snapshot on
  failure, and `updateBoard` still uses the `updated_at` +1/+2 optimistic-ordering device;
  both are non-blocking follow-ups. The storage lane's `aria-disabled` finding on read-only
  friend cards is fixed: the card stays clickable and opens the read-only dialog, and
  `images.spec.ts` uses a normal click.

## Hosted verification (all migrations, 2026-12-10)

The canonical **Ranked** project (`fdtgvcgrmctivtozorqz`) has migrations `20260101000001`–`20261210000015`
applied (`npx supabase migration list --linked`). The read-only post-push check
`supabase/snippets/issue-14-post-push-check.sql` returned PASS for every item, including the
`prune-mutation-log` retention job. The app is deployed at https://troparanking.vercel.app and
the post-deploy checklist in `docs/DEPLOYMENT.md` passed.

| Area | Result |
|---|---|
| Hosted deployment | all 19 migrations applied; cleanup worker and cron deployed; bucket, RLS tables, and Realtime publication present |
| Hosted migration structure (`issue-14-post-push-check.sql`) | migrations 14/15 recorded; browser Storage DELETE policy gone; `service_role` can still delete; `reorder_tiers` no-op branch installed with the rate limit; `prune_mutation_log` exists, is service-role-only, and its daily job is scheduled |
| Hosted behaviour checks (2026-12-10) | 96 fixture assertions in rolled-back transactions plus four committed two-session races all passed: invitation TTL/expiry/revoke/max_uses/upgrade, payload/index/constraint/prune, board version/reorder/respace, ownership/`RESTRICT`, cosmetic activity, friend/tier/storage caps, grandfathering, and 60 writes/min; concurrent revoke-vs-redeem, friend cap, tier cap, and respace-vs-move. All disposable fixtures were removed; queue 0 and cleanup cron HTTP 200 |
| Hosted cleanup worker and cron | minute cleanup and daily reconciliation scheduled; real upload → queue → delete and orphan → reconcile → delete both passed; cron requests returned HTTP 200 |
| Hosted PostgREST API | a real auth user called `create_board`, `add_friends`, `add_tier`, `apply_friend_layout`, `reorder_tiers`, `create_invitation`, and `duplicate_board`; all replays returned the original result |
| Hosted Realtime privacy | **Allow public access** confirmed **OFF** on 2026-12-10, so Realtime Authorization enforces the private channel policies; owner subscribed to the private `board:<id>` channel and saw Presence; an authenticated outsider and an unauthenticated client were denied |
| Hosted storage cleanup | replaced/deleted images and the deleted board prefix were removed by the worker; pending queue drained; test rows cleared afterward |
| Hosted browser smoke (2026-12-10) | Chromium through local Vite against the hosted API: create board, six tiers, add friends with/without a real image, signed-URL rendering, move in Classic, Iceberg, reload persistence, edits/activity, viewer invitation and upgrade, two-session Presence, live row update, image replacement, mobile 390 px check, remove friend/board; no console/page errors |
| Deployed build (2026-12-10) | https://troparanking.vercel.app: deep links and `Referrer-Policy`, bundle key scan, board defaults, real image upload and refresh, Classic + Iceberg persistence, two-session Realtime and Presence, viewer read-only then editor upgrade, replaced/board-deleted objects removed by the hosted worker, 390 px overflow, no console/page errors; anonymous guests (no disposable accounts) |

### Hosted behaviour checks (2026-12-10)

These ran against the linked **Ranked** project with disposable fixtures. The transactional
suites end in `rollback`; the four race checks commit only their fixtures and delete them
immediately after the run. Command-level detail: `docs/agents/reports/hosted.md`.

- **Invitations:** 72h default TTL, expired/revoked/invalid tokens, `max_uses=1` exhaustion,
  viewer→editor upgrade without demotion, and editor revocation denied.
- **Hardening:** `boards.settings` and `board_activity.metadata` constraints,
  `add_friends` / `apply_friend_layout` payload guards, mutation-log and activity retention
  clamps, and service-role-only prune grants.
- **Board version / respace:** version bumps only on visible changes; stale board and tier
  edits lose; expected-order reorder; stale and partial reorder rejection; respace spacing,
  replay, unranked container, and no activity row.
- **Ownership:** one-owner invariant, transfer rules, non-member target rejection,
  `RESTRICT` owner deletion, and direct invariant violations.
- **Activity:** server-derived `layout_applied`, no caller-supplied action, no
  `tiers_reordered`, and no row for a no-op reorder.
- **Quotas:** 500 friends, 30 tiers, and 250 MB of referenced images per board; replacement and
  deletion recalculate usage; grandfathering; over-cap duplicate rejection; 60 writes/min
  across boards; next-window recovery; independent per-user buckets; one slot per retried
  request id.
- **Two-session races:** concurrent revoke-vs-redeem (blocked ~9 s, failed
  `invitation_revoked`, no membership), friend cap (one winner, 500 total, one
  `friend_limit_reached`), tier cap (one winner, 30 total, one `tier_limit_reached`), and
  respace-vs-move (the move survived and the other rows kept their new spacing).

## Mocked UI checks (historical)

These ran in headless Chromium against a mocked Supabase HTTP API before the real-stack
Playwright suite existed. They are retained as mock-only evidence, not release proof: landing
and create dialog, board load (six tiers + Not ranked), friend dialog, activity panel, drag
update, Classic ↔ Iceberg consistency, network-failure rollback and "Not saved", 390 px
layout, theme toggle, and PNG export.

## Not verified

- Hosted **Google** sign-in and guest linking. Anonymous guest sessions are verified on the
  deployment; the full Google round trip needs a real Google account and is manual.
- Touch drag on **physical** phones. Emulation is not hardware coverage; press-and-hold
  ergonomics, overscroll, safe areas, virtual-keyboard resize, and screen-reader drags stay
  manual.
- **Automated production deployment coverage (#10).** The deployed origin and post-deploy
  checklist passed manually; the Playwright deep-link/rewrite coverage remains to be recorded
  against https://troparanking.vercel.app. Use `docs/DEPLOYMENT.md`.
- Hosted-origin CORS during PNG export. It is covered against local Storage by #5; repeat it
  on the deployed origin.
- Realtime tab-visibility resync after a long hidden interval (manual browser check).
- Self-serve account deletion: the `RESTRICT` policy is proven through the auth admin API,
  but the app exposes no deletion screen.
