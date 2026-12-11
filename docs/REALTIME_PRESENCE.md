# Realtime Presence privacy

Board presence (the online avatars) runs on a **private** Supabase Realtime channel named
`board:<board uuid>`. A board UUID alone is not enough to read or publish presence: Realtime
Authorization evaluates Row Level Security on `realtime.messages` when the client joins the
channel.

## Hosted project setting

In the Supabase dashboard open **Realtime -> Settings** and turn **Allow public access** **OFF**.
This is required: the setting is what makes Realtime enforce private channels and the
`realtime.messages` policies. It is a hosted project setting, not a migration, so it cannot be
applied by `setup.sql` and is not changed automatically by this repository. On the hosted
**Ranked** project this was confirmed **OFF** on 2026-12-10.

## Database pieces

Migration `supabase/migrations/20261210000009_presence_privacy.sql` adds:

- `public.board_topic_id(text)` — accepts only `board:<uuid>` and returns the UUID; every other
  value (including hostile text) returns `NULL`. It never casts an unvalidated string to `uuid`.
- Two policies on `realtime.messages` (created only when that table and `realtime.topic()` exist):

```sql
create policy "ranked_presence_read"
on realtime.messages for select to authenticated
using (
  realtime.messages.extension = 'presence'
  and public.can_view(public.board_topic_id(realtime.topic()))
);

create policy "ranked_presence_track"
on realtime.messages for insert to authenticated
with check (
  realtime.messages.extension = 'presence'
  and public.can_view(public.board_topic_id(realtime.topic()))
);
```

`public.can_view` is the same membership check used by the table RLS, so an owner, editor, or
viewer of the board can join and publish presence; everyone else is denied. The client creates
the channel with `config: { private: true, presence: { key: userId } }` and publishes the
`board_members.display_name` for that board, not just the global profile name.

The migration is guarded with `to_regclass('realtime.messages')` / `to_regprocedure('realtime.topic()')`
so plain PostgreSQL 16/17 setup still works. The local SQL harness (`supabase/tests/bootstrap.sql`)
provides a minimal `realtime.messages` + `realtime.topic()` stub so the same policies are exercised
by `npm run test:sql`.

## Broadcast events

Live cursors and remote drag previews use the same private channel. Migration
`supabase/migrations/20261211000001_broadcast_policies.sql` adds read and write policies for
`extension = 'broadcast'`, with the same membership predicate as presence. The client-side
payload contracts, cadence, TTL, lifecycle, kill switches, mobile/reduced-motion behavior, and
manual two-browser checks are documented in `docs/LIVE_COLLABORATION.md`.

```sql
create policy "ranked_broadcast_read"
on realtime.messages for select to authenticated
using (
  realtime.messages.extension = 'broadcast'
  and public.can_view(public.board_topic_id(realtime.topic()))
);

create policy "ranked_broadcast_write"
on realtime.messages for insert to authenticated
with check (
  realtime.messages.extension = 'broadcast'
  and public.can_view(public.board_topic_id(realtime.topic()))
);
```

RLS can only see the `broadcast` extension, not the event name. Any board member may therefore
publish any broadcast event (`cursor`, `drag`, or anything else). Payloads are cosmetic and
**untrusted**: never use a broadcast payload for authorization, and take display name/color from
presence state rather than the message.

## Authorization cache and revocation

Realtime calculates and caches channel permissions for the life of the connection. It refreshes
them when the client joins a channel or sends a new JWT, but **not** on every message. Therefore:

- Removing a member or changing their board access does not evict an already-connected client
  instantly. The client keeps presence access until its channel reconnects or its JWT is refreshed.
- The client calls `supabase.realtime.setAuth()` before subscribing, when the auth session emits
  `TOKEN_REFRESHED` / `SIGNED_IN`, and when the channel reports an error and reconnects, so the
  newest token is used for re-authorization.
- Keep access tokens short-lived (Supabase's default expiry is one hour) to bound the window.
  A project can lower **Authentication -> Sessions -> JWT expiry** if a tighter window is needed.

This is an inherent Realtime behavior, not something the SQL policies can make instantaneous.

## Verification

Automated (`npm run test:sql`, `supabase/tests/presence.sql`):

- `board_topic_id` accepts `board:<uuid>` (upper or lower case) and returns `NULL` for malformed,
  suffixed, prefixed, empty, null, and injection-shaped input without raising.
- A board member can `select` presence and `insert` (track) presence on that board topic.
- A non-member who knows the board UUID reads zero presence rows and cannot insert a spoofed entry.
- A member of a different board reads zero rows on this board topic and cannot insert.
- A removed member, re-checked after the membership row is gone (the reconnect case), reads zero
  rows and cannot insert.
- Broadcast follows the same rules: a member can insert and read `broadcast` rows; a non-member
  and a member of another board read zero and cannot insert; malformed topics stay denied.
- The same member can still read the board row; non-members cannot, which is the table RLS that
  Postgres Changes uses for row updates.
- Both presence and both broadcast policies exist on `realtime.messages`, only `authenticated`
  may execute the parser, and the broadcast policies only apply to `authenticated`.

These checks run as database roles against the policies. They cannot prove what the Realtime
server does with a WebSocket, so the following remain **manual browser checks**:

1. Open one board in two browsers as two members. Both see each other's online avatar, and the
   avatar label matches each member's `board_members.display_name`. Row edits (card moves, tier
   changes) still arrive live.
2. In a third browser, sign in as a guest who is not a member and navigate to `/b/<board uuid>`.
   The board is denied by the table RLS and no presence avatars appear. (A raw
   `supabase.channel('board:<uuid>', { config: { private: true } })` join should fail with a
   channel error when public Realtime access is off.)
3. Remove one of the two members from the board in the first browser. The removed browser keeps
   its avatar until it reconnects; after a reload/reconnect (or JWT refresh) it loses access and
   its presence disappears.
4. As a member of a different board, try the first board's UUID. No presence is readable and no
   entry can be tracked.
