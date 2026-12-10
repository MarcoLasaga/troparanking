-- RANKED :: quotas (D8 = C, staged caps + rate limits)
--
-- Hard caps:
--   * 500 friends per board
--   * 30 tiers per board
--   * 250 MB (262 144 000 bytes) of referenced images per board
--   * 50 boards per owner (the existing cap, now serialized so two concurrent
--     creates cannot pass it)
--
-- Rate limit:
--   * 60 write operations per user per fixed one-minute window. Every mutating
--     RPC calls the limiter once. Direct PostgREST writes (friend moves/edits,
--     tier edits, board edits/deletes) hit a BEFORE row trigger that calls the
--     same limiter once per statement; the helper sets a transaction-local
--     flag so the RPC's own internal inserts/updates do not count again and
--     cascades from a rate-limited parent statement do not burn tokens.
--
-- Grandfathering:
--   No existing row is deleted or rewritten. Triggers only run on new writes.
--   A board already above a cap keeps all of its data and can still be edited,
--   but any write that would add more of the capped resource is rejected.
--
-- Storage accounting:
--   Only images currently referenced by `friends.image_path` count. The bytes
--   come from `storage.objects.metadata->>'size'` for those paths. Unreferenced
--   objects in the board prefix (failed uploads, leftovers) do not count.
--   A static SPA cannot stop the Storage upload itself before it happens, so
--   the client pre-checks `get_board_quota()` and the database authoritatively
--   checks at the moment a path is attached to a friend. A concurrent upload
--   can exist unreferenced until the client queues it or the reconcile worker
--   finds it; it never counts against another board and is removed without
--   deleting any referenced image.
--
-- Errors (all SQLSTATE P0001, matched by the client's error mapper):
--   friend_limit_reached / tier_limit_reached / storage_limit_reached /
--   board_limit_reached / rate_limited

-- --------------------------------------------------------------- rate limits
create table if not exists public.write_rate_limits (
  user_id      uuid not null references auth.users (id) on delete cascade,
  window_start timestamptz not null,
  writes       integer not null default 0 check (writes >= 0),
  primary key (user_id, window_start)
);

comment on table public.write_rate_limits is
  'Fixed one-minute write counters per user. Helpers only; no client role has table access.';

alter table public.write_rate_limits enable row level security;
revoke all on public.write_rate_limits from public, anon, authenticated;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'revoke all on public.write_rate_limits from service_role';
  end if;
end $$;

-- Counts one write against the caller's current one-minute window. The
-- transaction-scoped advisory lock serializes concurrent requests from the same
-- user, so two requests cannot both observe 59 and both become number 60.
create or replace function public.enforce_write_rate_limit()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_window timestamptz := date_trunc('minute', now());
  v_writes integer;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = 'P0001';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('ranked.writes:' || v_uid::text, 0));

  -- Very small table: each user only needs the current and maybe previous window.
  delete from public.write_rate_limits
   where user_id = v_uid
     and window_start < v_window - interval '2 minutes';

  insert into public.write_rate_limits (user_id, window_start, writes)
  values (v_uid, v_window, 1)
  on conflict (user_id, window_start) do update
    set writes = write_rate_limits.writes + 1
  returning writes into v_writes;

  if v_writes > 60 then
    raise exception 'rate_limited: at most 60 write operations per minute' using errcode = 'P0001';
  end if;

  -- The current statement has been charged. Internal rows written by this RPC
  -- and rows cascaded from this direct write must not charge the user again.
  perform set_config('ranked.rate_limited', 'on', true);
end $$;

-- BEFORE row trigger for direct PostgREST writes. Returns the row so the
-- operation continues; raising inside the helper aborts the statement.
create or replace function public.trg_write_rate_limit()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is not null
     and coalesce(current_setting('ranked.rate_limited', true), '') <> 'on' then
    perform public.enforce_write_rate_limit();
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end $$;

-- Names sort before the other row triggers so the limiter lock is taken first.
-- Every RPC takes the same lock before its quota locks, which keeps the lock
-- order consistent (rate -> board/friend/tier/storage).
drop trigger if exists friends_aa_rate on public.friends;
create trigger friends_aa_rate
  before insert or update or delete on public.friends
  for each row execute function public.trg_write_rate_limit();

drop trigger if exists tiers_aa_rate on public.tiers;
create trigger tiers_aa_rate
  before insert or update or delete on public.tiers
  for each row execute function public.trg_write_rate_limit();

drop trigger if exists boards_aa_rate on public.boards;
create trigger boards_aa_rate
  before insert or update or delete on public.boards
  for each row execute function public.trg_write_rate_limit();

-- --------------------------------------------------------------- quota helpers
-- Storage metadata is JSON supplied by Supabase Storage. Treat a missing or
-- malformed size as zero instead of breaking a write.
create or replace function public.storage_object_bytes(p_metadata jsonb)
returns bigint
language sql
immutable
as $$
  select case
    when coalesce(p_metadata ->> 'size', '') ~ '^[0-9]+$'
      then (p_metadata ->> 'size')::bigint
    else 0
  end
$$;

-- Referenced images only: a path counts when a friend row points at it.
create or replace function public.board_storage_usage(p_board uuid)
returns table (object_count bigint, total_bytes bigint)
language sql
stable
security definer
set search_path = public
as $$
  select count(o.id)::bigint,
         coalesce(sum(public.storage_object_bytes(o.metadata)), 0)::bigint
    from public.friends f
    join storage.objects o
      on o.bucket_id = 'friend-images' and o.name = f.image_path
   where f.board_id = p_board
$$;

create or replace function public.board_storage_bytes(p_board uuid)
returns bigint
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((select u.total_bytes from public.board_storage_usage(p_board) u), 0)
$$;

-- Total size of a set of paths about to be attached to friends. Paths that are
-- not visible in storage.objects yet contribute zero.
create or replace function public.storage_paths_bytes(p_board uuid, p_paths text[])
returns bigint
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(sum(public.storage_object_bytes(o.metadata)), 0)::bigint
    from storage.objects o
   where o.bucket_id = 'friend-images'
     and o.name = any (select distinct unnest(p_paths))
     and o.name like p_board::text || '/%'
$$;

create or replace function public.assert_board_capacity(p_owner uuid, p_adding integer default 1)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_adding integer := greatest(coalesce(p_adding, 1), 0);
  v_count integer;
begin
  if v_adding = 0 then
    return;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('ranked.boards:' || p_owner::text, 0));
  select count(*) into v_count from public.boards where owner_id = p_owner;
  if v_count + v_adding > 50 then
    raise exception 'board_limit_reached: an owner can have at most 50 boards' using errcode = 'P0001';
  end if;
end $$;

create or replace function public.assert_friend_capacity(p_board uuid, p_adding integer default 1)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_adding integer := greatest(coalesce(p_adding, 1), 0);
  v_count integer;
begin
  if v_adding = 0 then
    return;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('ranked.friends:' || p_board::text, 0));
  select count(*) into v_count from public.friends where board_id = p_board;
  if v_count + v_adding > 500 then
    raise exception 'friend_limit_reached: a board can hold at most 500 friends' using errcode = 'P0001';
  end if;
end $$;

create or replace function public.assert_tier_capacity(p_board uuid, p_adding integer default 1)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_adding integer := greatest(coalesce(p_adding, 1), 0);
  v_count integer;
begin
  if v_adding = 0 then
    return;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('ranked.tiers:' || p_board::text, 0));
  select count(*) into v_count from public.tiers where board_id = p_board;
  if v_count + v_adding > 30 then
    raise exception 'tier_limit_reached: a board can hold at most 30 tiers' using errcode = 'P0001';
  end if;
end $$;

-- p_old_path is excluded from current usage so a replacement is measured as
-- (used - old + new), not (used + new). p_new_bytes lets a batch check reserve
-- the whole batch before any row is inserted; when it is null the size is read
-- from storage.objects for p_new_path.
create or replace function public.assert_storage_capacity(
  p_board uuid,
  p_old_path text,
  p_new_path text,
  p_new_bytes bigint default null
) returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_used bigint;
  v_new bigint;
begin
  if p_new_path is null and coalesce(p_new_bytes, 0) <= 0 then
    return;
  end if;
  if p_new_path is not null and p_old_path is not null and p_new_path = p_old_path then
    return;
  end if;

  perform pg_advisory_xact_lock(hashtextextended('ranked.storage:' || p_board::text, 0));

  select coalesce(sum(public.storage_object_bytes(o.metadata)), 0)::bigint
    into v_used
    from public.friends f
    join storage.objects o
      on o.bucket_id = 'friend-images' and o.name = f.image_path
   where f.board_id = p_board
     and (p_old_path is null or f.image_path is distinct from p_old_path);

  if p_new_bytes is not null then
    v_new := greatest(p_new_bytes, 0);
  elsif p_new_path is not null then
    select coalesce(public.storage_object_bytes(o.metadata), 0)
      into v_new
      from storage.objects o
     where o.bucket_id = 'friend-images' and o.name = p_new_path
     limit 1;
    v_new := coalesce(v_new, 0);
  else
    v_new := 0;
  end if;

  if v_used + v_new > 262144000 then
    raise exception 'storage_limit_reached: a board can reference at most 250 MB of images' using errcode = 'P0001';
  end if;
end $$;

-- ---------------------------------------------------------------- quota triggers
-- The RPCs check the whole batch before inserting; these triggers are the
-- backstop for direct PostgREST inserts/updates. They never touch existing rows.
create or replace function public.trg_friends_quota()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    perform public.assert_friend_capacity(new.board_id, 1);
    if new.image_path is not null then
      perform public.assert_storage_capacity(new.board_id, null, new.image_path, null);
    end if;
  elsif tg_op = 'UPDATE' then
    if new.image_path is distinct from old.image_path and new.image_path is not null then
      perform public.assert_storage_capacity(new.board_id, old.image_path, new.image_path, null);
    end if;
  end if;
  return new;
end $$;

drop trigger if exists friends_quota on public.friends;
create trigger friends_quota
  before insert or update of image_path on public.friends
  for each row execute function public.trg_friends_quota();

create or replace function public.trg_tiers_quota()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.assert_tier_capacity(new.board_id, 1);
  return new;
end $$;

drop trigger if exists tiers_quota on public.tiers;
create trigger tiers_quota
  before insert on public.tiers
  for each row execute function public.trg_tiers_quota();

-- --------------------------------------------------------------- quota read RPC
-- One round trip for the client pre-check. Limits are repeated here as the
-- public contract for the UI; the enforcing helpers above use the same numbers.
create or replace function public.get_board_quota(p_board uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_usage record;
begin
  if not public.can_view(p_board) then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  select * into v_usage from public.board_storage_usage(p_board);

  return jsonb_build_object(
    'friend_count', (select count(*) from public.friends where board_id = p_board),
    'friend_limit', 500,
    'tier_count', (select count(*) from public.tiers where board_id = p_board),
    'tier_limit', 30,
    'storage_object_count', v_usage.object_count,
    'storage_bytes', v_usage.total_bytes,
    'storage_limit', 262144000,
    'rate_limit_per_minute', 60
  );
end $$;

-- ------------------------------------------------------------------- RPCs
-- Every mutating RPC calls the limiter once after validation and before its
-- first write. Replays return before this point, so a retried request id does
-- not consume a second token.

create or replace function public.create_board(
  p_name text,
  p_title text,
  p_display_name text,
  p_request_id uuid default null
) returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid;
  v_uid uuid := auth.uid();
  v_cached jsonb;
begin
  if v_uid is null then raise exception 'not_authenticated' using errcode = 'P0001'; end if;

  v_cached := public.claim_mutation(p_request_id, 'create_board');
  if v_cached is not null then
    return (v_cached #>> '{}')::uuid;
  end if;

  perform public.enforce_write_rate_limit();
  perform public.assert_board_capacity(v_uid, 1);

  insert into public.boards (name, title, owner_id)
  values (btrim(p_name), coalesce(nullif(btrim(p_title), ''), 'Ranking Our Friend Group'), v_uid)
  returning id into v_id;

  insert into public.board_members (board_id, user_id, role, display_name)
  values (v_id, v_uid, 'owner', coalesce(nullif(btrim(p_display_name), ''), 'Guest'));

  perform set_config('ranked.bulk', 'on', true);
  insert into public.tiers (board_id, name, label, color, position) values
    (v_id, 'S', 'LEGENDARY',      '#E2B14B', 1),
    (v_id, 'A', 'ELITE',          '#8FC27A', 2),
    (v_id, 'B', 'SOLID',          '#5BB5A2', 3),
    (v_id, 'C', 'MID',            '#6C9BD1', 4),
    (v_id, 'D', 'QUESTIONABLE',   '#A38BD0', 5),
    (v_id, 'F', 'ABSOLUTE CHAOS', '#D4707A', 6);
  perform set_config('ranked.bulk', 'off', true);

  perform public.log_activity(v_id, 'board_created', '{}'::jsonb);
  perform public.finish_mutation(p_request_id, to_jsonb(v_id));
  return v_id;
end $$;

create or replace function public.create_invitation(
  p_board uuid,
  p_role public.board_role,
  p_expires_hours integer default 72,
  p_label text default null,
  p_request_id uuid default null,
  p_max_uses integer default null
) returns table (id uuid, token text, expires_at timestamptz)
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_token text;
  v_id uuid;
  v_exp timestamptz;
  v_cached jsonb;
  v_result jsonb;
begin
  v_cached := public.claim_mutation(p_request_id, 'create_invitation');
  if v_cached is not null then
    return query
      select (v_cached->>'id')::uuid, v_cached->>'token', (v_cached->>'expires_at')::timestamptz;
    return;
  end if;

  if not public.is_owner(p_board) then raise exception 'forbidden' using errcode = '42501'; end if;
  if p_role not in ('editor', 'viewer') then raise exception 'invalid_role' using errcode = 'P0001'; end if;
  if p_expires_hours is null or p_expires_hours < 1 or p_expires_hours > 24 * 90 then
    raise exception 'invalid_expiry' using errcode = 'P0001';
  end if;
  if p_max_uses is not null and (p_max_uses < 1 or p_max_uses > 100) then
    raise exception 'invalid_max_uses' using errcode = 'P0001';
  end if;

  perform public.enforce_write_rate_limit();

  if (select count(*) from public.board_invitations i
       where i.board_id = p_board and i.revoked_at is null and i.expires_at > now()) >= 25 then
    raise exception 'too_many_invitations' using errcode = 'P0001';
  end if;

  v_token := replace(replace(replace(encode(extensions.gen_random_bytes(24), 'base64'), '+', '-'), '/', '_'), '=', '');
  v_exp := now() + make_interval(hours => p_expires_hours);

  insert into public.board_invitations (board_id, token_hash, role, label, created_by, expires_at, max_uses)
  values (p_board, encode(extensions.digest(v_token, 'sha256'), 'hex'), p_role,
          nullif(btrim(p_label), ''), auth.uid(), v_exp, p_max_uses)
  returning board_invitations.id into v_id;

  v_result := jsonb_build_object('id', v_id, 'token', v_token, 'expires_at', v_exp);
  perform public.finish_mutation(p_request_id, v_result);
  return query select v_id, v_token, v_exp;
end $$;

create or replace function public.redeem_invitation(p_token text, p_display_name text)
returns uuid
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_inv public.board_invitations;
  v_name text;
  v_uid uuid := auth.uid();
  v_existing public.board_role;
begin
  if v_uid is null then raise exception 'not_authenticated' using errcode = 'P0001'; end if;
  if p_token is null or char_length(p_token) < 20 or char_length(p_token) > 128 then
    raise exception 'invitation_invalid' using errcode = 'P0001';
  end if;

  -- Row lock first, exactly like revoke_invitation. A redeem either commits
  -- before the revoke or sees the committed revoked_at and fails.
  select * into v_inv from public.board_invitations
   where token_hash = encode(extensions.digest(p_token, 'sha256'), 'hex')
   for update;
  if not found then raise exception 'invitation_invalid' using errcode = 'P0001'; end if;
  if v_inv.revoked_at is not null then raise exception 'invitation_revoked' using errcode = 'P0001'; end if;
  if v_inv.expires_at <= now() then raise exception 'invitation_expired' using errcode = 'P0001'; end if;

  perform public.enforce_write_rate_limit();

  v_name := coalesce(nullif(btrim(p_display_name), ''), 'Guest');
  select role into v_existing from public.board_members where board_id = v_inv.board_id and user_id = v_uid;

  if v_existing is null then
    if v_inv.max_uses is not null and v_inv.use_count >= v_inv.max_uses then
      raise exception 'invitation_exhausted' using errcode = 'P0001';
    end if;

    insert into public.board_members (board_id, user_id, role, display_name, invitation_id)
    values (v_inv.board_id, v_uid, v_inv.role, v_name, v_inv.id);
    update public.board_invitations set use_count = use_count + 1 where id = v_inv.id;
    perform public.log_activity(v_inv.board_id, 'member_joined', jsonb_build_object('name', v_name, 'role', v_inv.role));
  elsif v_existing = 'viewer' and v_inv.role = 'editor' then
    -- Upgrade only. Never downgrade an existing editor/owner from a link. This is
    -- not a new membership, so use_count is left alone; log exactly one change.
    update public.board_members
       set role = 'editor', display_name = v_name
     where board_id = v_inv.board_id and user_id = v_uid;
    perform public.log_activity(v_inv.board_id, 'member_role_changed', jsonb_build_object(
      'name', v_name, 'role', 'editor', 'from', 'viewer', 'to', 'editor'));
  else
    update public.board_members set display_name = v_name where board_id = v_inv.board_id and user_id = v_uid;
  end if;
  return v_inv.board_id;
end $$;

create or replace function public.revoke_invitation(
  p_invitation uuid,
  p_remove_members boolean default false
) returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_board uuid;
  v_changed boolean;
begin
  -- Lock the invitation first, exactly like redeem_invitation.
  select board_id into v_board from public.board_invitations
   where id = p_invitation
   for update;
  if v_board is null then raise exception 'not_found' using errcode = 'P0001'; end if;
  if not public.is_owner(v_board) then raise exception 'forbidden' using errcode = '42501'; end if;

  perform public.enforce_write_rate_limit();

  update public.board_invitations
     set revoked_at = now()
   where id = p_invitation and revoked_at is null;
  v_changed := found;

  if p_remove_members then
    delete from public.board_members where invitation_id = p_invitation and role <> 'owner';
  end if;
  if v_changed then
    perform public.log_activity(v_board, 'invitation_revoked', jsonb_build_object('removed_members', p_remove_members));
  end if;
end $$;

create or replace function public.set_member_role(
  p_board uuid,
  p_user uuid,
  p_role public.board_role
) returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_owner(p_board) then raise exception 'forbidden' using errcode = '42501'; end if;
  if p_role not in ('editor', 'viewer') then raise exception 'invalid_role' using errcode = 'P0001'; end if;

  perform public.enforce_write_rate_limit();

  update public.board_members set role = p_role
   where board_id = p_board and user_id = p_user and role <> 'owner'
     and role is distinct from p_role;
  if found then
    perform public.log_activity(p_board, 'member_role_changed', jsonb_build_object(
      'name', (select display_name from public.board_members where board_id = p_board and user_id = p_user), 'role', p_role));
  end if;
end $$;

create or replace function public.remove_member(p_board uuid, p_user uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name text;
begin
  if p_user <> auth.uid() and not public.is_owner(p_board) then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  perform public.enforce_write_rate_limit();

  select display_name into v_name from public.board_members where board_id = p_board and user_id = p_user and role <> 'owner';
  delete from public.board_members where board_id = p_board and user_id = p_user and role <> 'owner';
  if v_name is not null then
    perform public.log_activity(p_board, 'member_removed', jsonb_build_object('name', v_name, 'self', p_user = auth.uid()));
  end if;
end $$;

create or replace function public.set_my_display_name(p_board uuid, p_name text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.enforce_write_rate_limit();
  update public.board_members set display_name = left(coalesce(nullif(btrim(p_name), ''), 'Guest'), 40)
   where board_id = p_board and user_id = auth.uid();
end $$;

create or replace function public.apply_friend_layout(
  p_board uuid,
  p_moves jsonb,
  p_action text default null,
  p_meta jsonb default '{}'::jsonb,
  p_request_id uuid default null
) returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cached jsonb;
begin
  v_cached := public.claim_mutation(p_request_id, 'apply_friend_layout');
  if v_cached is not null then
    return;
  end if;

  if not public.can_edit(p_board) then raise exception 'forbidden' using errcode = '42501'; end if;
  if p_moves is null or jsonb_typeof(p_moves) <> 'array' or jsonb_array_length(p_moves) > 500 then
    raise exception 'invalid_payload' using errcode = 'P0001';
  end if;
  if p_meta is not null
     and (jsonb_typeof(p_meta) <> 'object' or pg_column_size(p_meta) > 16384) then
    raise exception 'invalid_payload' using errcode = 'P0001';
  end if;

  perform public.enforce_write_rate_limit();
  perform set_config('ranked.bulk', 'on', true);

  update public.friends f
     set tier_id = x.tier_id, "position" = x."position"
    from jsonb_to_recordset(p_moves) as x (id uuid, tier_id uuid, "position" double precision)
   where f.id = x.id and f.board_id = p_board;

  perform set_config('ranked.bulk', 'off', true);
  if p_action is not null then
    perform public.log_activity(p_board, 'layout_applied', jsonb_build_object(
      'scope', 'friends',
      'count', jsonb_array_length(p_moves)
    ));
  end if;

  perform public.finish_mutation(p_request_id, '{}'::jsonb);
end $$;

create or replace function public.reorder_tiers(
  p_board uuid,
  p_order uuid[],
  p_expected_order uuid[],
  p_request_id uuid
) returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cached jsonb;
  v_current uuid[];
  v_count integer;
begin
  v_cached := public.claim_mutation(p_request_id, 'reorder_tiers');
  if v_cached is not null then
    return;
  end if;

  if not public.can_edit(p_board) then raise exception 'forbidden' using errcode = '42501'; end if;

  perform public.enforce_write_rate_limit();

  -- Lock every tier of the board so the precondition check and the write see
  -- one state. Lock order is deterministic to avoid deadlocks between reorders.
  perform 1 from public.tiers t where t.board_id = p_board order by t.id for update;

  select count(*) into v_count from public.tiers where board_id = p_board;
  if coalesce(cardinality(p_order), 0) <> v_count
     or (select count(distinct x) from unnest(p_order) x) <> v_count
     or exists (
       select 1 from unnest(p_order) x
        where not exists (
          select 1 from public.tiers t where t.id = x and t.board_id = p_board
        )
     ) then
    raise exception 'invalid_payload' using errcode = 'P0001';
  end if;

  select array_agg(t.id order by t."position", t.id) into v_current
    from public.tiers t
   where t.board_id = p_board;

  if p_expected_order is not null and v_current is distinct from p_expected_order then
    raise exception 'tier_order_conflict' using errcode = 'P0001';
  end if;

  update public.tiers t set "position" = o.ord
    from unnest(p_order) with ordinality as o (id, ord)
   where t.id = o.id and t.board_id = p_board;

  perform public.log_activity(p_board, 'layout_applied', jsonb_build_object(
    'scope', 'tiers',
    'count', coalesce(array_length(p_order, 1), 0)
  ));

  perform public.finish_mutation(p_request_id, '{}'::jsonb);
end $$;

-- Compatibility entry point for callers that do not send an expected order.
create or replace function public.reorder_tiers(
  p_board uuid,
  p_order uuid[],
  p_request_id uuid default null
) returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.reorder_tiers(p_board, p_order, null::uuid[], p_request_id);
end $$;

create or replace function public.duplicate_board(
  p_source uuid,
  p_name text,
  p_request_id uuid default null
) returns table (new_board uuid, friend_id uuid, source_path text)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_new uuid;
  v_uid uuid := auth.uid();
  v_map jsonb := '{}'::jsonb;
  v_t record;
  v_f record;
  v_tid uuid;
  v_fid uuid;
  v_dn text;
  v_any boolean := false;
  v_rows jsonb := '[]'::jsonb;
  v_cached jsonb;
begin
  if v_uid is null then raise exception 'not_authenticated' using errcode = 'P0001'; end if;

  v_cached := public.claim_mutation(p_request_id, 'duplicate_board');
  if v_cached is not null then
    return query
      select x.new_board, x.friend_id, x.source_path
        from jsonb_to_recordset(v_cached) as x (new_board uuid, friend_id uuid, source_path text);
    return;
  end if;

  if not public.can_view(p_source) then raise exception 'forbidden' using errcode = '42501'; end if;

  perform public.enforce_write_rate_limit();
  perform public.assert_board_capacity(v_uid, 1);

  -- A copy is a new board, so it must fit the new caps even when the source is
  -- grandfathered above one. Fail before creating anything.
  if (select count(*) from public.tiers where board_id = p_source) > 30 then
    raise exception 'tier_limit_reached: a board can hold at most 30 tiers' using errcode = 'P0001';
  end if;
  if (select count(*) from public.friends where board_id = p_source) > 500 then
    raise exception 'friend_limit_reached: a board can hold at most 500 friends' using errcode = 'P0001';
  end if;
  if public.board_storage_bytes(p_source) > 262144000 then
    raise exception 'storage_limit_reached: a board can reference at most 250 MB of images' using errcode = 'P0001';
  end if;

  select display_name into v_dn from public.board_members where board_id = p_source and user_id = v_uid;
  insert into public.boards (name, title, description, owner_id, settings)
  select coalesce(nullif(btrim(p_name), ''), left(b.name, 70) || ' copy'), b.title, b.description, v_uid, b.settings
    from public.boards b where b.id = p_source
  returning id into v_new;

  insert into public.board_members (board_id, user_id, role, display_name)
  values (v_new, v_uid, 'owner', coalesce(v_dn, 'Guest'));

  perform set_config('ranked.bulk', 'on', true);
  for v_t in select * from public.tiers where board_id = p_source order by position loop
    insert into public.tiers (board_id, name, label, color, position)
    values (v_new, v_t.name, v_t.label, v_t.color, v_t.position) returning id into v_tid;
    v_map := v_map || jsonb_build_object(v_t.id::text, v_tid::text);
  end loop;

  for v_f in select * from public.friends where board_id = p_source order by position loop
    insert into public.friends (board_id, name, description, image_path, tier_id, position, created_by)
    values (v_new, v_f.name, v_f.description, null,
            case when v_f.tier_id is null then null else (v_map ->> v_f.tier_id::text)::uuid end,
            v_f.position, v_uid)
    returning id into v_fid;
    if v_f.image_path is not null then
      v_any := true;
      v_rows := v_rows || jsonb_build_object(
        'new_board', v_new, 'friend_id', v_fid, 'source_path', v_f.image_path);
    end if;
  end loop;
  perform set_config('ranked.bulk', 'off', true);

  perform public.log_activity(v_new, 'board_created', jsonb_build_object('duplicated', true));
  if not v_any then
    v_rows := jsonb_build_array(jsonb_build_object('new_board', v_new, 'friend_id', null, 'source_path', null));
  end if;

  perform public.finish_mutation(p_request_id, v_rows);
  return query
    select x.new_board, x.friend_id, x.source_path
      from jsonb_to_recordset(v_rows) as x (new_board uuid, friend_id uuid, source_path text);
end $$;

create or replace function public.add_friends(
  p_board uuid,
  p_items jsonb,
  p_request_id uuid default null
) returns setof public.friends
language plpgsql
security definer
set search_path = public
as $$
declare
  v_n integer;
  v_cached jsonb;
  v_result jsonb;
  v_paths text[];
begin
  v_cached := public.claim_mutation(p_request_id, 'add_friends');
  if v_cached is not null then
    return query select * from jsonb_populate_recordset(null::public.friends, v_cached);
    return;
  end if;

  if not public.can_edit(p_board) then raise exception 'forbidden' using errcode = '42501'; end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' then
    raise exception 'invalid_payload' using errcode = 'P0001';
  end if;
  v_n := jsonb_array_length(p_items);
  if v_n < 1 or v_n > 100 then raise exception 'invalid_payload' using errcode = 'P0001'; end if;

  perform public.enforce_write_rate_limit();
  perform public.assert_friend_capacity(p_board, v_n);

  select array_agg(x.image_path)
    into v_paths
    from jsonb_to_recordset(p_items) as x (name text, image_path text, "position" double precision)
   where x.image_path is not null;
  if v_paths is not null then
    perform public.assert_storage_capacity(
      p_board, null, null, public.storage_paths_bytes(p_board, v_paths));
  end if;

  if v_n > 1 then perform set_config('ranked.bulk', 'on', true); end if;

  with ins as (
    insert into public.friends (board_id, name, image_path, tier_id, position, created_by)
    select p_board, left(btrim(x.name), 60), x.image_path, null, x."position", auth.uid()
      from jsonb_to_recordset(p_items) as x (name text, image_path text, "position" double precision)
    returning *
  )
  select coalesce(jsonb_agg(to_jsonb(ins)), '[]'::jsonb) into v_result
    from ins;

  if v_n > 1 then
    perform set_config('ranked.bulk', 'off', true);
    perform public.log_activity(p_board, 'friends_added', jsonb_build_object(
      'count', v_n,
      'names', (select coalesce(jsonb_agg(y.name), '[]'::jsonb)
                  from (select name from jsonb_to_recordset(p_items) as z (name text) limit 3) y)));
  end if;

  perform public.finish_mutation(p_request_id, v_result);
  return query select * from jsonb_populate_recordset(null::public.friends, v_result);
end $$;

create or replace function public.add_tier(
  p_board uuid,
  p_name text,
  p_label text,
  p_color text,
  p_position double precision,
  p_request_id uuid default null
) returns public.tiers
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.tiers;
  v_cached jsonb;
begin
  v_cached := public.claim_mutation(p_request_id, 'add_tier');
  if v_cached is not null then
    return jsonb_populate_record(null::public.tiers, v_cached);
  end if;

  if not public.can_edit(p_board) then raise exception 'forbidden' using errcode = '42501'; end if;

  perform public.enforce_write_rate_limit();
  perform public.assert_tier_capacity(p_board, 1);

  insert into public.tiers (board_id, name, label, color, position)
  values (p_board, btrim(p_name), coalesce(p_label, ''), p_color, p_position)
  returning * into v_row;

  perform public.finish_mutation(p_request_id, to_jsonb(v_row));
  return v_row;
end $$;

create or replace function public.request_storage_cleanup(
  p_board uuid,
  p_paths text[]
) returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_path text;
  v_count integer;
begin
  if not public.can_edit(p_board) then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  v_count := coalesce(array_length(p_paths, 1), 0);
  if v_count = 0 then
    return;
  end if;
  if v_count > 100 then
    raise exception 'invalid_payload' using errcode = 'P0001';
  end if;

  -- Cleanup is deliberately not rate-limited. The path that failed was already
  -- uploaded, and the row write that failed may itself be the 61st write in the
  -- minute; charging cleanup again would leave the object orphaned. The helper
  -- only accepts paths under a board the caller can edit, and the worker still
  -- checks references before deleting.

  foreach v_path in array p_paths loop
    if v_path is null
       or char_length(v_path) > 512
       or v_path !~ ('^' || p_board::text || '/[A-Za-z0-9][A-Za-z0-9._-]*$') then
      raise exception 'invalid_path' using errcode = 'P0001';
    end if;
    perform public.enqueue_image_cleanup(v_path, p_board, 'client_requested');
  end loop;
end $$;

-- -------------------------------------------------------------- privileges
revoke all on function public.enforce_write_rate_limit() from public, anon, authenticated;
revoke all on function public.trg_write_rate_limit() from public, anon, authenticated;
revoke all on function public.storage_object_bytes(jsonb) from public, anon, authenticated;
revoke all on function public.board_storage_usage(uuid) from public, anon, authenticated;
revoke all on function public.board_storage_bytes(uuid) from public, anon, authenticated;
revoke all on function public.storage_paths_bytes(uuid, text[]) from public, anon, authenticated;
revoke all on function public.assert_board_capacity(uuid, integer) from public, anon, authenticated;
revoke all on function public.assert_friend_capacity(uuid, integer) from public, anon, authenticated;
revoke all on function public.assert_tier_capacity(uuid, integer) from public, anon, authenticated;
revoke all on function public.assert_storage_capacity(uuid, text, text, bigint) from public, anon, authenticated;
revoke all on function public.trg_friends_quota() from public, anon, authenticated;
revoke all on function public.trg_tiers_quota() from public, anon, authenticated;

revoke all on function public.get_board_quota(uuid) from public, anon;
grant execute on function public.get_board_quota(uuid) to authenticated;

-- `create or replace` keeps these grants, but re-state them so a fresh project
-- and a re-run of setup.sql end in the same place.
do $$
declare fn text;
begin
  foreach fn in array array[
    'create_board(text,text,text,uuid)',
    'create_invitation(uuid,public.board_role,integer,text,uuid,integer)',
    'redeem_invitation(text,text)',
    'revoke_invitation(uuid,boolean)',
    'set_member_role(uuid,uuid,public.board_role)',
    'remove_member(uuid,uuid)',
    'set_my_display_name(uuid,text)',
    'apply_friend_layout(uuid,jsonb,text,jsonb,uuid)',
    'reorder_tiers(uuid,uuid[],uuid[],uuid)',
    'reorder_tiers(uuid,uuid[],uuid)',
    'duplicate_board(uuid,text,uuid)',
    'add_friends(uuid,jsonb,uuid)',
    'add_tier(uuid,text,text,text,double precision,uuid)',
    'request_storage_cleanup(uuid,text[])'
  ] loop
    execute format('revoke all on function public.%s from public, anon', fn);
    execute format('grant execute on function public.%s to authenticated', fn);
  end loop;
end $$;
