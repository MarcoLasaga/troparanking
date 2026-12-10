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
