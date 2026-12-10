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
