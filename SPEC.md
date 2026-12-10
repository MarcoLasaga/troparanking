# SPEC — RANKED

**Product:** RANKED — a collaborative friend-ranking board (repo: `troparanking`)
**Status:** Implemented MVP, pending real-backend verification
**Last updated:** 2026-12-10 (open questions resolved)

## Summary

RANKED turns the group-chat ritual of ranking friends into one shared, live board. An owner creates a board, adds people and photos, and shares a link. Friends join as editors or viewers without filling in a sign-up form, drag people between tiers — or dive through the same ranking as an iceberg — and see each other's changes without reloading. The same dataset drives both views, and the finished board can be exported as an image.

## Problem

Friend groups already rank each other for fun: best aura, most likely to, who is actually S tier. The ranking is not the hard part. Keeping **one shared version** that everyone can shape at the same time is.

Today the ritual breaks down into workarounds:

- **Screenshots instead of a board.** One person makes a tier list, screenshots it, and posts it in the chat. Everyone else comments, but the artifact is already stale.
- **One editor at a time.** The common tier-list workflow is a single-player document. Passing a link around often produces copies or a turn-taking queue, not a shared board.
- **Sign-up friction or unsafe sharing.** Requiring accounts raises friction for casual participation. Handing out unrestricted edit access removes any control over who changes what.
- **The same group ranked twice.** A tier list and an iceberg are usually separate artifacts, so the group redoes the work for the second format.
- **No memory, no recovery.** A bad drag, an accidental clear, or a lost connection leaves no reliable history and no safe way to undo.

The result is a fun conversation scattered across images, duplicated lists, and lost edits — with no single live board the group can build together and share afterward.

### Who has the problem

| Role | What they need |
|---|---|
| **Owner / host** | Create a board quickly, add people and photos, invite the right people, keep control, and share the result. |
| **Editor** | Join from a link and rank people immediately, without creating an account. |
| **Viewer** | Watch the ranking and the activity without being able to change it. |
| **Casual guest** | Participate on a phone with as little setup as possible. |

## Goals

### Product goals

1. **Make ranking a shared, live activity.** Several people should be able to move cards on the same board at once and see each other's changes without refreshing, instead of passing screenshots around.
2. **Let people join with a link, not an account.** A participant should go from invitation link to editing in seconds. The owner should still be able to choose editor or viewer access, set the link's lifetime (72 hours by default) or a 1–100 join cap, and revoke it.
3. **Keep one ranking across two views.** Classic tier board and Iceberg must render the same state. A move in either view must be reflected in the other; there is no separate per-view ranking.
4. **Make permissions real, not cosmetic.** Owner, editor, and viewer are enforced by the database, not only hidden in the UI. Knowing a board's ID must not grant access.
5. **Make setup fast and visual.** Adding a group should feel like dropping in photos, not filling out a database. Bulk add, automatic image resizing, and sensible default tiers should get a board to a useful state quickly.
6. **Make collaboration recoverable.** Confirmed writes should survive reloads and reconnects. Failed writes should be visible and reversible. Concurrent edits should either merge safely or be rejected with a clear explanation, never silently overwrite someone else's work.
7. **Produce something worth sharing.** The group should be able to export the current view as an image and duplicate a board as a starting point for another ranking.
8. **Feel right on a phone and on a desktop.** Drag-and-drop must work with touch as well as a mouse, layouts must not overflow small screens, and the experience should respect light/dark preference and reduced motion.

### Technical goals

9. **Persist to a real backend.** Boards, tiers, friends, members, invitations, activity, and images live in Supabase Postgres and Storage, with Realtime used for live updates and presence.
10. **Be secure by default.** The browser uses only the public anon key. Row Level Security is deny-by-default, privileged writes go through checked SQL functions, invitation tokens are stored only as hashes, and images are private and served through short-lived signed URLs.
11. **Deploy as a static SPA.** The built app should run on a static host with SPA route rewrites and no custom server.
12. **Stay maintainable.** Typed React/TypeScript, Zod-validated inputs, focused API wrappers, and documented architecture/setup so the next change does not require reverse-engineering the whole stack.

## Non-goals

### Ranking model

- **No automatic, algorithmic, AI, or voting-based ranking.** Ordering is a manual social decision. There are no scores, weights, ELO, polls, or "generate my tier list" features.
- **No general-purpose tier-list builder.** The unit is a friend card with a name, description, and photo. There are no custom fields, custom item types, templates, weighted criteria, or arbitrary quantitative comparisons.
- **No multiple independent rankings per board.** A board has one ranking, expressed through Classic and Iceberg. There is no "alternate universe" ranking, saved comparison, or per-viewer private ordering.

### Social surface

- **No public social network.** No public board directory, discovery feed, follows, likes, comments, reactions, direct messages, or notifications.
- **No public profiles or searchable people.** Boards are private and invite-only; the product does not expose a directory of users or ranked people.
- **No moderation or consent tooling.** There is no reporting flow, age gating, content review queue, or mechanism to verify that a person consented to being ranked. The product boundary is private, invitation-based boards.

### Collaboration model

- **No rich-text or document co-editing.** No cursors, selections, comments anchored to text, or CRDT-based editing. Collaboration is limited to card moves, version-checked metadata edits, roster changes, and board settings.
- **No offline-first or peer-to-peer collaboration.** Real boards require a network connection and Supabase; there is no local-first sync engine or conflict-free offline queue.
- **No live analytics or dashboards.** No charts, ranking statistics, "who moved the most" reports, or exportable event streams.

### Identity and administration

- **No full account system.** No passwords, OAuth/social login, avatars, bios, or user profiles. Participants get an anonymous guest session; a guest may optionally link an email to keep access across devices.
- **No organizations, teams, SSO, custom roles, audit exports, or SLAs.** The role model is fixed at owner/editor/viewer.
- **No account recovery beyond the optional email link.** A guest who clears site data loses access to boards they own; that is a known limitation, not a support workflow.

### Content and media

- **Images only.** JPEG, PNG, and WebP cards are supported. No video, audio, GIFs, or arbitrary file attachments.
- **No image editor.** No cropping, filters, background removal, or manual markup. Uploads are resized automatically for storage.
- **No import or structured export.** No importer from other tier-list tools, and no JSON/CSV/API export. The shareable output is a PNG of the current view.

### Platform and operations

- **No native iOS, Android, macOS, or Windows apps.** This is a responsive web app.
- **No server-side rendering or public SEO pages.** Boards are behind authentication and are not intended to be indexed.
- **No internationalization.** The interface and content model are English-only for now.
- **No monetization.** No ads, payments, subscriptions, or paid tiers.
- **No push notifications or email digests.**

## Success criteria

A release is successful when:

1. **First-run flow:** a new owner can create a board, add at least 10 friends with photos, create an editor link, and have a second browser join and move a card — without filling in a sign-up form — in under five minutes.
2. **Live collaboration:** a confirmed move on one client appears on another client quickly (target: under two seconds on a normal connection) without a manual refresh.
3. **Concurrent safety:** two people moving different cards do not overwrite each other; a stale metadata edit is rejected with a clear conflict message rather than silently replacing newer content.
4. **Permission boundary:** a viewer cannot move cards, add friends, edit tiers, or write directly through the API; a stranger with only a board ID cannot read the board.
5. **Persistence:** reloading, reconnecting, or returning to the tab restores the latest confirmed state, and unsaved changes are visibly distinguished from saved ones.
6. **Invitation control:** invitation links default to 72 hours (with a per-link override), can be capped at 1–100 joins, and can be revoked; revoking with "remove members" removes the people who joined through that link; a viewer redeeming an editor link is upgraded but no link can demote an editor or owner; the raw token is never stored, sent in a query string, or logged.
7. **Build health:** `npm run typecheck` and `npm run build` pass, and the production build runs on a static host with SPA rewrites.

## Current state

### Implemented

- React/Vite/TypeScript SPA with landing, boards list, board, join, and sign-in routes.
- Classic tier board and Iceberg view driven by one board state.
- Supabase schema, RPCs, Row Level Security, cosmetic activity triggers, storage bucket, and Realtime publication.
- Owner/editor/viewer membership, hashed/expiring/use-capped/revocable invitation links, and guest sessions with email linking and magic-link sign-in.
- Exactly one owner per board enforced by a deferred database constraint, owner-only ownership transfer, and `RESTRICT` on owner-account deletion until ownership moves.
- Board creation with six default tiers, bulk friend add (up to 100 per call) with image upload/resize, card editing, tier editing/reordering, randomize, clear, undo/redo.
- Storage cleanup: triggers enqueue replaced, deleted, and board-deleted image paths; the browser has no DELETE policy on `storage.objects`; a failed per-file upload enqueues its path through `request_storage_cleanup`; the service-role worker re-checks references before deleting and has a reconcile mode.
- Idempotent mutations: request ids replay the original result (board, friends, tiers, invitation, layout), uploads reuse their generated path via upsert, and `mutation_log` is service-role-only and pruned.
- Conflict safety: `boards.version` for metadata, version-checked friend/tier content edits including undo/redo, locked `respace_tier`, and tier-reorder preconditions.
- Migration set 06–15: invitation lock/policy, hardening/retention, presence privacy, board version/respace, ownership, cosmetic activity, quotas/rate limits, storage delete policy, and no-op tier reorder.
- Quota and rate-limit enforcement: 500 friends, 30 tiers, 250 MB referenced images per board, 60 writes/min/user, with advisory-lock cap checks and grandfathering.
- Presence, activity panel, save/connection indicators, retry with backoff, reconnect resync. The activity feed is
  cosmetic, not an audit log: layout summaries are a generic `layout_applied` action, while server-verified
  friend/tier/member events stay distinct. It pages older rows by id and has a documented retention RPC.
- PNG export, board duplication, light/dark theme, mobile dock, touch drag configuration.
- Setup, architecture, and test-report docs.

### Verified

Verification is split by environment; `docs/TESTING.md` carries the command-level evidence.

- **Local SQL (PostgreSQL 16 and 17):** `npm run test:sql` applies `supabase/setup.sql` and all 19 migrations under stubbed auth/storage schemas. It exercises RLS and grants, invitations (lock, TTL, `max_uses`, upgrades), board/friend concurrency, ownership transfer and `RESTRICT`, private-presence policies, quotas/rate limits and grandfathering, cosmetic activity, storage cleanup/queue/worker RPCs, and the no-op tier reorder.
- **Local browser E2E (real local Supabase, serialized):** Playwright covers smoke, two-client Realtime/presence (`collaboration`), anonymous auth and email linking (`auth`), invitation and role boundaries (`access-control`), version conflicts and undo (`concurrency`), tier/friend editing (`board-editing`), bulk uploads/quotas (`bulk-add`), Storage images/cleanup (`images`), and the **five-minute first-run release gate** (`first-run`: ten photo friends, an editor link, and a second anonymous browser moving a card; measured **10.6 s** from board creation to the observed move). See `docs/TESTING.md` for the merged-tree result.
- **Hosted (2026-12-10):** all 19 migrations (through `20261210000015`) are applied to the canonical `Ranked` project, and the read-only post-push structural check in `supabase/snippets/issue-14-post-push-check.sql` returns PASS for every item (migrations 14/15 recorded, Storage delete policy removed, `reorder_tiers` no-op branch plus rate limit, `prune_mutation_log` and its scheduled retention job). The hosted behaviour suite also passes: invitation TTL/expiry/revoke/max_uses/upgrade, payload and retention hardening, board version/reorder/respace, ownership and `RESTRICT`, cosmetic activity, friend/tier/storage caps, grandfathering, 60 writes/min, and four two-session races. Hosted Realtime **Allow public access** is OFF (confirmed 2026-12-10), so private Presence is enforced. The app is deployed at **https://troparanking.vercel.app** (Vercel, built from the private fork) and the post-deploy checklist passed: SPA deep links with `Referrer-Policy: no-referrer`, bundle contains only the anon key, board defaults, real image upload/signed URL/refresh, Classic and Iceberg moves, two-session Realtime and Presence, viewer read-only then viewer→editor upgrade, image replacement and board delete cleaned up by the hosted worker, 390 px layout, and no console or page errors.
- **Build health:** `npm run typecheck`, `npm run typecheck:e2e`, and `npm run build` pass.
- **Mocked UI:** the historical headless checks against a mocked Supabase HTTP API are retained in `docs/TESTING.md` as mock-only evidence, not as release proof.

### Not verified / known gaps

- Hosted **email** sign-in and linking. Anonymous guest sessions are verified on the deployment; the hosted magic-link/email-linking path is verified locally against real GoTrue + Mailpit only, with disposable email users on hosted.
- Touch drag on **physical** phones. Automated mobile Chromium/WebKit coverage is tracked by #9; a real device remains a manual check.
- Image CORS during PNG export is covered locally with real Storage objects by #5; repeat it on the deployed origin. Deployment, SPA rewrites, and the rest of the post-deploy checklist are verified (see `docs/DEPLOYMENT.md`).

## Constraints and assumptions

- **Real mode requires a Supabase project.** The canonical project is the CLI-linked **Ranked** project (`fdtgvcgrmctivtozorqz`). Anonymous sign-ins must be enabled, `supabase/setup.sql` must be applied, and `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` must be set. They are enabled on the hosted project (2026-12-10).
- **The browser never holds a service-role key.** All privileged behavior must remain behind RLS and `SECURITY DEFINER` functions.
- **The app is a static SPA.** Hosts must rewrite unknown routes to `index.html`; there is no application server to add server-side sessions or SSR.
- **Guest identity is browser-bound.** Clearing site data or switching browsers loses the guest session unless an email is linked.
- **Current product limits:** 50 boards per owner, 500 friends and 30 tiers per board, 250 MB (262,144,000 bytes) of referenced images per board, 60 write operations per minute per user, 25 active invitation links per board (72-hour default lifetime, optional 1–100 join cap), 100 friends per bulk add, 15 MB source images, 5 MB stored images (resized to a 900 px max edge), and a 500-move cap per layout RPC.
- **Quota enforcement:** the database is authoritative. `create_board`/`duplicate_board`, `add_friends`, `add_tier`, and direct insert triggers use transaction-scoped advisory locks around count-then-insert, so concurrent calls cannot pass a cap. The storage cap counts only images referenced by `friends.image_path` and is checked when a path is attached; the browser pre-checks `get_board_quota()` before uploading because a static SPA cannot block the Storage request itself. Grandfathered boards above a cap keep their data and only have new additions blocked. The rate limiter is a fixed one-minute window per user charged once per mutating RPC or direct-write statement. Limit errors are `board_limit_reached`, `friend_limit_reached`, `tier_limit_reached`, `storage_limit_reached`, and `rate_limited`.
- **Image deletion is eventual.** Replaced/deleted paths are queued and removed by the scheduled `cleanup-storage` worker. If the worker is not deployed or scheduled, objects remain in the private bucket. The browser never deletes Storage objects.
- **Hosted schema.** Migrations 06–15 are applied to the canonical project and the post-push structural check passes. Local SQL and local browser E2E remain the release gate for new migrations; re-run the structural check after any future push.
- **Board access is membership-based.** A board UUID is not a secret and must never be treated as one.
- **Ownership is explicit and transferable.** Every board has exactly one owner membership matching `boards.owner_id`; an owner can transfer it to another existing member, and an account that still owns a board cannot be deleted until it transfers ownership or deletes the board.

## Decisions

Resolved 2026-12-10. These replace the former open questions and are the current product stance.

1. **Name — RANKED is final.** The public product name is **RANKED**. `troparanking` stays as the internal repository/package name only; no user-facing copy, docs, or metadata should use it as a brand.
2. **Audience — a small group of friends.** The first release targets one small friend group, shared privately by link. It is not a public launch, so acquisition, onboarding funnels, and campus/scale work are out of scope.
3. **Unit — friends only.** Boards remain specifically about ranking friends. No generalization to "rank people/things", custom item types, or templates.
4. **Consent and moderation — deferred.** Because use is private and invitation-based among friends, no reporting flow, takedown path, consent tooling, or age gating is in scope for now. Revisit only if the audience decision changes to a public release.
5. **Canonical backend — the CLI-linked Supabase project.** The source of truth for verifying the "not verified" items is the **Ranked** Supabase project (`fdtgvcgrmctivtozorqz`, linked in this repo via the Supabase CLI). Deployment target is not yet fixed; `vercel.json` is present, but no deployment is canonical until one is chosen.
