# Lane report — access (#7, #18, #19)

Status: **reported** (waiting for the serial E2E queue on the merged tree)

- Worktree: `/home/lance/orca/workspaces/troparanking/verify-access`
- Branch: `verify/invitations-access`
- Base commit: `489fcd9` (`docs(agents): add parallel rollout plan and serial E2E queue`)

## What changed

- `e2e/access-control.spec.ts` — 14 browser/API tests against the real local
  Supabase stack. Covers invitation lifecycle and policy (#7), viewer/stranger/
  editor boundaries (#7), presence privacy (#18), and ownership transfer plus
  owner-account deletion (#19).
- `e2e/support/access.ts` — lane-local helpers: invitations via RPC/UI, raw
  PostgREST/RPC calls with a guest JWT, expiry/revoke fixtures, storage signing,
  keyboard-based card moves, and a Node Realtime presence probe.
- `docs/agents/reports/access.md` — this report, including the proposed #16 doc
  text.

No application code, migrations, shared E2E helpers, Config, or docs outside
`docs/agents/reports/` were modified.

## Validation

Run from the lane worktree:

| Command | Result |
| --- | --- |
| `npm install` | up to date (176 packages audited) |
| `npm run typecheck` | pass |
| `npm run typecheck:e2e` | pass |
| `npm run build` | pass (`✓ built in 5.19s`) |
| `flock /home/lance/.tmp/ranked-e2e.lock -c 'E2E_PORT=5199 npm run test:e2e -- --workers=1 --project=desktop-chromium e2e/access-control.spec.ts'` | **14 passed, 0 failed (1.2m)** |

`E2E_PORT=5199` was required because `5173` and `5174` were already occupied
by long-running Vite dev servers outside the E2E lock (`/home/lance/Codes/troparanking`
and `/home/lance/orca/workspaces/troparanking/demo`). The default documented
command works when those ports are free. No Playwright command was run outside
the lock, and `supabase stop` was never run.

## Coverage

### #7 invitation lifecycle and policy

- Owner creates editor/viewer links through the Share dialog with label,
  expiry, and `max_uses`; the second/third contexts join via `/join/<token>`
  with a board display name and no account.
- Editor can move a card (keyboard-drag) and the edit persists; viewer sees the
  read-only banner and has no Add friend / Add tier / Edit tier / Clear /
  Delete controls.
- Expired, revoked, and bogus tokens show the exact user-facing messages.
- “Revoke and remove people” removes only the members admitted by that link.
- A non-owner member can leave and loses access.
- The owner list shows link status and `N of M joined`; the database shows
  `use_count`.
- Default TTL is ~72h; a 24h per-link override is applied; `max_uses` 0 and
  101 are rejected; the 26th active link is rejected at 25.
- Two concurrent redeems of a one-use link produce exactly one membership,
  one `invitation_exhausted` response, and `use_count = 1`; the exhausted link
  also shows the friendly message in the UI.
- A committed revoke or expiry blocks later redeems; a revoke raced against a
  redeem still leaves a later redeem rejected and `use_count <= 1`.
- `board_invitations.token_hash` equals SHA-256(token); the row JSON contains
  no raw token. `mutation_log` is not readable with the guest JWT.
- `/join/<token>` emits no token-bearing `Referer` (verified by navigating to a
  probe HTTP server) and loads only loopback resources.

### #7 permission boundaries

- Viewer direct writes fail through `friends`, `tiers`, and `boards`; RPCs
  `add_friends`, `apply_friend_layout`, `reorder_tiers`, and
  `create_invitation` return `forbidden`.
- Stranger with only the board UUID gets “No access to this board”; all five
  board-scoped selects return `[]`; image signing is denied while the owner’s
  signing succeeds.
- Editor cannot read/create/revoke invitations, change roles, transfer
  ownership, delete the board, or insert `board_members`/`board_activity`.
  The owner can still create an invitation and change a member role.
- Cross-board tier assignment (`tier_not_in_board`) and cross-board image paths
  (`image_not_in_board`) are rejected by the friend trigger.
- Removed member loses access after a refetch event and after reload; signing
  the board’s image now fails.

### #18 presence privacy

- Two members see each other in the presence stack; the presence label is the
  `board_members.display_name`, not the global/local display name.
- An editor’s added friend arrives live in the owner’s board (postgres changes
  still work on the private channel).
- A Node Realtime client using the guest JWT verifies:
  - a board member joins and tracks presence;
  - a non-member with the board UUID is rejected (`CHANNEL_ERROR`), sees no
    presence, and cannot track a spoofed entry;
  - a member of a different board is rejected on this board’s topic;
  - the same different-board member can join their own board topic;
  - a removed member is rejected when reconnecting, and their browser loses
    board access on reload.

### #19 ownership

- Non-owner transfer and transfer to a non-member are rejected.
- The owner can transfer through Settings → People; after transfer
  `boards.owner_id` matches exactly one owner membership, the old owner is an
  editor, and one `ownership_transferred` activity row is logged.
- The old owner loses the Danger zone and gains “Leave board”; the new owner
  gains owner controls.
- Deleting an owner account is blocked while it owns a board (service-role
  auth admin delete hits the `RESTRICT` FK), then succeeds after transfer; the
  board and its new owner remain.

## Defects and observations

No product-code defect was found. The initial local run had three test-side
failures; all were fixed in the spec/helper, not in `src/` or the schema:

1. Pointer drag used viewport coordinates for a card below the fold. The helper
   now uses dnd-kit’s keyboard sensor, which is stable at any viewport height.
2. `reorder_tiers` requires `p_request_id` under its current four-argument
   signature; the raw negative test now sends it.
3. A presence-only Node channel needs `presence.enabled: true` (or a presence
   listener) and a client `accessToken` hook. Without them the local Realtime
   server correctly rejects the join. The app already adds a presence listener,
   so this is a probe-harness detail.

Environment/documentation gaps worth recording:

- The Vite dev server does not emit the `Referrer-Policy` response header; the
  app provides `meta name="referrer" content="no-referrer"` in `index.html`, and
  `vercel.json` / `public/_headers` set the header for static hosts. The E2E
  test asserts the effective meta policy and the absence of a token-bearing
  `Referer`; it also asserts the header when a host supplies it. Deployed
  verification should confirm the header on #14.
- There is no self-serve account-deletion UI. The RESTRICT behaviour and the
  transfer-then-delete flow were proven through the service-role auth admin
  path (equivalent to what an account-deletion backend would do).
- Local Realtime exercises the policies, but the hosted “Allow public access”
  setting is still part of #14.

## Follow-ups

1. **#14 hosted rollout:** apply migrations 08/09/11, turn Realtime “Allow
   public access” off, and repeat the two-browser presence + owner-deletion
   checks on the hosted project. Confirm the `Referrer-Policy` header on the
   deployed host.
2. **#16 docs:** add the proposed section below to `docs/TESTING.md`; correct
   any remaining README/SPEC claim that a board UUID grants nothing without the
   Presence caveat/private-channel setting.
3. Optional product follow-up: expose or document an account-deletion flow
   that explains “transfer your boards first”. Today the policy is only visible
   through the failed deletion.
4. Consider adding `E2E_PORT` guidance to `docs/E2E.md` so a busy default port
   does not look like an E2E failure.

## Proposed doc text for #16 (`docs/TESTING.md`)

````markdown
## Access control and invitation lifecycle

`e2e/access-control.spec.ts` runs against the real local Supabase stack
(Postgres, RLS, Auth, Storage, Realtime and Mailpit) and is the release check
for SPEC success criteria 4 and 6.

```bash
flock /home/lance/.tmp/ranked-e2e.lock -c \
  'npm run test:e2e -- --workers=1 --project=desktop-chromium e2e/access-control.spec.ts'
```

Set `E2E_PORT` (for example `E2E_PORT=5199`) when another Vite server already
owns 5173. The suite starts local Supabase, resets the database, and serializes
with other E2E lanes through `/home/lance/.tmp/ranked-e2e.lock`. Never run
Playwright outside the lock and never run `supabase stop` while another lane is
active.

### Roles

| Capability | Owner | Editor | Viewer | Stranger with board UUID |
| --- | --- | --- | --- | --- |
| Read board, tiers, friends, members, activity | yes | yes | yes | no (`[]` via RLS) |
| Move/add/edit/delete friends and tiers | yes | yes | no (UI and PostgREST/RPC) | no |
| Upload/replace pictures, sign image URLs | yes | yes | read-only signing only | no |
| Create/read/revoke invitations | yes | no | no | no |
| Change member roles / remove members | yes | no | no | no |
| Transfer ownership | yes | no | no | no |
| Delete board | yes | no | no | no |

### Invitation policy

- Default TTL is 72 hours; the per-link override accepts 1–2160 hours.
- `max_uses` is optional and must be 1–100. It is checked under the invitation
  row lock, so two concurrent redeems of a one-use link admit exactly one
  person; the other receives `invitation_exhausted`.
- At most 25 unrevoked, unexpired links may exist per board; the 26th returns
  `too_many_invitations`.
- `use_count` counts new memberships only. Re-redeeming refreshes a display
  name; a viewer redeeming an editor link is upgraded without consuming a use;
  no link demotes an editor or owner.
- `board_invitations` stores only a SHA-256 `token_hash`; the raw token is
  returned once and intentionally cached only in the short-lived,
  client-inaccessible `mutation_log` replay row.
- `/join/<token>` relies on `Referrer-Policy: no-referrer` (meta tag in
  `index.html`; header in `vercel.json` / `public/_headers`) and loads no
  third-party resources.

### Presence privacy

Presence uses the private `board:<uuid>` channel. Realtime Authorization
evaluates the `realtime.messages` policies from migration
`20261210000009_presence_privacy.sql`, so only current members can join, read
presence, or track an entry. The local suite verifies this over a real
WebSocket; the hosted project must also turn **Realtime → Settings → Allow
public access** off (see `docs/REALTIME_PRESENCE.md` and #14).

A removed member keeps an already-connected channel until it reconnects or its
JWT refreshes; the member then loses board and presence access. Callers should
surface this short cache window in user-facing docs rather than promise
instant eviction.

### Ownership and owner deletion

Every board has exactly one `board_members.role = 'owner'`, matching
`boards.owner_id`. Ownership transfers only to an existing member through
`transfer_ownership`; the previous owner becomes an editor and exactly one
`ownership_transferred` activity row is written.

`boards.owner_id` is `ON DELETE RESTRICT`: deleting an owner account while it
still owns a board fails. Transfer or delete the board first. The app does not
expose a self-serve account-deletion screen yet; the policy is enforced by the
database and covered by `e2e/access-control.spec.ts` and
`supabase/tests/ownership.sql`.
````

### Status vocabulary

`queued` → `running` → `reported` → `merged` → `verified` / `blocked`

This lane is **reported**. The coordinator should mark it `verified` only after
the serial queue passes `e2e/access-control.spec.ts` on the merged tree.
