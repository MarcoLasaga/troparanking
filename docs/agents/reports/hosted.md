# Hosted verification report — migrations 06–15 (#14 / #21)

Date: 2026-12-10
Project: linked **Ranked** (`fdtgvcgrmctivtozorqz`, production)
Scope: hosted behaviour for schema hardening, presence, concurrency, enrichment, and quotas.

## Method

- `npx supabase db query --remote` runs as `postgres`; `--read-only` runs as
  `supabase_read_only_user`. Both were used.
- `auth.uid()` was supplied per statement with
  `set_config('request.jwt.claim.sub', '<uuid>', true)`.
- The transactional suites create disposable users, boards, tiers, friends, invitations,
  activity, mutation-log rows, and Storage metadata rows, assert behaviour, and end in
  `rollback`. Nothing from those suites persists.
- The four two-session races use committed disposable fixtures because a second connection
  must see them. They use fixed `c0…`/`c1…` UUIDs and a cleanup script that deletes the
  boards, mutation-log rows, rate counters, and users. Cleanup was run before and after the
  race suite.
- Rate-limit assertions reset `ranked.rate_limited` before each simulated direct write,
  because the helper intentionally suppresses the limiter for internal rows inside the same
  transaction. Separate `db query` connections behave like separate PostgREST statements.

## Structural audit (read-only)

All present:

- indexes `idx_boards_owner`, `idx_activity_actor`, `idx_friends_created_by`,
  `idx_invitations_created_by`, `idx_members_invitation`, `idx_friends_board_position`;
- constraints `boards_settings_valid`, `board_activity_metadata_valid`,
  `boards_owner_id_fkey` with `ON DELETE RESTRICT`;
- private Realtime policies `ranked_presence_read` and `ranked_presence_track`;
- `prune_mutation_log` and `prune_board_activity` execute denied to `anon` and
  `authenticated`;
- `board_topic_id` accepts `board:<uuid>` and returns NULL for malformed, suffixed, and empty
  topics;
- zero boards violate the one-owner invariant;
- quota objects/triggers: `write_rate_limits`, `friends_quota`, `tiers_quota`,
  `friends_aa_rate`, `tiers_aa_rate`, `boards_aa_rate`.

## Transactional suites

| Suite | Assertions | Result |
|---|---|---|
| Invitations, hardening, activity | 38 | all pass |
| Board version, reorder, respace, ownership | 35 | all pass |
| Caps, storage quota, grandfathering, rate limits | 23 | all pass |

Highlights:

- Invitation default TTL measured 72h; expired, revoked, invalid, and exhausted links fail
  with the documented errors; viewer→editor upgrade works and a later viewer link does not
  demote; editors cannot revoke.
- `add_friends` / `apply_friend_layout` reject null, non-array, oversized, and malformed
  metadata with `invalid_payload`.
- Mutation-log and activity retention clamp to the one-day floor and keep recent rows.
- Board version bumps only for visible changes; stale board/tier edits affect zero rows;
  reorder expects the exact order; respace gives 1024/2048/3072 spacing, replays without
  rewriting, handles the unranked container, and logs no activity.
- Ownership transfer swaps both roles atomically; non-owners and non-members are rejected;
  direct second-owner/demotion/delete attempts hit `board_owner_invariant`; deleting an owner
  with a board is blocked by `RESTRICT`.
- Layout activity is server-derived `layout_applied`; caller actions are ignored; no
  `tiers_reordered`; a no-op reorder logs nothing and its retry replays cleanly.
- 500 friends and 30 tiers are accepted, the 501st/31st is rejected through both direct
  inserts and RPCs; 250 MB is counted from referenced Storage metadata; replacement and
  deletion recalculate; grandfathered boards can delete but not add; an over-cap duplicate is
  rejected; the 61st write in a minute fails with `rate_limited`; the next window recovers;
  users have independent buckets; a retried request id consumes one slot and creates one row.

## Two-session races

| Race | Observation | Result |
|---|---|---|
| Revoke vs redeem | redeem waited ~9s on the invitation row lock, then failed `invitation_revoked`; no membership row | pass |
| Friend cap at 499 | exactly one `add_friends` won; 500 friends total and one `friend_limit_reached` | pass |
| Tier cap at 29 | exactly one `add_tier` won; 30 tiers total and one `tier_limit_reached` | pass |
| Respace vs move | move waited ~7s, then applied; the moved card stayed unranked at position 42 while the other rows kept 1024/3072 | pass |

## Cleanup and background health

- After cleanup: 0 boards, friends, tiers, users, queue rows, rate rows, and mutation-log
  rows with the fixture prefix.
- `cron.job` contains `cleanup-storage` (minute), `cleanup-storage-reconcile` (daily), and
  `prune-mutation-log` (`30 3 * * *`).
- Recent cleanup runs succeeded; `net._http_response` returned HTTP 200 on five consecutive
  minutes; `storage_cleanup_queue` has 0 pending rows.
- `prune_mutation_log(7)` returned 0 rows.

## Notes

- No production code or migration changes were needed.
- The checks exercise the deployed hosted schema, not a mock. Local `npm run test:sql`
  remains the repeatable PG16/PG17 suite; these hosted checks are the one-off release gate.
- Docs updated in `SPEC.md`, `README.md`, `docs/TESTING.md`, and this report.
