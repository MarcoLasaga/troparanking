-- RANKED :: idempotent mutations
-- A retried write must not create a second board/friend/tier/invitation or log
-- duplicate activity. The client sends one request id per user action and
-- reuses it across retries. The first caller executes; a replay returns the
-- stored result without touching the data again.
--
-- Only the SQL functions use this table. It is never exposed to clients.

create table if not exists public.mutation_log (
  user_id    uuid not null references auth.users (id) on delete cascade,
  request_id uuid not null,
  operation  text not null,
  status     text not null default 'pending' check (status in ('pending', 'succeeded')),
  result     jsonb,
  created_at timestamptz not null default now(),
  primary key (user_id, request_id)
);

comment on table public.mutation_log is
  'Idempotency records for RPC mutations. Holds replay results, including short-lived invitation tokens. Never exposed to clients.';
comment on column public.mutation_log.result is
  'JSON result returned to a retry. Void mutations store an empty object.';

create index if not exists idx_mutation_log_created
  on public.mutation_log (created_at);

alter table public.mutation_log enable row level security;
revoke all on public.mutation_log from public, anon, authenticated;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'revoke all on public.mutation_log from service_role';
  end if;
end $$;

-- Returns NULL when this caller owns the mutation and must execute it.
-- Returns the stored result when the same user already completed it.
-- The INSERT waits for a concurrent caller with the same key, so one of them
-- wins and the other replays the committed result.
create or replace function public.claim_mutation(
  p_request_id uuid,
  p_operation text
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_inserted boolean;
  v_row public.mutation_log;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = 'P0001';
  end if;
  if p_request_id is null then
    return null;
  end if;

  insert into public.mutation_log (user_id, request_id, operation)
  values (v_uid, p_request_id, coalesce(nullif(p_operation, ''), 'unknown'))
  on conflict (user_id, request_id) do nothing
  returning true into v_inserted;

  if coalesce(v_inserted, false) then
    return null;
  end if;

  select * into v_row
    from public.mutation_log
   where user_id = v_uid and request_id = p_request_id;

  if not found then
    raise exception 'mutation_replay_lost' using errcode = 'P0001';
  end if;
  if v_row.operation <> coalesce(nullif(p_operation, ''), 'unknown') then
    raise exception 'request_id_reused' using errcode = 'P0001';
  end if;
  if v_row.status <> 'succeeded' then
    raise exception 'mutation_incomplete' using errcode = 'P0001';
  end if;
  return coalesce(v_row.result, '{}'::jsonb);
end $$;

create or replace function public.finish_mutation(
  p_request_id uuid,
  p_result jsonb default '{}'::jsonb
) returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_request_id is null then
    return;
  end if;
  update public.mutation_log
     set result = coalesce(p_result, '{}'::jsonb),
         status = 'succeeded'
   where user_id = auth.uid()
     and request_id = p_request_id;
end $$;

revoke all on function public.claim_mutation(uuid, text) from public, anon, authenticated;
revoke all on function public.finish_mutation(uuid, jsonb) from public, anon, authenticated;

-- ------------------------------------------------------------------ boards
drop function if exists public.create_board(text, text, text);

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
  v_count integer;
  v_cached jsonb;
begin
  if v_uid is null then raise exception 'not_authenticated' using errcode = 'P0001'; end if;

  v_cached := public.claim_mutation(p_request_id, 'create_board');
  if v_cached is not null then
    return (v_cached #>> '{}')::uuid;
  end if;

  select count(*) into v_count from public.boards where owner_id = v_uid;
  if v_count >= 50 then raise exception 'board_limit_reached' using errcode = 'P0001'; end if;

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

-- ------------------------------------------------------------- invitations
drop function if exists public.create_invitation(uuid, public.board_role, integer, text);

create or replace function public.create_invitation(
  p_board uuid,
  p_role public.board_role,
  p_expires_hours integer default 168,
  p_label text default null,
  p_request_id uuid default null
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
  if (select count(*) from public.board_invitations i
       where i.board_id = p_board and i.revoked_at is null and i.expires_at > now()) >= 25 then
    raise exception 'too_many_invitations' using errcode = 'P0001';
  end if;

  v_token := replace(replace(replace(encode(extensions.gen_random_bytes(24), 'base64'), '+', '-'), '/', '_'), '=', '');
  v_exp := now() + make_interval(hours => p_expires_hours);

  insert into public.board_invitations (board_id, token_hash, role, label, created_by, expires_at)
  values (p_board, encode(extensions.digest(v_token, 'sha256'), 'hex'), p_role, nullif(btrim(p_label), ''), auth.uid(), v_exp)
  returning board_invitations.id into v_id;

  v_result := jsonb_build_object('id', v_id, 'token', v_token, 'expires_at', v_exp);
  perform public.finish_mutation(p_request_id, v_result);
  return query select v_id, v_token, v_exp;
end $$;

-- --------------------------------------------------------------- duplicate
drop function if exists public.duplicate_board(uuid, text);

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
  if (select count(*) from public.boards where owner_id = v_uid) >= 50 then
    raise exception 'board_limit_reached' using errcode = 'P0001';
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

-- -------------------------------------------------------------- friend RPCs
drop function if exists public.add_friends(uuid, jsonb);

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
begin
  v_cached := public.claim_mutation(p_request_id, 'add_friends');
  if v_cached is not null then
    return query select * from jsonb_populate_recordset(null::public.friends, v_cached);
    return;
  end if;

  if not public.can_edit(p_board) then raise exception 'forbidden' using errcode = '42501'; end if;
  if jsonb_typeof(p_items) <> 'array' then raise exception 'invalid_payload' using errcode = 'P0001'; end if;
  v_n := jsonb_array_length(p_items);
  if v_n < 1 or v_n > 100 then raise exception 'invalid_payload' using errcode = 'P0001'; end if;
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

drop function if exists public.apply_friend_layout(uuid, jsonb, text, jsonb);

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
  if jsonb_typeof(p_moves) <> 'array' or jsonb_array_length(p_moves) > 500 then
    raise exception 'invalid_payload' using errcode = 'P0001';
  end if;
  perform set_config('ranked.bulk', 'on', true);

  update public.friends f
     set tier_id = x.tier_id, "position" = x."position"
    from jsonb_to_recordset(p_moves) as x (id uuid, tier_id uuid, "position" double precision)
   where f.id = x.id and f.board_id = p_board;

  perform set_config('ranked.bulk', 'off', true);
  if p_action in ('rankings_randomized', 'rankings_cleared', 'rankings_restored') then
    perform public.log_activity(p_board, p_action, coalesce(p_meta, '{}'::jsonb));
  end if;

  perform public.finish_mutation(p_request_id, '{}'::jsonb);
end $$;

-- ---------------------------------------------------------------- tier RPCs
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

  insert into public.tiers (board_id, name, label, color, position)
  values (p_board, btrim(p_name), coalesce(p_label, ''), p_color, p_position)
  returning * into v_row;

  perform public.finish_mutation(p_request_id, to_jsonb(v_row));
  return v_row;
end $$;

drop function if exists public.reorder_tiers(uuid, uuid[]);

create or replace function public.reorder_tiers(
  p_board uuid,
  p_order uuid[],
  p_request_id uuid default null
) returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cached jsonb;
begin
  v_cached := public.claim_mutation(p_request_id, 'reorder_tiers');
  if v_cached is not null then
    return;
  end if;

  if not public.can_edit(p_board) then raise exception 'forbidden' using errcode = '42501'; end if;
  update public.tiers t set position = o.ord
    from unnest(p_order) with ordinality as o (id, ord)
   where t.id = o.id and t.board_id = p_board;
  perform public.log_activity(p_board, 'tiers_reordered', '{}'::jsonb);

  perform public.finish_mutation(p_request_id, '{}'::jsonb);
end $$;

-- ------------------------------------------------ activity de-duplication
-- These RPCs keep their signatures; they simply avoid logging a second time
-- when the state did not change.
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
  update public.board_members set role = p_role
   where board_id = p_board and user_id = p_user and role <> 'owner'
     and role is distinct from p_role;
  if found then
    perform public.log_activity(p_board, 'member_role_changed', jsonb_build_object(
      'name', (select display_name from public.board_members where board_id = p_board and user_id = p_user), 'role', p_role));
  end if;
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
  select board_id into v_board from public.board_invitations where id = p_invitation;
  if v_board is null then raise exception 'not_found' using errcode = 'P0001'; end if;
  if not public.is_owner(v_board) then raise exception 'forbidden' using errcode = '42501'; end if;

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

-- ------------------------------------------------------------- privileges
do $$
declare fn text;
begin
  foreach fn in array array[
    'create_board(text,text,text,uuid)',
    'create_invitation(uuid,public.board_role,integer,text,uuid)',
    'duplicate_board(uuid,text,uuid)',
    'add_friends(uuid,jsonb,uuid)',
    'apply_friend_layout(uuid,jsonb,text,jsonb,uuid)',
    'add_tier(uuid,text,text,text,double precision,uuid)',
    'reorder_tiers(uuid,uuid[],uuid)'
  ] loop
    execute format('revoke all on function public.%s from public, anon', fn);
    execute format('grant execute on function public.%s to authenticated', fn);
  end loop;
  revoke all on function public.claim_mutation(uuid, text) from public, anon, authenticated;
  revoke all on function public.finish_mutation(uuid, jsonb) from public, anon, authenticated;
end $$;
