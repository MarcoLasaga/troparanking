-- RANKED: complete database setup (generated). Paste into Supabase -> SQL Editor -> Run.

-- ===== 20260101000001_schema.sql =====
-- RANKED :: 001 schema
-- Tables, constraints, indexes and integrity triggers.

create extension if not exists pgcrypto with schema extensions;

do $$ begin
  create type public.board_role as enum ('owner', 'editor', 'viewer');
exception when duplicate_object then null; end $$;

-- ---------------------------------------------------------------- boards
create table if not exists public.boards (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (char_length(btrim(name)) between 1 and 80),
  title       text not null default 'Ranking Our Friend Group' check (char_length(btrim(title)) between 1 and 140),
  description text not null default '' check (char_length(description) <= 280),
  owner_id    uuid not null references auth.users (id) on delete cascade,
  settings    jsonb not null default '{}'::jsonb,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

-- --------------------------------------------------------- board_invitations
create table if not exists public.board_invitations (
  id          uuid primary key default gen_random_uuid(),
  board_id    uuid not null references public.boards (id) on delete cascade,
  token_hash  text not null unique,
  role        public.board_role not null check (role in ('editor', 'viewer')),
  label       text check (label is null or char_length(label) <= 60),
  created_by  uuid references auth.users (id) on delete set null,
  expires_at  timestamptz not null,
  revoked_at  timestamptz,
  use_count   integer not null default 0,
  created_at  timestamptz not null default now()
);

-- ----------------------------------------------------------- board_members
create table if not exists public.board_members (
  id            uuid primary key default gen_random_uuid(),
  board_id      uuid not null references public.boards (id) on delete cascade,
  user_id       uuid not null references auth.users (id) on delete cascade,
  role          public.board_role not null,
  display_name  text not null default 'Guest' check (char_length(btrim(display_name)) between 1 and 40),
  invitation_id uuid references public.board_invitations (id) on delete set null,
  joined_at     timestamptz not null default now(),
  unique (board_id, user_id)
);

-- ------------------------------------------------------------------- tiers
create table if not exists public.tiers (
  id          uuid primary key default gen_random_uuid(),
  board_id    uuid not null references public.boards (id) on delete cascade,
  name        text not null check (char_length(btrim(name)) between 1 and 12),
  label       text not null default '' check (char_length(label) <= 40),
  color       text not null default '#8A8A8A' check (color ~ '^#[0-9a-fA-F]{6}$'),
  position    double precision not null default 0,
  version     integer not null default 1,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

-- ----------------------------------------------------------------- friends
-- tier_id = NULL means "Unranked".
-- position is a fractional index: moving one friend only rewrites that friend,
-- so two people reordering different friends never overwrite each other.
create table if not exists public.friends (
  id          uuid primary key default gen_random_uuid(),
  board_id    uuid not null references public.boards (id) on delete cascade,
  name        text not null check (char_length(btrim(name)) between 1 and 60),
  description text not null default '' check (char_length(description) <= 280),
  image_path  text,
  tier_id     uuid references public.tiers (id) on delete set null,
  position    double precision not null default 0,
  version     integer not null default 1,
  created_by  uuid references auth.users (id) on delete set null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

-- ---------------------------------------------------------- board_activity
create table if not exists public.board_activity (
  id          bigint generated always as identity primary key,
  board_id    uuid not null references public.boards (id) on delete cascade,
  actor_id    uuid references auth.users (id) on delete set null,
  actor_name  text,
  action      text not null,
  metadata    jsonb not null default '{}'::jsonb,
  created_at  timestamptz not null default now()
);

-- ----------------------------------------------------------------- indexes
create index if not exists idx_members_user          on public.board_members (user_id);
create index if not exists idx_members_board         on public.board_members (board_id);
create index if not exists idx_invitations_board     on public.board_invitations (board_id);
create index if not exists idx_tiers_board_position  on public.tiers (board_id, position);
create index if not exists idx_friends_board         on public.friends (board_id);
create index if not exists idx_friends_tier_position on public.friends (board_id, tier_id, position);
create index if not exists idx_activity_board_time   on public.board_activity (board_id, created_at desc);

-- --------------------------------------------------------- integrity triggers
create or replace function public.trg_boards_guard() returns trigger
language plpgsql as $$
begin
  if new.owner_id is distinct from old.owner_id then
    raise exception 'owner_immutable' using errcode = 'P0001';
  end if;
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists boards_guard on public.boards;
create trigger boards_guard before update on public.boards
  for each row execute function public.trg_boards_guard();

create or replace function public.trg_tiers_guard() returns trigger
language plpgsql as $$
begin
  if tg_op = 'UPDATE' then
    if new.board_id <> old.board_id then
      raise exception 'board_immutable' using errcode = 'P0001';
    end if;
    -- version only moves when visible content changes (not on pure reordering)
    if (new.name, new.label, new.color) is distinct from (old.name, old.label, old.color) then
      new.version := old.version + 1;
    else
      new.version := old.version;
    end if;
  end if;
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists tiers_guard on public.tiers;
create trigger tiers_guard before insert or update on public.tiers
  for each row execute function public.trg_tiers_guard();

create or replace function public.trg_friends_guard() returns trigger
language plpgsql as $$
begin
  if tg_op = 'UPDATE' then
    if new.board_id <> old.board_id then
      raise exception 'board_immutable' using errcode = 'P0001';
    end if;
    -- moving between tiers must NOT invalidate a concurrent name/description edit
    if (new.name, new.description, new.image_path) is distinct from (old.name, old.description, old.image_path) then
      new.version := old.version + 1;
    else
      new.version := old.version;
    end if;
  end if;
  -- images must live in this board's own folder of the storage bucket
  if new.image_path is not null and new.image_path not like new.board_id::text || '/%' then
    raise exception 'image_not_in_board' using errcode = 'P0001';
  end if;
  if new.tier_id is not null then
    perform 1 from public.tiers t where t.id = new.tier_id and t.board_id = new.board_id;
    if not found then
      raise exception 'tier_not_in_board' using errcode = 'P0001';
    end if;
  end if;
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists friends_guard on public.friends;
create trigger friends_guard before insert or update on public.friends
  for each row execute function public.trg_friends_guard();


-- ===== 20260101000002_functions.sql =====
-- RANKED :: 002 functions
-- Permission helpers, activity logging triggers and the RPCs the app calls.

-- ------------------------------------------------------- permission helpers
create or replace function public.board_role_of(p_board uuid) returns public.board_role
language sql stable security definer set search_path = public as $$
  select role from public.board_members where board_id = p_board and user_id = auth.uid()
$$;

create or replace function public.can_view(p_board uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.board_members where board_id = p_board and user_id = auth.uid())
$$;

create or replace function public.can_edit(p_board uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.board_members
                 where board_id = p_board and user_id = auth.uid() and role in ('owner', 'editor'))
$$;

create or replace function public.is_owner(p_board uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.board_members
                 where board_id = p_board and user_id = auth.uid() and role = 'owner')
$$;

-- Extracts the board id from a storage path like "<board uuid>/<file>". NULL if malformed.
create or replace function public.storage_board_id(p_name text) returns uuid
language plpgsql immutable as $$
begin
  return (split_part(p_name, '/', 1))::uuid;
exception when others then
  return null;
end $$;

-- ------------------------------------------------------------ activity log
create or replace function public.log_activity(p_board uuid, p_action text, p_meta jsonb default '{}'::jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare v_name text;
begin
  -- the board may already be gone during a cascading delete
  if not exists (select 1 from public.boards where id = p_board) then
    return;
  end if;
  select display_name into v_name from public.board_members
   where board_id = p_board and user_id = auth.uid();
  insert into public.board_activity (board_id, actor_id, actor_name, action, metadata)
  values (p_board, auth.uid(), v_name, p_action, coalesce(p_meta, '{}'::jsonb));
end $$;

create or replace function public.trg_friends_activity() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_from text; v_to text;
begin
  if coalesce(current_setting('ranked.bulk', true), '') = 'on' then
    return null;
  end if;
  if tg_op = 'INSERT' then
    perform public.log_activity(new.board_id, 'friend_added', jsonb_build_object('name', new.name));
  elsif tg_op = 'UPDATE' then
    if new.tier_id is distinct from old.tier_id then
      select coalesce(nullif(label, ''), name) into v_from from public.tiers where id = old.tier_id;
      select coalesce(nullif(label, ''), name) into v_to   from public.tiers where id = new.tier_id;
      perform public.log_activity(new.board_id, 'friend_moved', jsonb_build_object(
        'name', new.name,
        'from', coalesce(v_from, 'Not ranked'), 'to', coalesce(v_to, 'Not ranked'),
        'to_tier', (select name from public.tiers where id = new.tier_id)));
    end if;
    if new.image_path is distinct from old.image_path then
      perform public.log_activity(new.board_id, 'picture_replaced', jsonb_build_object('name', new.name));
    end if;
    if new.name is distinct from old.name then
      perform public.log_activity(new.board_id, 'friend_renamed', jsonb_build_object('from', old.name, 'to', new.name));
    end if;
  elsif tg_op = 'DELETE' then
    perform public.log_activity(old.board_id, 'friend_removed', jsonb_build_object('name', old.name));
  end if;
  return null;
end $$;

drop trigger if exists friends_activity on public.friends;
create trigger friends_activity after insert or update or delete on public.friends
  for each row execute function public.trg_friends_activity();

create or replace function public.trg_tiers_before_delete() returns trigger
language plpgsql as $$
begin
  -- friends fall back to Unranked via ON DELETE SET NULL; don't log each one
  perform set_config('ranked.bulk', 'on', true);
  return old;
end $$;

drop trigger if exists tiers_before_delete on public.tiers;
create trigger tiers_before_delete before delete on public.tiers
  for each row execute function public.trg_tiers_before_delete();

create or replace function public.trg_tiers_activity() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    if coalesce(current_setting('ranked.bulk', true), '') <> 'on' then
      perform public.log_activity(new.board_id, 'tier_added', jsonb_build_object('name', new.name, 'label', new.label));
    end if;
  elsif tg_op = 'UPDATE' then
    if (new.name, new.label) is distinct from (old.name, old.label) then
      perform public.log_activity(new.board_id, 'tier_renamed', jsonb_build_object(
        'from', concat_ws(' ', old.name, nullif(old.label, '')), 'to', concat_ws(' ', new.name, nullif(new.label, ''))));
    elsif new.color is distinct from old.color then
      perform public.log_activity(new.board_id, 'tier_recolored', jsonb_build_object('name', new.name));
    end if;
  elsif tg_op = 'DELETE' then
    perform public.log_activity(old.board_id, 'tier_deleted', jsonb_build_object('name', old.name, 'label', old.label));
  end if;
  return null;
end $$;

drop trigger if exists tiers_activity on public.tiers;
create trigger tiers_activity after insert or update or delete on public.tiers
  for each row execute function public.trg_tiers_activity();

create or replace function public.trg_boards_activity() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.title is distinct from old.title then
    perform public.log_activity(new.id, 'title_changed', jsonb_build_object('from', old.title, 'to', new.title));
  end if;
  if new.name is distinct from old.name then
    perform public.log_activity(new.id, 'board_renamed', jsonb_build_object('from', old.name, 'to', new.name));
  end if;
  return null;
end $$;

drop trigger if exists boards_activity on public.boards;
create trigger boards_activity after update on public.boards
  for each row execute function public.trg_boards_activity();

-- --------------------------------------------------------------------- RPCs
create or replace function public.create_board(p_name text, p_title text, p_display_name text)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_id uuid; v_uid uuid := auth.uid(); v_count integer;
begin
  if v_uid is null then raise exception 'not_authenticated' using errcode = 'P0001'; end if;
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
  return v_id;
end $$;

create or replace function public.create_invitation(
  p_board uuid, p_role public.board_role, p_expires_hours integer default 168, p_label text default null)
returns table (id uuid, token text, expires_at timestamptz)
language plpgsql security definer set search_path = public, extensions as $$
declare v_token text; v_id uuid; v_exp timestamptz;
begin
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

  return query select v_id, v_token, v_exp;
end $$;

create or replace function public.redeem_invitation(p_token text, p_display_name text)
returns uuid language plpgsql security definer set search_path = public, extensions as $$
declare v_inv public.board_invitations; v_name text; v_uid uuid := auth.uid(); v_existing public.board_role;
begin
  if v_uid is null then raise exception 'not_authenticated' using errcode = 'P0001'; end if;
  if p_token is null or char_length(p_token) < 20 or char_length(p_token) > 128 then
    raise exception 'invitation_invalid' using errcode = 'P0001';
  end if;

  select * into v_inv from public.board_invitations
   where token_hash = encode(extensions.digest(p_token, 'sha256'), 'hex');
  if not found then raise exception 'invitation_invalid' using errcode = 'P0001'; end if;
  if v_inv.revoked_at is not null then raise exception 'invitation_revoked' using errcode = 'P0001'; end if;
  if v_inv.expires_at <= now() then raise exception 'invitation_expired' using errcode = 'P0001'; end if;

  v_name := coalesce(nullif(btrim(p_display_name), ''), 'Guest');
  select role into v_existing from public.board_members where board_id = v_inv.board_id and user_id = v_uid;

  if v_existing is null then
    insert into public.board_members (board_id, user_id, role, display_name, invitation_id)
    values (v_inv.board_id, v_uid, v_inv.role, v_name, v_inv.id);
    update public.board_invitations set use_count = use_count + 1 where id = v_inv.id;
    perform public.log_activity(v_inv.board_id, 'member_joined', jsonb_build_object('name', v_name, 'role', v_inv.role));
  else
    update public.board_members set display_name = v_name where board_id = v_inv.board_id and user_id = v_uid;
  end if;
  return v_inv.board_id;
end $$;

create or replace function public.revoke_invitation(p_invitation uuid, p_remove_members boolean default false)
returns void language plpgsql security definer set search_path = public as $$
declare v_board uuid;
begin
  select board_id into v_board from public.board_invitations where id = p_invitation;
  if v_board is null then raise exception 'not_found' using errcode = 'P0001'; end if;
  if not public.is_owner(v_board) then raise exception 'forbidden' using errcode = '42501'; end if;

  update public.board_invitations set revoked_at = coalesce(revoked_at, now()) where id = p_invitation;
  if p_remove_members then
    delete from public.board_members where invitation_id = p_invitation and role <> 'owner';
  end if;
  perform public.log_activity(v_board, 'invitation_revoked', jsonb_build_object('removed_members', p_remove_members));
end $$;

create or replace function public.set_member_role(p_board uuid, p_user uuid, p_role public.board_role)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_owner(p_board) then raise exception 'forbidden' using errcode = '42501'; end if;
  if p_role not in ('editor', 'viewer') then raise exception 'invalid_role' using errcode = 'P0001'; end if;
  update public.board_members set role = p_role
   where board_id = p_board and user_id = p_user and role <> 'owner';
  perform public.log_activity(p_board, 'member_role_changed', jsonb_build_object(
    'name', (select display_name from public.board_members where board_id = p_board and user_id = p_user), 'role', p_role));
end $$;

create or replace function public.remove_member(p_board uuid, p_user uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_name text;
begin
  if p_user <> auth.uid() and not public.is_owner(p_board) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  select display_name into v_name from public.board_members where board_id = p_board and user_id = p_user and role <> 'owner';
  delete from public.board_members where board_id = p_board and user_id = p_user and role <> 'owner';
  if v_name is not null then
    perform public.log_activity(p_board, 'member_removed', jsonb_build_object('name', v_name, 'self', p_user = auth.uid()));
  end if;
end $$;

create or replace function public.set_my_display_name(p_board uuid, p_name text)
returns void language sql security definer set search_path = public as $$
  update public.board_members set display_name = left(coalesce(nullif(btrim(p_name), ''), 'Guest'), 40)
   where board_id = p_board and user_id = auth.uid();
$$;

-- Atomic multi-friend update: randomize, clear, undo of those, and position rebalancing.
create or replace function public.apply_friend_layout(
  p_board uuid, p_moves jsonb, p_action text default null, p_meta jsonb default '{}'::jsonb)
returns void language plpgsql security definer set search_path = public as $$
begin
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
end $$;

create or replace function public.reorder_tiers(p_board uuid, p_order uuid[])
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.can_edit(p_board) then raise exception 'forbidden' using errcode = '42501'; end if;
  update public.tiers t set position = o.ord
    from unnest(p_order) with ordinality as o (id, ord)
   where t.id = o.id and t.board_id = p_board;
  perform public.log_activity(p_board, 'tiers_reordered', '{}'::jsonb);
end $$;

-- Copies tiers and friends. Images cannot be copied in SQL (they live in Storage), so each new
-- friend is returned with its source path and the client copies the file into the new board folder.
create or replace function public.duplicate_board(p_source uuid, p_name text)
returns table (new_board uuid, friend_id uuid, source_path text)
language plpgsql security definer set search_path = public as $$
declare
  v_new uuid; v_uid uuid := auth.uid(); v_map jsonb := '{}'::jsonb;
  v_t record; v_f record; v_tid uuid; v_fid uuid; v_dn text; v_any boolean := false;
begin
  if v_uid is null then raise exception 'not_authenticated' using errcode = 'P0001'; end if;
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
      new_board := v_new; friend_id := v_fid; source_path := v_f.image_path;
      return next;
    end if;
  end loop;
  perform set_config('ranked.bulk', 'off', true);

  perform public.log_activity(v_new, 'board_created', jsonb_build_object('duplicated', true));
  if not v_any then
    new_board := v_new; friend_id := null; source_path := null;
    return next;
  end if;
end $$;

-- Adds many friends in one transaction (used by bulk upload). One activity entry for the batch.
create or replace function public.add_friends(p_board uuid, p_items jsonb)
returns setof public.friends language plpgsql security definer set search_path = public as $$
declare v_n integer;
begin
  if not public.can_edit(p_board) then raise exception 'forbidden' using errcode = '42501'; end if;
  if jsonb_typeof(p_items) <> 'array' then raise exception 'invalid_payload' using errcode = 'P0001'; end if;
  v_n := jsonb_array_length(p_items);
  if v_n < 1 or v_n > 100 then raise exception 'invalid_payload' using errcode = 'P0001'; end if;
  if v_n > 1 then perform set_config('ranked.bulk', 'on', true); end if;

  return query
  with ins as (
    insert into public.friends (board_id, name, image_path, tier_id, position, created_by)
    select p_board, left(btrim(x.name), 60), x.image_path, null, x."position", auth.uid()
      from jsonb_to_recordset(p_items) as x (name text, image_path text, "position" double precision)
    returning *
  ) select * from ins;

  if v_n > 1 then
    perform set_config('ranked.bulk', 'off', true);
    perform public.log_activity(p_board, 'friends_added', jsonb_build_object(
      'count', v_n,
      'names', (select coalesce(jsonb_agg(y.name), '[]'::jsonb)
                  from (select name from jsonb_to_recordset(p_items) as z (name text) limit 3) y)));
  end if;
end $$;

-- ------------------------------------------------------------- privileges
-- Only signed-in sessions (including Supabase anonymous guests) may call these.
do $$
declare fn text;
begin
  foreach fn in array array[
    'board_role_of(uuid)', 'can_view(uuid)', 'can_edit(uuid)', 'is_owner(uuid)',
    'create_board(text,text,text)', 'create_invitation(uuid,public.board_role,integer,text)',
    'redeem_invitation(text,text)', 'revoke_invitation(uuid,boolean)',
    'set_member_role(uuid,uuid,public.board_role)', 'remove_member(uuid,uuid)',
    'set_my_display_name(uuid,text)', 'apply_friend_layout(uuid,jsonb,text,jsonb)',
    'reorder_tiers(uuid,uuid[])', 'duplicate_board(uuid,text)', 'add_friends(uuid,jsonb)'
  ] loop
    execute format('revoke all on function public.%s from public, anon', fn);
    execute format('grant execute on function public.%s to authenticated', fn);
  end loop;
  -- internal helpers must not be callable directly
  revoke all on function public.log_activity(uuid, text, jsonb) from public, anon, authenticated;
end $$;


-- ===== 20260101000003_rls.sql =====
-- RANKED :: 003 row level security
-- Everything is deny-by-default. Membership (not knowledge of a UUID) grants access.

alter table public.boards            enable row level security;
alter table public.board_members     enable row level security;
alter table public.board_invitations enable row level security;
alter table public.tiers             enable row level security;
alter table public.friends           enable row level security;
alter table public.board_activity    enable row level security;

-- boards: created only through create_board()/duplicate_board()
drop policy if exists boards_select on public.boards;
create policy boards_select on public.boards for select to authenticated using (public.can_view(id));
drop policy if exists boards_update on public.boards;
create policy boards_update on public.boards for update to authenticated
  using (public.can_edit(id)) with check (public.can_edit(id));
drop policy if exists boards_delete on public.boards;
create policy boards_delete on public.boards for delete to authenticated using (public.is_owner(id));

-- members: read-only for members; writes go through RPCs
drop policy if exists members_select on public.board_members;
create policy members_select on public.board_members for select to authenticated using (public.can_view(board_id));

-- invitations: only the owner can see them; writes go through RPCs
drop policy if exists invitations_select on public.board_invitations;
create policy invitations_select on public.board_invitations for select to authenticated using (public.is_owner(board_id));

-- tiers
drop policy if exists tiers_select on public.tiers;
create policy tiers_select on public.tiers for select to authenticated using (public.can_view(board_id));
drop policy if exists tiers_insert on public.tiers;
create policy tiers_insert on public.tiers for insert to authenticated with check (public.can_edit(board_id));
drop policy if exists tiers_update on public.tiers;
create policy tiers_update on public.tiers for update to authenticated
  using (public.can_edit(board_id)) with check (public.can_edit(board_id));
drop policy if exists tiers_delete on public.tiers;
create policy tiers_delete on public.tiers for delete to authenticated using (public.can_edit(board_id));

-- friends
drop policy if exists friends_select on public.friends;
create policy friends_select on public.friends for select to authenticated using (public.can_view(board_id));
drop policy if exists friends_insert on public.friends;
create policy friends_insert on public.friends for insert to authenticated with check (public.can_edit(board_id));
drop policy if exists friends_update on public.friends;
create policy friends_update on public.friends for update to authenticated
  using (public.can_edit(board_id)) with check (public.can_edit(board_id));
drop policy if exists friends_delete on public.friends;
create policy friends_delete on public.friends for delete to authenticated using (public.can_edit(board_id));

-- activity: members can read; rows are written only by SECURITY DEFINER triggers
drop policy if exists activity_select on public.board_activity;
create policy activity_select on public.board_activity for select to authenticated using (public.can_view(board_id));

-- No table access at all for the anonymous (not signed-in) role.
revoke all on public.boards, public.board_members, public.board_invitations,
              public.tiers, public.friends, public.board_activity from anon;
-- Authenticated users get row-level-controlled access; invitations/members/activity are read-only.
revoke insert, update, delete on public.board_members, public.board_invitations, public.board_activity from authenticated;
revoke insert on public.boards from authenticated;


-- ===== 20260101000004_storage_realtime.sql =====
-- RANKED :: 004 storage bucket + realtime publication

-- Private bucket: images are only reachable through short-lived signed URLs
-- that the app requests on behalf of board members.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('friend-images', 'friend-images', false, 5242880, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do update
  set public = false,
      file_size_limit = 5242880,
      allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp'];

drop policy if exists "ranked_images_select" on storage.objects;
create policy "ranked_images_select" on storage.objects for select to authenticated
  using (bucket_id = 'friend-images' and public.can_view(public.storage_board_id(name)));

drop policy if exists "ranked_images_insert" on storage.objects;
create policy "ranked_images_insert" on storage.objects for insert to authenticated
  with check (bucket_id = 'friend-images' and public.can_edit(public.storage_board_id(name)));

drop policy if exists "ranked_images_update" on storage.objects;
create policy "ranked_images_update" on storage.objects for update to authenticated
  using (bucket_id = 'friend-images' and public.can_edit(public.storage_board_id(name)));

drop policy if exists "ranked_images_delete" on storage.objects;
create policy "ranked_images_delete" on storage.objects for delete to authenticated
  using (bucket_id = 'friend-images' and public.can_edit(public.storage_board_id(name)));

-- Realtime: broadcast row changes (RLS still decides who receives them).
do $$
declare t text;
begin
  foreach t in array array['boards', 'board_members', 'tiers', 'friends', 'board_activity'] loop
    if not exists (
      select 1 from pg_publication_tables
       where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t
    ) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;


-- ===== 20261210000001_storage_cleanup.sql =====
-- RANKED :: storage cleanup queue
-- Image files are never deleted from the browser. Triggers record paths that
-- are no longer referenced; the `cleanup-storage` Edge Function claims rows,
-- confirms the path is still unreferenced, deletes the object with the service
-- role, and retries failures with backoff.
--
-- The queue deliberately has no foreign key to boards: queued rows must
-- survive a board/user cascade so the worker can still remove the files.

create table if not exists public.storage_cleanup_queue (
  id           bigint generated always as identity primary key,
  bucket_id    text not null default 'friend-images',
  object_path  text not null,
  board_id     uuid,
  reason       text not null,
  attempts     integer not null default 0,
  last_error   text,
  available_at timestamptz not null default now(),
  claimed_at   timestamptz,
  processed_at timestamptz,
  created_at   timestamptz not null default now()
);

comment on table public.storage_cleanup_queue is
  'Worker-only queue of Storage objects that are no longer referenced. No client role has table access.';

create index if not exists idx_storage_cleanup_pending
  on public.storage_cleanup_queue (available_at, created_at)
  where processed_at is null;

create unique index if not exists uq_storage_cleanup_pending
  on public.storage_cleanup_queue (bucket_id, object_path)
  where processed_at is null;

-- The unique index above only dedupes pending rows. Once a path is processed,
-- a later re-reference can enqueue it again.

alter table public.storage_cleanup_queue enable row level security;
revoke all on public.storage_cleanup_queue from public, anon, authenticated;
revoke all on sequence public.storage_cleanup_queue_id_seq from public, anon, authenticated;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'revoke all on public.storage_cleanup_queue from service_role';
    execute 'revoke all on sequence public.storage_cleanup_queue_id_seq from service_role';
  end if;
end $$;

-- ------------------------------------------------------------- queue helpers
create or replace function public.enqueue_image_cleanup(
  p_path text,
  p_board uuid,
  p_reason text
) returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_path is null or p_path = '' then
    return;
  end if;
  insert into public.storage_cleanup_queue (bucket_id, object_path, board_id, reason)
  values ('friend-images', p_path, p_board, p_reason)
  on conflict do nothing;
end $$;

-- Queue a path from the client only when it still belongs to a board the user
-- can edit. Used for files that never became rows (failed uploads/copies).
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

  foreach v_path in array p_paths loop
    if v_path is null
       or char_length(v_path) > 512
       or v_path !~ ('^' || p_board::text || '/[A-Za-z0-9][A-Za-z0-9._-]*$') then
      raise exception 'invalid_path' using errcode = 'P0001';
    end if;
    perform public.enqueue_image_cleanup(v_path, p_board, 'client_requested');
  end loop;
end $$;

-- ------------------------------------------------------------- queue triggers
-- Insert: a path can be reused (rare); cancel a pending delete for it.
-- Update: cancel a pending delete for the new path, enqueue the old path.
-- Delete: enqueue the old path.
create or replace function public.trg_friends_storage_cleanup()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    if new.image_path is not null then
      delete from public.storage_cleanup_queue
       where bucket_id = 'friend-images'
         and object_path = new.image_path
         and processed_at is null;
    end if;
    return null;
  end if;

  if tg_op = 'UPDATE' then
    if new.image_path is not null then
      delete from public.storage_cleanup_queue
       where bucket_id = 'friend-images'
         and object_path = new.image_path
         and processed_at is null;
    end if;
    if old.image_path is not null and old.image_path is distinct from new.image_path then
      perform public.enqueue_image_cleanup(old.image_path, old.board_id, 'image_replaced');
    end if;
    return null;
  end if;

  if tg_op = 'DELETE' then
    if old.image_path is not null then
      perform public.enqueue_image_cleanup(old.image_path, old.board_id, 'friend_deleted');
    end if;
    return null;
  end if;

  return null;
end $$;

drop trigger if exists friends_storage_cleanup on public.friends;
create trigger friends_storage_cleanup
  after insert or update of image_path on public.friends
  for each row execute function public.trg_friends_storage_cleanup();

drop trigger if exists friends_storage_cleanup_delete on public.friends;
create trigger friends_storage_cleanup_delete
  after delete on public.friends
  for each row execute function public.trg_friends_storage_cleanup();

-- Board deletion: capture every path before the friends cascade removes the
-- rows. The friends delete trigger also runs; the pending unique index dedupes.
create or replace function public.trg_boards_storage_cleanup()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.storage_cleanup_queue (bucket_id, object_path, board_id, reason)
  select 'friend-images', f.image_path, old.id, 'board_deleted'
    from public.friends f
   where f.board_id = old.id
     and f.image_path is not null
  on conflict do nothing;
  return old;
end $$;

drop trigger if exists boards_storage_cleanup on public.boards;
create trigger boards_storage_cleanup
  before delete on public.boards
  for each row execute function public.trg_boards_storage_cleanup();

-- --------------------------------------------------------------- worker RPCs
-- Claims a batch with SKIP LOCKED. A crashed worker becomes eligible again
-- after 10 minutes. The worker itself verifies friends.image_path before
-- calling Storage, because a path can be re-referenced after it was queued.
create or replace function public.claim_storage_cleanup(p_limit integer default 50)
returns setof public.storage_cleanup_queue
language plpgsql
security definer
set search_path = public
as $$
declare
  v_limit integer := greatest(1, least(coalesce(p_limit, 50), 200));
begin
  return query
  with candidates as materialized (
    select q.id
      from public.storage_cleanup_queue q
     where q.processed_at is null
       and q.available_at <= now()
       and (q.claimed_at is null or q.claimed_at < now() - interval '10 minutes')
     order by q.available_at, q.created_at
     limit v_limit
     for update skip locked
  )
  update public.storage_cleanup_queue q
     set claimed_at = now(),
         attempts = q.attempts + 1
    from candidates c
   where q.id = c.id
  returning q.*;
end $$;

create or replace function public.complete_storage_cleanup(
  p_id bigint,
  p_error text default null
) returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_error is null then
    update public.storage_cleanup_queue
       set processed_at = now(),
           claimed_at = null,
           last_error = null
     where id = p_id and processed_at is null;
  else
    update public.storage_cleanup_queue
       set claimed_at = null,
           last_error = left(p_error, 1000),
           available_at = now() + make_interval(mins => least(greatest(attempts, 1) * 2, 60))
     where id = p_id and processed_at is null;
  end if;
end $$;

-- ------------------------------------------------------------- integrity
-- Two friends must not share one file: deleting one would break the other.
-- Existing duplicates block the migration with a clear error.
do $$
begin
  if exists (
    select 1
      from public.friends
     where image_path is not null
     group by board_id, image_path
    having count(*) > 1
  ) then
    raise exception 'duplicate friends.image_path values exist; resolve them before applying storage cleanup';
  end if;
end $$;

create unique index if not exists uq_friends_board_image_path
  on public.friends (board_id, image_path)
  where image_path is not null;

-- Stricter than the base trigger: only <board uuid>/<safe filename> is accepted.
-- It fires only when image_path is written, so renaming an old row with a legacy
-- path does not fail the update.
create or replace function public.trg_friends_image_path_guard()
returns trigger
language plpgsql
as $$
begin
  if new.image_path is not null and (
    char_length(new.image_path) > 512
    or new.image_path !~ ('^' || new.board_id::text || '/[A-Za-z0-9][A-Za-z0-9._-]*$')
  ) then
    raise exception 'image_path_invalid' using errcode = 'P0001';
  end if;
  return new;
end $$;

drop trigger if exists friends_image_path_guard on public.friends;
create trigger friends_image_path_guard
  before insert or update of image_path on public.friends
  for each row execute function public.trg_friends_image_path_guard();

create index if not exists idx_friends_board_position
  on public.friends (board_id, position);

-- -------------------------------------------------------------- privileges
revoke all on function public.enqueue_image_cleanup(text, uuid, text) from public, anon, authenticated;
revoke all on function public.trg_friends_storage_cleanup() from public, anon, authenticated;
revoke all on function public.trg_boards_storage_cleanup() from public, anon, authenticated;
revoke all on function public.trg_friends_image_path_guard() from public, anon, authenticated;
revoke all on function public.claim_storage_cleanup(integer) from public, anon, authenticated;
revoke all on function public.complete_storage_cleanup(bigint, text) from public, anon, authenticated;
revoke all on function public.request_storage_cleanup(uuid, text[]) from public, anon;
grant execute on function public.request_storage_cleanup(uuid, text[]) to authenticated;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant execute on function public.claim_storage_cleanup(integer) to service_role';
    execute 'grant execute on function public.complete_storage_cleanup(bigint, text) to service_role';
    execute 'grant select on public.friends to service_role';
  end if;
end $$;


-- ===== 20261210000002_storage_reconcile.sql =====
-- RANKED :: storage cleanup reconciliation
-- The cleanup queue only knows about paths removed after the previous
-- migration. This service-role-only RPC compares Storage metadata with
-- friends.image_path and queues objects that are already orphaned. The worker
-- invokes it only when explicitly asked, so scheduled cleanup stays cheap.
--
-- Reading storage.objects directly is deliberate: Supabase keeps object
-- metadata there, so one query can find every orphan without paginating the
-- Storage API. Paths that get referenced again are cancelled by the existing
-- friends triggers before the worker can delete them.

create or replace function public.enqueue_orphaned_storage_objects(p_limit integer default 200)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_limit integer := greatest(1, least(coalesce(p_limit, 200), 1000));
  v_count integer;
begin
  with candidates as (
    select o.bucket_id, o.name
      from storage.objects o
     where o.bucket_id = 'friend-images'
       and not exists (
         select 1
           from public.friends f
          where f.image_path = o.name
       )
       and not exists (
         select 1
           from public.storage_cleanup_queue q
          where q.bucket_id = o.bucket_id
            and q.object_path = o.name
            and q.processed_at is null
       )
     order by o.name
     limit v_limit
  ), inserted as (
    insert into public.storage_cleanup_queue (bucket_id, object_path, board_id, reason)
    select c.bucket_id, c.name, public.storage_board_id(c.name), 'orphan_reconciled'
      from candidates c
    on conflict do nothing
    returning 1
  )
  select count(*) into v_count from inserted;

  return v_count;
end $$;

comment on function public.enqueue_orphaned_storage_objects(integer) is
  'Queues unreferenced friend-images objects for deletion. Worker-only; call again to continue past the limit.';

revoke all on function public.enqueue_orphaned_storage_objects(integer) from public, anon, authenticated;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant execute on function public.enqueue_orphaned_storage_objects(integer) to service_role';
  end if;
end $$;


-- ===== 20261210000003_idempotency.sql =====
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


-- ===== 20261210000004_grants.sql =====
-- RANKED :: explicit API grants
-- Supabase does not guarantee default table privileges on every project, and a
-- freshly linked project can have none. The original schema relied on those
-- defaults, which left `authenticated` unable to select even its own boards.
-- Grant exactly what the browser needs; RLS still decides which rows are
-- visible and writable.

grant usage on schema public to authenticated, service_role;

-- Read paths used by the board list, board bundle, activity feed and dialogs.
grant select on public.boards,
                public.board_members,
                public.board_invitations,
                public.tiers,
                public.friends,
                public.board_activity
  to authenticated;

-- Direct writes the client is allowed to make. RLS policies gate each one.
grant update, delete on public.boards to authenticated;
grant insert, update, delete on public.tiers to authenticated;
grant insert, update, delete on public.friends to authenticated;

-- Boards are created through create_board()/duplicate_board(); members,
-- invitations and activity are written by RPCs/triggers.
revoke insert on public.boards from authenticated;
revoke insert, update, delete on public.board_members,
                                  public.board_invitations,
                                  public.board_activity
  from authenticated;

-- Take back the maintenance-only privileges that may arrive from project
-- defaults. MAINTAIN exists from PostgreSQL 17.
revoke truncate, references, trigger on all tables in schema public from authenticated;
do $$
begin
  if current_setting('server_version_num')::int >= 170000 then
    execute 'revoke maintain on all tables in schema public from authenticated';
  end if;
end $$;

-- The storage worker only reads friend references through PostgREST; its
-- queue access is through security-definer RPCs.
grant select on public.friends to service_role;

-- Storage policies call these helpers as the signed-in user.
grant execute on function public.storage_board_id(text) to authenticated;
grant execute on function public.can_view(uuid) to authenticated;
grant execute on function public.can_edit(uuid) to authenticated;
grant execute on function public.is_owner(uuid) to authenticated;
grant execute on function public.board_role_of(uuid) to authenticated;


-- ===== 20261210000005_function_grants.sql =====
-- RANKED :: explicit function grants
-- PUBLIC has EXECUTE on every function by default. Revoke that and re-grant
-- only the helpers/RPCs the client and worker actually call. Trigger and
-- security-definer helpers keep no client grant.
--
-- Also change the default for future functions created by the migration role,
-- so a new helper does not silently become callable by anon/authenticated.

do $$
declare fn regprocedure;
begin
  for fn in
    select p.oid::regprocedure
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
  loop
    execute format('revoke all on function %s from public, anon, authenticated', fn);
  end loop;
end $$;

alter default privileges in schema public
  revoke execute on functions from public, anon;

grant execute on function
  public.board_role_of(uuid),
  public.can_view(uuid),
  public.can_edit(uuid),
  public.is_owner(uuid),
  public.storage_board_id(text),
  public.create_board(text, text, text, uuid),
  public.create_invitation(uuid, public.board_role, integer, text, uuid),
  public.redeem_invitation(text, text),
  public.revoke_invitation(uuid, boolean),
  public.set_member_role(uuid, uuid, public.board_role),
  public.remove_member(uuid, uuid),
  public.set_my_display_name(uuid, text),
  public.apply_friend_layout(uuid, jsonb, text, jsonb, uuid),
  public.reorder_tiers(uuid, uuid[], uuid),
  public.duplicate_board(uuid, text, uuid),
  public.add_friends(uuid, jsonb, uuid),
  public.add_tier(uuid, text, text, text, double precision, uuid),
  public.request_storage_cleanup(uuid, text[])
to authenticated;

grant execute on function
  public.claim_storage_cleanup(integer),
  public.complete_storage_cleanup(bigint, text),
  public.enqueue_orphaned_storage_objects(integer)
to service_role;


-- ===== 20261210000006_invitation_lock.sql =====
-- RANKED :: invitation locking (A5)
-- A redeem must not join a board after a concurrent revoke commits, and must
-- not join after expiry. Both paths lock the invitation row and re-check state
-- after the lock, so the outcome is one of the two valid serial orders.
--
-- Lock order is always: board_invitations row first, then board_members rows.
-- Keep it that way to avoid deadlocks between redeem and revoke.

create or replace function public.redeem_invitation(p_token text, p_display_name text)
returns uuid language plpgsql security definer set search_path = public, extensions as $$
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

  -- Take the row lock before checking revocation/expiry. revoke_invitation
  -- takes the same lock, so a redeem either commits before the revoke or sees
  -- the committed revoked_at and fails.
  select * into v_inv from public.board_invitations
   where token_hash = encode(extensions.digest(p_token, 'sha256'), 'hex')
   for update;
  if not found then raise exception 'invitation_invalid' using errcode = 'P0001'; end if;
  if v_inv.revoked_at is not null then raise exception 'invitation_revoked' using errcode = 'P0001'; end if;
  if v_inv.expires_at <= now() then raise exception 'invitation_expired' using errcode = 'P0001'; end if;

  v_name := coalesce(nullif(btrim(p_display_name), ''), 'Guest');
  select role into v_existing from public.board_members where board_id = v_inv.board_id and user_id = v_uid;

  if v_existing is null then
    insert into public.board_members (board_id, user_id, role, display_name, invitation_id)
    values (v_inv.board_id, v_uid, v_inv.role, v_name, v_inv.id);
    update public.board_invitations set use_count = use_count + 1 where id = v_inv.id;
    perform public.log_activity(v_inv.board_id, 'member_joined', jsonb_build_object('name', v_name, 'role', v_inv.role));
  else
    update public.board_members set display_name = v_name where board_id = v_inv.board_id and user_id = v_uid;
  end if;
  return v_inv.board_id;
end $$;

create or replace function public.revoke_invitation(p_invitation uuid, p_remove_members boolean default false)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_board uuid;
  v_changed boolean;
begin
  -- Lock the invitation first, exactly like redeem_invitation. A redeem that is
  -- already in flight commits first; a later redeem sees this revoke.
  select board_id into v_board from public.board_invitations
   where id = p_invitation
   for update;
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

-- Signatures are unchanged, so the existing grants from the function-grants
-- migration still apply. Re-assert them defensively for fresh installs.
revoke all on function public.redeem_invitation(text, text) from public, anon;
revoke all on function public.revoke_invitation(uuid, boolean) from public, anon;
grant execute on function public.redeem_invitation(text, text) to authenticated;
grant execute on function public.revoke_invitation(uuid, boolean) to authenticated;


-- ===== 20261210000007_hardening.sql =====
-- RANKED :: low-risk hardening (WS9)
-- Indexes for foreign-key lookups/read paths, payload validation on the
-- client-facing RPCs and tables, and retention for mutation_log.
--
-- Deliberately out of scope: D3-D8 decisions, viewer duplication, cap races,
-- storage worker/queue changes, and cron schedules.

-- ----------------------------------------------------------------- indexes
create index if not exists idx_boards_owner           on public.boards (owner_id);
create index if not exists idx_activity_actor         on public.board_activity (actor_id);
create index if not exists idx_friends_created_by     on public.friends (created_by);
create index if not exists idx_invitations_created_by on public.board_invitations (created_by);
create index if not exists idx_members_invitation     on public.board_members (invitation_id);
create index if not exists idx_friends_board_position on public.friends (board_id, position);

-- -------------------------------------------------------------- validation
-- A board's settings are a small JSON object. Existing rows are checked by
-- VALIDATE, which fails loudly if a legacy row does not match.
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.boards'::regclass
       and conname = 'boards_settings_valid'
  ) then
    alter table public.boards add constraint boards_settings_valid
      check (jsonb_typeof(settings) = 'object' and pg_column_size(settings) <= 16384)
      not valid;
  end if;
end $$;
alter table public.boards validate constraint boards_settings_valid;

-- Activity metadata is also a bounded JSON object. Trigger/function metadata is
-- tiny; the bound stops a client-supplied summary from bloating the feed.
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.board_activity'::regclass
       and conname = 'board_activity_metadata_valid'
  ) then
    alter table public.board_activity add constraint board_activity_metadata_valid
      check (jsonb_typeof(metadata) = 'object' and pg_column_size(metadata) <= 16384)
      not valid;
  end if;
end $$;
alter table public.board_activity validate constraint board_activity_metadata_valid;

-- ------------------------------------------------------ RPC payload guards
-- Replace the current versions. Signatures and request-id behaviour are
-- unchanged; this only rejects null/non-array/oversized payloads that used to
-- slip through because `NULL <> 'array'` is unknown.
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
  if p_items is null or jsonb_typeof(p_items) <> 'array' then
    raise exception 'invalid_payload' using errcode = 'P0001';
  end if;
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

-- `ranked.bulk` is set with is_local = true. That makes it transaction-scoped:
-- it disappears on COMMIT and is restored on ROLLBACK, so a PostgREST request
-- (one transaction per RPC) cannot leak suppression into the next request.
-- Tests in supabase/tests/hardening.sql assert this for commit and rollback.

-- ---------------------------------------------------- mutation-log retention
-- mutation_log stores short-lived invitation tokens in replay results. Prune
-- old rows daily from a service-role job; never grant this to the browser.
create or replace function public.prune_mutation_log(p_days integer default 7)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_days integer;
  v_deleted integer;
begin
  v_days := least(greatest(coalesce(p_days, 7), 1), 365);
  delete from public.mutation_log
   where created_at < now() - make_interval(days => v_days);
  get diagnostics v_deleted = row_count;
  return v_deleted;
end $$;

revoke all on function public.add_friends(uuid, jsonb, uuid) from public, anon;
revoke all on function public.apply_friend_layout(uuid, jsonb, text, jsonb, uuid) from public, anon;
revoke all on function public.prune_mutation_log(integer) from public, anon, authenticated;
grant execute on function public.add_friends(uuid, jsonb, uuid) to authenticated;
grant execute on function public.apply_friend_layout(uuid, jsonb, text, jsonb, uuid) to authenticated;
grant execute on function public.prune_mutation_log(integer) to service_role;


-- ===== 20261210000008_invitation_policy.sql =====
-- RANKED :: invitation policy (D4 B, A5/A12/A14)
-- 72-hour default TTL with a per-link override; optional max_uses (1-100)
-- enforced atomically under the invitation row lock; viewers upgrade to editor
-- but an invitation can never demote an editor or the owner.
--
-- Token policy: the plaintext token stays in the URL path (/join/:token) and the
-- app sends `Referrer-Policy: no-referrer` (index.html + vercel.json). Tokens are
-- never put in query strings or logs, and only the SHA-256 hash is stored here.
--
-- `use_count` counts NEW memberships only. Refreshing an existing member's name
-- or upgrading a viewer to editor does not consume a use, so an exhausted link
-- can never block an existing member from being upgraded.

-- ----------------------------------------------------------------- max_uses
alter table public.board_invitations
  add column if not exists max_uses integer;

alter table public.board_invitations
  drop constraint if exists board_invitations_max_uses_check;
alter table public.board_invitations
  add constraint board_invitations_max_uses_check
  check (max_uses is null or max_uses between 1 and 100);

-- ------------------------------------------------------- create_invitation
-- The extra p_max_uses argument changes the signature; drop the old overload so
-- calls are never ambiguous (and so a client that omits p_max_uses still gets
-- the 72-hour default).
drop function if exists public.create_invitation(uuid, public.board_role, integer, text, uuid);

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

-- ------------------------------------------------------- redeem_invitation
-- Keep the Task 01 row lock and post-lock revoke/expiry checks. max_uses is
-- checked after the lock and before inserting a new membership, so two
-- concurrent redeemers cannot both take the last slot. An existing member
-- (rename or viewer -> editor upgrade) never consumes a use.
create or replace function public.redeem_invitation(p_token text, p_display_name text)
returns uuid language plpgsql security definer set search_path = public, extensions as $$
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

  -- Take the row lock before checking revocation/expiry/use cap. revoke_invitation
  -- takes the same lock, so a redeem either commits before the revoke or sees
  -- the committed state and fails.
  select * into v_inv from public.board_invitations
   where token_hash = encode(extensions.digest(p_token, 'sha256'), 'hex')
   for update;
  if not found then raise exception 'invitation_invalid' using errcode = 'P0001'; end if;
  if v_inv.revoked_at is not null then raise exception 'invitation_revoked' using errcode = 'P0001'; end if;
  if v_inv.expires_at <= now() then raise exception 'invitation_expired' using errcode = 'P0001'; end if;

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

-- Signatures are unchanged for redeem/revoke; create_invitation is new, so
-- re-assert the grants explicitly for fresh installs and the new overload.
revoke all on function public.create_invitation(uuid, public.board_role, integer, text, uuid, integer) from public, anon, authenticated;
revoke all on function public.redeem_invitation(text, text) from public, anon;
revoke all on function public.revoke_invitation(uuid, boolean) from public, anon;
grant execute on function public.create_invitation(uuid, public.board_role, integer, text, uuid, integer) to authenticated;
grant execute on function public.redeem_invitation(text, text) to authenticated;
grant execute on function public.revoke_invitation(uuid, boolean) to authenticated;


-- ===== 20261210000009_presence_privacy.sql =====
-- RANKED :: 009 presence privacy (D3 A)
-- Realtime Presence moves to a private channel per board. Realtime Authorization
-- evaluates RLS on realtime.messages when a client joins a private channel, so
-- presence read (select) and track (insert) are limited to members of the board
-- encoded in the topic. Postgres Changes keeps its own table RLS.

-- Safe topic parser: only "board:<uuid>" is accepted. Anything else returns
-- NULL instead of being cast to uuid, so a malformed or hostile topic can never
-- raise inside a policy (a raise would reject/leak more than a plain deny).
create or replace function public.board_topic_id(p_topic text) returns uuid
language plpgsql immutable
set search_path = public
as $$
begin
  if p_topic is null
     or p_topic !~* '^board:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return null;
  end if;
  begin
    return substr(p_topic, 7)::uuid;
  exception when others then
    return null;
  end;
end $$;

-- The function is called by Realtime's policy check as the authenticated role.
grant execute on function public.board_topic_id(text) to authenticated;

-- Realtime Authorization policies. Hosted projects expose realtime.messages and
-- realtime.topic(); the local SQL harness provides minimal stubs. Skip cleanly
-- when neither is available so plain PostgreSQL 16/17 setup still works.
do $$
begin
  if to_regclass('realtime.messages') is null or to_regprocedure('realtime.topic()') is null then
    raise notice 'Realtime Authorization surface not found; presence policies skipped';
    return;
  end if;

  execute 'drop policy if exists "ranked_presence_read" on realtime.messages';
  execute $policy$
    create policy "ranked_presence_read"
    on realtime.messages for select to authenticated
    using (
      realtime.messages.extension = 'presence'
      and public.can_view(public.board_topic_id(realtime.topic()))
    )
  $policy$;

  execute 'drop policy if exists "ranked_presence_track" on realtime.messages';
  execute $policy$
    create policy "ranked_presence_track"
    on realtime.messages for insert to authenticated
    with check (
      realtime.messages.extension = 'presence'
      and public.can_view(public.board_topic_id(realtime.topic()))
    )
  $policy$;
end $$;


-- ===== 20261210000010_board_version.sql =====
-- RANKED :: board concurrency (D7 option A)
-- Boards carry an optimistic-concurrency version that only moves when visible
-- board content changes. Bulk respacing runs on the server under row locks so
-- a concurrent move is never erased, and tier reordering takes an expected
-- order so two reorders cannot silently overwrite each other.

-- --------------------------------------------------------------- board version
alter table public.boards add column if not exists version integer not null default 1;

comment on column public.boards.version is
  'Optimistic-concurrency token. Bumped only when name, title, description or settings change; not on updated_at-only or no-op updates.';

-- Kept as a separate trigger (rather than extending trg_boards_guard) so the
-- ownership/updated_at guard stays untouched. Trigger order is alphabetical:
-- boards_guard runs first, then boards_version_guard. Both are BEFORE UPDATE.
create or replace function public.trg_boards_version() returns trigger
language plpgsql as $$
begin
  if (new.name, new.title, new.description, new.settings)
     is distinct from (old.name, old.title, old.description, old.settings) then
    new.version := old.version + 1;
  else
    new.version := old.version;
  end if;
  return new;
end $$;

drop trigger if exists boards_version_guard on public.boards;
create trigger boards_version_guard before update on public.boards
  for each row execute function public.trg_boards_version();

-- ------------------------------------------------------------------ respacing
-- Recomputes even positions for one container (a tier, or Unranked when
-- p_tier is null) from the data the server currently holds.
--
-- The loop locks exactly the rows it reads. A move that committed before this
-- call is included in the ordering; a move that arrives afterwards waits for
-- these locks, so this pass cannot erase it. The returned rows let the client
-- compute the next insertion position against the fresh spacing.
create or replace function public.respace_tier(
  p_board uuid,
  p_tier uuid,
  p_request_id uuid default null
) returns setof public.friends
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cached jsonb;
  v_ids uuid[] := '{}';
  v_id uuid;
  v_result jsonb;
begin
  v_cached := public.claim_mutation(p_request_id, 'respace_tier');
  if v_cached is not null then
    return query select * from jsonb_populate_recordset(null::public.friends, v_cached);
    return;
  end if;

  if not public.can_edit(p_board) then raise exception 'forbidden' using errcode = '42501'; end if;

  if p_tier is not null then
    perform 1 from public.tiers t where t.id = p_tier and t.board_id = p_board for update;
    if not found then raise exception 'tier_not_in_board' using errcode = 'P0001'; end if;
  end if;

  for v_id in
    select f.id
      from public.friends f
     where f.board_id = p_board and f.tier_id is not distinct from p_tier
     order by f."position", f.created_at, f.id
       for update
  loop
    v_ids := array_append(v_ids, v_id);
  end loop;

  if cardinality(v_ids) = 0 then
    perform public.finish_mutation(p_request_id, '[]'::jsonb);
    return;
  end if;

  perform set_config('ranked.bulk', 'on', true);
  update public.friends f
     set "position" = o.ord * 1024.0
    from unnest(v_ids) with ordinality as o (id, ord)
   where f.id = o.id;
  perform set_config('ranked.bulk', 'off', true);

  select coalesce(jsonb_agg(to_jsonb(f) order by f."position", f.created_at, f.id), '[]'::jsonb)
    into v_result
    from public.friends f
   where f.id = any (v_ids);

  perform public.finish_mutation(p_request_id, v_result);
  return query select * from jsonb_populate_recordset(null::public.friends, v_result);
end $$;

-- -------------------------------------------------------------- tier reorder
-- p_expected_order is the tier order the client read before the drag. When it
-- no longer matches the locked server order, the reorder is rejected instead
-- of silently overwriting a concurrent reorder. Passing NULL keeps the legacy
-- behaviour for old callers.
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

  perform public.log_activity(p_board, 'tiers_reordered', '{}'::jsonb);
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

-- ---------------------------------------------------------------- privileges
revoke all on function public.respace_tier(uuid, uuid, uuid) from public, anon;
grant execute on function public.respace_tier(uuid, uuid, uuid) to authenticated;

revoke all on function public.reorder_tiers(uuid, uuid[], uuid[], uuid) from public, anon;
grant execute on function public.reorder_tiers(uuid, uuid[], uuid[], uuid) to authenticated;

revoke all on function public.reorder_tiers(uuid, uuid[], uuid) from public, anon;
grant execute on function public.reorder_tiers(uuid, uuid[], uuid) to authenticated;


-- ===== 20261210000011_ownership.sql =====
-- RANKED :: ownership lifecycle (WS6, D5 = A + RESTRICT)
--
-- Ownership stays on `boards.owner_id`, but it is no longer an unchecked
-- duplicate of the owner membership. At transaction end every board must have
-- exactly one `board_members.role = 'owner'` row and its user must equal
-- `boards.owner_id`. A deferred constraint trigger enforces both directions.
--
-- `transfer_ownership` is the only write path that changes `owner_id`. The
-- existing boards guard still rejects direct owner changes; it now also checks
-- that the owner memberships were swapped first, which clients cannot do
-- because `board_members` is read-only for authenticated users.
--
-- Owner account deletion changes from CASCADE to RESTRICT: an auth user who
-- still owns a board cannot be deleted until ownership is transferred (or the
-- board is deleted). Board deletion itself is unchanged.

-- ------------------------------------------------------------- backfill
-- Normalise legacy rows before the strict invariant is enabled. We never
-- delete a member: a missing owner membership is inserted, and any extra owner
-- rows are demoted to editor. Every change is reported as a WARNING with the
-- board/user ids so it is visible in the migration output.
do $$
declare
  r record;
  v_missing integer := 0;
  v_demoted integer := 0;
  v_ids text := '';
begin
  for r in
    select b.id,
           b.owner_id,
           coalesce(
             (select m.display_name from public.board_members m
               where m.board_id = b.id and m.user_id = b.owner_id),
             (select m.display_name from public.board_members m
               where m.board_id = b.id
               order by (m.role = 'owner') desc, m.joined_at
               limit 1),
             'Guest') as display_name
      from public.boards b
     where not exists (
       select 1 from public.board_members m
        where m.board_id = b.id
          and m.user_id = b.owner_id
          and m.role = 'owner')
  loop
    insert into public.board_members (board_id, user_id, role, display_name)
    values (r.id, r.owner_id, 'owner',
            left(coalesce(nullif(btrim(r.display_name), ''), 'Guest'), 40))
    on conflict (board_id, user_id) do update set role = 'owner';
    v_missing := v_missing + 1;
    v_ids := v_ids || format(' board=%s owner=%s;', r.id, r.owner_id);
  end loop;

  if v_missing > 0 then
    raise warning 'ownership backfill: inserted/promoted % owner membership(s):%', v_missing, v_ids;
  end if;

  for r in
    select m.board_id, m.user_id
      from public.board_members m
      join public.boards b on b.id = m.board_id
     where m.role = 'owner' and m.user_id <> b.owner_id
  loop
    update public.board_members
       set role = 'editor'
     where board_id = r.board_id and user_id = r.user_id;
    v_demoted := v_demoted + 1;
    raise warning 'ownership backfill: board=% had extra owner=%; demoted to editor',
      r.board_id, r.user_id;
  end loop;

  if v_demoted > 0 then
    raise warning 'ownership backfill: demoted % extra owner membership(s); boards.owner_id remains the single owner',
      v_demoted;
  end if;
end $$;

-- Fail loudly instead of enabling the invariant on a board that could not be
-- normalised. After the block above this should always be empty.
do $$
declare
  r record;
  v_bad text := '';
begin
  for r in
    select b.id,
           b.owner_id,
           (select count(*) from public.board_members m
             where m.board_id = b.id and m.role = 'owner') as owner_count,
           (select m.user_id from public.board_members m
             where m.board_id = b.id and m.role = 'owner'
             order by m.joined_at limit 1) as owner_user
      from public.boards b
  loop
    if r.owner_count <> 1 or r.owner_user is distinct from r.owner_id then
      v_bad := v_bad || format(
        ' board=%s owner_id=%s owner_count=%s owner_user=%s;',
        r.id, r.owner_id, r.owner_count, r.owner_user);
    end if;
  end loop;
  if v_bad <> '' then
    raise exception 'ownership backfill could not normalise:%', v_bad using errcode = 'P0001';
  end if;
end $$;

-- -------------------------------------------------- owner deletion policy
-- Keep the default constraint name so existing installs can be upgraded in
-- place. Dropping first also makes the generated setup.sql safe to re-run.
alter table public.boards drop constraint if exists boards_owner_id_fkey;
alter table public.boards add constraint boards_owner_id_fkey
  foreign key (owner_id) references auth.users (id) on delete restrict;

-- ------------------------------------------------------- invariant helper
-- Runs at transaction end from the constraint triggers below. A board that is
-- already gone (a board delete cascading its memberships) is ignored.
create or replace function public.assert_board_ownership(p_board uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_owner_id uuid;
  v_owner_count integer;
  v_owner_user uuid;
  v_owners text;
begin
  select owner_id into v_owner_id from public.boards where id = p_board;
  if not found then
    return;
  end if;

  select count(*),
         (array_agg(user_id order by joined_at))[1],
         string_agg(user_id::text, ', ' order by joined_at)
    into v_owner_count, v_owner_user, v_owners
    from public.board_members
   where board_id = p_board and role = 'owner';

  if v_owner_count <> 1 then
    raise exception 'board_owner_invariant' using
      errcode = 'P0001',
      detail = format(
        'board %s has %s owner membership(s), expected exactly one: %s; boards.owner_id is %s',
        p_board, v_owner_count, coalesce(v_owners, 'none'), v_owner_id);
  end if;

  if v_owner_user is distinct from v_owner_id then
    raise exception 'board_owner_invariant' using
      errcode = 'P0001',
      detail = format(
        'board %s owner membership is %s but boards.owner_id is %s',
        p_board, v_owner_user, v_owner_id);
  end if;
end $$;

create or replace function public.trg_board_ownership_check()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_table_name = 'boards' then
    if tg_op = 'DELETE' then
      return null;
    end if;
    perform public.assert_board_ownership(new.id);
    if tg_op = 'UPDATE' and old.id is distinct from new.id then
      perform public.assert_board_ownership(old.id);
    end if;
  else
    if tg_op = 'DELETE' then
      perform public.assert_board_ownership(old.board_id);
    else
      perform public.assert_board_ownership(new.board_id);
      if tg_op = 'UPDATE' and old.board_id is distinct from new.board_id then
        perform public.assert_board_ownership(old.board_id);
      end if;
    end if;
  end if;
  return null;
end $$;

drop trigger if exists boards_owner_invariant on public.boards;
create constraint trigger boards_owner_invariant
  after insert or update or delete on public.boards
  deferrable initially deferred
  for each row execute function public.trg_board_ownership_check();

drop trigger if exists members_owner_invariant on public.board_members;
create constraint trigger members_owner_invariant
  after insert or update or delete on public.board_members
  deferrable initially deferred
  for each row execute function public.trg_board_ownership_check();

-- ------------------------------------------------------- immutable guard
-- Owner changes stay private to transfer_ownership(). The function swaps both
-- membership roles before updating boards.owner_id, so this check passes there.
-- A direct client update cannot reproduce that state: `board_members` writes
-- are revoked from authenticated, and the membership checks are evaluated in
-- the same transaction as the boards update.
create or replace function public.trg_boards_guard() returns trigger
language plpgsql as $$
begin
  if new.owner_id is distinct from old.owner_id then
    if not exists (
      select 1 from public.board_members m
       where m.board_id = old.id
         and m.user_id = new.owner_id
         and m.role = 'owner'
    ) or exists (
      select 1 from public.board_members m
       where m.board_id = old.id
         and m.user_id = old.owner_id
         and m.role = 'owner'
    ) then
      raise exception 'owner_immutable' using errcode = 'P0001';
    end if;
  end if;
  new.updated_at := now();
  return new;
end $$;

-- ---------------------------------------------------------- transfer RPC
-- Owner-only. The target must already be a member. The old owner becomes an
-- editor; ownership is never left empty, so the last owner cannot be demoted.
create or replace function public.transfer_ownership(p_board uuid, p_new_owner uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_owner_id uuid;
  v_old_name text;
  v_new_name text;
begin
  if auth.uid() is null then
    raise exception 'not_authenticated' using errcode = 'P0001';
  end if;

  -- Serialise transfers for this board. Locking the board first also gives the
  -- guard a stable owner_id/old row to compare against.
  select owner_id into v_owner_id
    from public.boards
   where id = p_board
   for update;
  if not found then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if v_owner_id is distinct from auth.uid() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if p_new_owner is null or p_new_owner = v_owner_id then
    raise exception 'invalid_target' using errcode = 'P0001';
  end if;

  -- The target must already be on the board; transferring never adds people.
  select display_name into v_new_name
    from public.board_members
   where board_id = p_board and user_id = p_new_owner
   for update;
  if not found then
    raise exception 'target_not_member' using errcode = 'P0001';
  end if;

  select display_name into v_old_name
    from public.board_members
   where board_id = p_board and user_id = v_owner_id
   for update;
  if not found then
    raise exception 'owner_membership_missing' using errcode = 'P0001';
  end if;

  -- Swap both roles first. The deferred constraint trigger allows this
  -- transient zero-owner state inside the transaction.
  update public.board_members
     set role = 'editor'
   where board_id = p_board and user_id = v_owner_id;
  update public.board_members
     set role = 'owner'
   where board_id = p_board and user_id = p_new_owner;
  update public.boards
     set owner_id = p_new_owner
   where id = p_board;

  perform public.log_activity(p_board, 'ownership_transferred', jsonb_build_object(
    'from', v_old_name, 'to', v_new_name));
end $$;

-- -------------------------------------------------------------- privileges
revoke all on function public.assert_board_ownership(uuid) from public, anon, authenticated;
revoke all on function public.trg_board_ownership_check() from public, anon, authenticated;
revoke all on function public.transfer_ownership(uuid, uuid) from public, anon;
grant execute on function public.transfer_ownership(uuid, uuid) to authenticated;


-- ===== 20261210000012_activity_cosmetic.sql =====
-- RANKED :: activity is cosmetic (D6 option B, WS7)
--
-- The button actions randomize / clear / restore used to pass a client-supplied
-- p_action and p_meta straight into board_activity, so an editor could make the
-- feed claim anything. We now treat every layout summary as one clearly
-- cosmetic action, `layout_applied`, and derive its metadata on the server.
-- Genuinely server-verified friend/tier/member events stay distinct.
--
-- board_activity.metadata is already bounded to an object <= 16 KiB by
-- board_activity_metadata_valid from Task 08 (20261210000007_hardening.sql).
-- This migration neither duplicates nor weakens that constraint.

-- Normalise rows written before the decision. The old labels were client
-- influenced, so they cannot be shown as specific actions any more.
update public.board_activity
   set action = 'layout_applied',
       metadata = jsonb_build_object(
         'scope', case when action = 'tiers_reordered' then 'tiers' else 'friends' end
       )
 where action in ('rankings_randomized', 'rankings_cleared', 'rankings_restored', 'tiers_reordered');

-- ------------------------------------------------------- friend layout summary
-- Signature and request-id behaviour are unchanged for wire compatibility, but
-- p_action and p_meta are no longer copied into the feed. A caller can still
-- request a layout summary; it always becomes `layout_applied`, with a count
-- derived from p_moves. p_meta is still validated so the Task 08 payload guard
-- remains in force, but its contents are ignored.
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

-- ------------------------------------------------------------ tier reorder
-- Reordering is still a server-side action, but it is a layout summary rather
-- than an audit-grade claim. Keep the locked/expected-order guard from Task 04
-- and log one cosmetic event for either layout RPC.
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

revoke all on function public.reorder_tiers(uuid, uuid[], uuid[], uuid) from public, anon;
grant execute on function public.reorder_tiers(uuid, uuid[], uuid[], uuid) to authenticated;
revoke all on function public.reorder_tiers(uuid, uuid[], uuid) from public, anon;
grant execute on function public.reorder_tiers(uuid, uuid[], uuid) to authenticated;

-- --------------------------------------------------------- activity retention
-- The feed is cosmetic, so it does not need to be kept forever. A service-role
-- job can delete rows older than the clamped window. The browser has no
-- execute grant. (See supabase/snippets/board-activity-retention.sql.example.)
create or replace function public.prune_board_activity(p_days integer default 365)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_days integer;
  v_deleted integer;
begin
  v_days := least(greatest(coalesce(p_days, 365), 7), 3650);
  delete from public.board_activity
   where created_at < now() - make_interval(days => v_days);
  get diagnostics v_deleted = row_count;
  return v_deleted;
end $$;

revoke all on function public.prune_board_activity(integer) from public, anon, authenticated;
grant execute on function public.prune_board_activity(integer) to service_role;


-- ===== 20261210000013_quotas.sql =====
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


-- ===== 20261210000014_storage_delete_policy.sql =====
-- RANKED :: browser roles cannot delete Storage objects
--
-- Image removal is asynchronous: a friend/board trigger queues the path in
-- public.storage_cleanup_queue and the service-role worker re-checks that no
-- friend references it before deleting the object. The old editor DELETE policy
-- let a direct Storage/PostgREST call remove a live image without a queue row,
-- bypassing that reference check.
--
-- The worker uses the service role, which bypasses RLS and keeps its direct
-- Storage delete grant, so dropping only this policy is enough.

drop policy if exists "ranked_images_delete" on storage.objects;

-- Supabase grants storage DML to service_role by default, but restate the
-- worker's delete privilege so a fresh local/test project cannot drift.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant delete on storage.objects to service_role';
  end if;
end $$;


-- ===== 20261210000015_reorder_tiers_noop.sql =====
-- RANKED :: a no-op tier reorder must not write a layout summary
--
-- reorder_tiers is called on drop/undo and again on reconnect. When the
-- resulting order already matches the board, rewriting every position and
-- emitting a cosmetic `layout_applied` row is noise. Keep the mutation-log
-- completion so a retry of the same request id replays a completed no-op
-- instead of failing with `mutation_incomplete`.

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

  -- Nothing moved: skip the UPDATE and the cosmetic summary. Complete the
  -- mutation record so a retry is a successful replay, not an incomplete one.
  if coalesce(v_current, '{}'::uuid[]) is not distinct from coalesce(p_order, '{}'::uuid[]) then
    perform public.finish_mutation(p_request_id, '{}'::jsonb);
    return;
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


-- ===== 20261211000001_broadcast_policies.sql =====
-- RANKED :: 016 broadcast authorization
-- Cursors and remote drag previews travel over the board's private Realtime
-- channel as broadcast events. With private: true, Realtime Authorization
-- evaluates RLS on realtime.messages, so broadcast read (select) and publish
-- (insert) must be limited to members of the board encoded in the topic.
-- RLS cannot distinguish cursor from drag (or any other event): any board
-- member may publish any broadcast event. Payloads are cosmetic and untrusted,
-- so never use them for authorization.

-- Hosted projects expose realtime.messages and realtime.topic(); the local SQL
-- harness provides minimal stubs. Skip cleanly when neither is available so
-- plain PostgreSQL 16/17 setup still works. The drop-before-create keeps this
-- migration re-runnable like the presence one.
do $$
begin
  if to_regclass('realtime.messages') is null or to_regprocedure('realtime.topic()') is null then
    raise notice 'Realtime Authorization surface not found; broadcast policies skipped';
    return;
  end if;

  execute 'drop policy if exists "ranked_broadcast_read" on realtime.messages';
  execute $policy$
    create policy "ranked_broadcast_read"
    on realtime.messages for select to authenticated
    using (
      realtime.messages.extension = 'broadcast'
      and public.can_view(public.board_topic_id(realtime.topic()))
    )
  $policy$;

  execute 'drop policy if exists "ranked_broadcast_write" on realtime.messages';
  execute $policy$
    create policy "ranked_broadcast_write"
    on realtime.messages for insert to authenticated
    with check (
      realtime.messages.extension = 'broadcast'
      and public.can_view(public.board_topic_id(realtime.topic()))
    )
  $policy$;
end $$;

