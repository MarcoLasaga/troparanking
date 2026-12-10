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
