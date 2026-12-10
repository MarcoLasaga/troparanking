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
