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
