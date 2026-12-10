-- Behavioural checks for the storage cleanup migration.
-- Run after bootstrap.sql + all migrations + setup.sql.

\set ON_ERROR_STOP on
set client_min_messages = warning;
\o /dev/null

create or replace function public.test_assert(p_cond boolean, p_msg text) returns void
language plpgsql as $$
begin
  if p_cond is not true then
    raise exception 'ASSERT FAILED: %', p_msg;
  end if;
end $$;

create or replace function public.test_raises(p_sql text, p_msg text) returns void
language plpgsql as $$
begin
  begin
    execute p_sql;
  exception when others then
    return;
  end;
  raise exception 'ASSERT FAILED (expected an error): %', p_msg;
end $$;

grant execute on function public.test_assert(boolean, text) to public;
grant execute on function public.test_raises(text, text) to public;

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-000000000001', 'owner@test.local'),
  ('00000000-0000-0000-0000-000000000002', 'editor@test.local'),
  ('00000000-0000-0000-0000-000000000003', 'viewer@test.local'),
  ('00000000-0000-0000-0000-000000000004', 'stranger@test.local'),
  ('00000000-0000-0000-0000-000000000005', 'cascade@test.local')
on conflict (id) do nothing;

-- ---------------------------------------------------------------- setup board
set request.jwt.claim.sub = '00000000-0000-0000-0000-000000000001';
select public.create_board('Test Board', 'Test Title', 'Owner') as board \gset

select public.test_assert(
  (select count(*) from public.boards where id = :'board') = 1,
  'create_board creates the board');
select public.test_assert(
  (select count(*) from public.board_members where board_id = :'board' and role = 'owner') = 1,
  'create_board creates exactly one owner membership');
select public.test_assert(
  (select count(*) from public.tiers where board_id = :'board') = 6,
  'create_board creates six tiers');

insert into public.board_members (board_id, user_id, role, display_name) values
  (:'board', '00000000-0000-0000-0000-000000000002', 'editor', 'Editor'),
  (:'board', '00000000-0000-0000-0000-000000000003', 'viewer', 'Viewer')
on conflict (board_id, user_id) do update
  set role = excluded.role, display_name = excluded.display_name;

set request.jwt.claim.sub = '00000000-0000-0000-0000-000000000001';
select public.add_friends(:'board', jsonb_build_array(
  jsonb_build_object('name', 'Alice', 'image_path', :'board' || '/a.jpg', 'position', 1),
  jsonb_build_object('name', 'Bob',   'image_path', :'board' || '/b.jpg', 'position', 2)
));

select id as alice from public.friends where board_id = :'board' and name = 'Alice' \gset
select id as bob   from public.friends where board_id = :'board' and name = 'Bob'   \gset

select public.test_assert(
  (select count(*) from public.storage_cleanup_queue) = 0,
  'inserting friends does not queue their images');

-- ------------------------------------------------------------- RLS / access
set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-000000000003';
select public.test_assert(
  (select count(*) from public.boards where id = :'board') = 1,
  'viewer can read the board');
select public.test_assert(
  (select count(*) from public.friends where board_id = :'board') = 2,
  'viewer can read friends');
update public.friends set name = 'Hacked' where id = :'alice';
select public.test_assert(
  (select name from public.friends where id = :'alice') = 'Alice',
  'viewer cannot update a friend');
delete from public.friends where id = :'alice';
select public.test_assert(
  exists (select 1 from public.friends where id = :'alice'),
  'viewer cannot delete a friend');

select public.test_raises(
  'select count(*) from public.storage_cleanup_queue',
  'authenticated cannot read the cleanup queue');
select public.test_raises(
  'select public.claim_storage_cleanup(10)',
  'authenticated cannot claim cleanup jobs');
select public.test_raises(
  'select public.complete_storage_cleanup(1, null)',
  'authenticated cannot complete cleanup jobs');
select public.test_raises(
  $sql$select public.enqueue_image_cleanup('x', null, 'test')$sql$,
  'authenticated cannot enqueue arbitrary paths');

set request.jwt.claim.sub = '00000000-0000-0000-0000-000000000004';
select public.test_assert(
  (select count(*) from public.boards) = 0,
  'stranger sees no boards');
select public.test_assert(
  (select count(*) from public.friends) = 0,
  'stranger sees no friends');
select public.test_assert(
  (select count(*) from public.board_activity) = 0,
  'stranger sees no activity');

-- ---------------------------------------------------- client-triggered cleanup
set request.jwt.claim.sub = '00000000-0000-0000-0000-000000000002';
select public.request_storage_cleanup(:'board', array[:'board' || '/failed.jpg']);
select public.request_storage_cleanup(:'board', array[:'board' || '/failed.jpg']);
select public.request_storage_cleanup(:'board', null);

reset role;
select public.test_assert(
  (select count(*) from public.storage_cleanup_queue
    where object_path = :'board' || '/failed.jpg') = 1,
  'client requests are deduped while pending');
select public.test_assert(
  (select reason from public.storage_cleanup_queue
    where object_path = :'board' || '/failed.jpg') = 'client_requested',
  'client request reason is recorded');

set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-000000000003';
select public.test_raises(
  format('select public.request_storage_cleanup(%L, array[%L])', :'board', :'board' || '/viewer.jpg'),
  'viewer cannot request cleanup');

set request.jwt.claim.sub = '00000000-0000-0000-0000-000000000004';
select public.test_raises(
  format('select public.request_storage_cleanup(%L, array[%L])', :'board', :'board' || '/stranger.jpg'),
  'stranger cannot request cleanup');

set request.jwt.claim.sub = '00000000-0000-0000-0000-000000000001';
select public.test_raises(
  format('select public.request_storage_cleanup(%L, array[%L])', :'board', 'other-board/x.jpg'),
  'path from another board is rejected');
select public.test_raises(
  format('select public.request_storage_cleanup(%L, array[%L])', :'board', :'board' || '/nested/file.jpg'),
  'nested path is rejected');
select public.test_raises(
  format($sql$select public.request_storage_cleanup(%L, array(select %L || '/' || g || '.jpg' from generate_series(1, 101) g))$sql$, :'board', :'board'),
  'more than 100 paths is rejected');

set role anon;
select public.test_raises(
  format('select public.request_storage_cleanup(%L, array[%L])', :'board', :'board' || '/anon.jpg'),
  'anon cannot request cleanup');
reset role;

-- --------------------------------------------------------- image path guards
select public.test_raises(
  format($sql$insert into public.friends (board_id, name, image_path, position) values (%L, 'Bad', 'other-board/x.jpg', 3)$sql$, :'board'),
  'image path outside the board is rejected');
select public.test_raises(
  format($sql$insert into public.friends (board_id, name, image_path, position) values (%L, 'Bad', %L, 3)$sql$, :'board', :'board' || '/bad path.jpg'),
  'image path with a space is rejected');
select public.test_raises(
  format($sql$insert into public.friends (board_id, name, image_path, position) values (%L, 'Bad', %L, 3)$sql$, :'board', :'board' || '/../evil.jpg'),
  'image path traversal is rejected');
select public.test_raises(
  format($sql$insert into public.friends (board_id, name, image_path, position) values (%L, 'Copy', %L, 3)$sql$, :'board', :'board' || '/b.jpg'),
  'two friends cannot share one image path');

-- A legacy path that only the old prefix check allowed must not block an
-- unrelated update once it exists.
alter table public.friends disable trigger friends_guard;
alter table public.friends disable trigger friends_image_path_guard;
insert into public.friends (board_id, name, image_path, position)
values (:'board', 'Legacy', :'board' || '/Legacy Photo.jpg', 10)
returning id as legacy \gset
alter table public.friends enable trigger friends_guard;
alter table public.friends enable trigger friends_image_path_guard;
update public.friends set name = 'Legacy Renamed' where id = :'legacy';
select public.test_assert(
  (select name from public.friends where id = :'legacy') = 'Legacy Renamed',
  'a legacy image path does not block a rename');
delete from public.friends where id = :'legacy';

-- ------------------------------------------------------- friend/board triggers
set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-000000000001';
update public.friends set image_path = :'board' || '/c.jpg' where id = :'alice';

reset role;
select public.test_assert(
  (select count(*) from public.storage_cleanup_queue
    where object_path = :'board' || '/a.jpg' and reason = 'image_replaced') = 1,
  'replacing an image queues the old path');
select public.test_assert(
  (select count(*) from public.storage_cleanup_queue
    where object_path = :'board' || '/c.jpg') = 0,
  'the new image path is not queued');

set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-000000000001';
update public.friends set image_path = :'board' || '/a.jpg' where id = :'alice';
update public.friends set name = 'Bobby' where id = :'bob';

reset role;
select public.test_assert(
  (select count(*) from public.storage_cleanup_queue
    where object_path = :'board' || '/a.jpg') = 0,
  're-referencing a path cancels its pending deletion');
select public.test_assert(
  (select count(*) from public.storage_cleanup_queue
    where object_path = :'board' || '/c.jpg' and reason = 'image_replaced') = 1,
  'the replaced path is queued');
select public.test_assert(
  (select count(*) from public.storage_cleanup_queue
    where object_path = :'board' || '/b.jpg') = 0,
  'renaming a friend does not queue its image');

set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-000000000001';
delete from public.friends where id = :'alice';
insert into public.friends (board_id, name, image_path, position)
values (:'board', 'Carol', :'board' || '/c.jpg', 3);

reset role;
select public.test_assert(
  (select count(*) from public.storage_cleanup_queue
    where object_path = :'board' || '/a.jpg' and reason = 'friend_deleted') = 1,
  'deleting a friend queues its image');
select public.test_assert(
  (select count(*) from public.storage_cleanup_queue
    where object_path = :'board' || '/c.jpg') = 0,
  'inserting a friend cancels a pending deletion for the same path');
select public.test_assert(
  (select count(*) from public.storage_cleanup_queue
    where object_path = :'board' || '/Legacy Photo.jpg' and reason = 'friend_deleted') = 1,
  'deleting a friend with a legacy path queues it');

-- A viewer delete must not enqueue anything or remove the board.
set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-000000000003';
delete from public.boards where id = :'board';

reset role;
select public.test_assert(
  (select count(*) from public.boards where id = :'board') = 1,
  'viewer cannot delete the board');
select public.test_assert(
  (select count(*) from public.storage_cleanup_queue
    where reason = 'board_deleted') = 0,
  'a blocked board delete does not queue images');

-- Owner delete queues every remaining path before the cascade.
set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-000000000001';
delete from public.boards where id = :'board';

reset role;
select public.test_assert(
  (select count(*) from public.boards where id = :'board') = 0,
  'owner can delete the board');
select public.test_assert(
  (select count(*) from public.friends where board_id = :'board') = 0,
  'board delete cascades friends');
select public.test_assert(
  (select count(*) from public.storage_cleanup_queue
    where object_path in (
      :'board' || '/a.jpg',
      :'board' || '/b.jpg',
      :'board' || '/c.jpg',
      :'board' || '/Legacy Photo.jpg',
      :'board' || '/failed.jpg')) = 5,
  'board delete queues every live and pending path');
select public.test_assert(
  (select count(*) from public.storage_cleanup_queue
    where object_path = :'board' || '/b.jpg' and reason = 'board_deleted') = 1,
  'board delete records the board_deleted reason');
select public.test_assert(
  (select count(*) from public.storage_cleanup_queue where processed_at is null) = 5,
  'queued rows survive the board cascade');

-- ------------------------------------------------------------- worker RPCs
select public.test_assert(
  pg_get_serial_sequence('public.storage_cleanup_queue', 'id') = 'public.storage_cleanup_queue_id_seq',
  'identity sequence name is stable');
select public.test_assert(
  (select count(*) from public.storage_cleanup_queue where attempts = 0) = 5,
  'new queue rows start with zero attempts');

set role service_role;
create temp table claim1 as select * from public.claim_storage_cleanup(50);
select public.test_assert((select count(*) from claim1) = 5, 'service_role claims the whole pending batch');
select public.test_assert(
  (select count(*) from claim1 where claimed_at is not null and attempts = 1) = 5,
  'claim marks claimed_at and increments attempts');
select public.test_assert(
  (select count(*) from public.claim_storage_cleanup(50)) = 0,
  'an immediate second claim finds no work');
reset role;

-- A crashed worker is reclaimable after ten minutes.
update public.storage_cleanup_queue
   set claimed_at = now() - interval '11 minutes'
 where processed_at is null;
set role service_role;
create temp table claim2 as select * from public.claim_storage_cleanup(50);
reset role;
select public.test_assert((select count(*) from claim2) = 5, 'stale claims are reclaimed');
select public.test_assert(
  (select count(*) from public.storage_cleanup_queue where attempts = 2) = 5,
  'reclaims increment attempts');

-- Complete four of the claimed rows successfully; one will fail.
set role service_role;
select id as fail_id from claim2 where object_path like '%/failed.jpg' \gset
delete from claim2 where id = :fail_id;
do $$
declare r record;
begin
  for r in select id from claim2 loop
    perform public.complete_storage_cleanup(r.id);
  end loop;
end $$;
select public.complete_storage_cleanup(:fail_id, 'boom');
reset role;
select public.test_assert(
  (select count(*) from public.storage_cleanup_queue
    where id in (select id from claim2) and id <> :fail_id
      and processed_at is not null
      and claimed_at is null
      and last_error is null) = 4,
  'success clears claimed_at/last_error and sets processed_at');
select public.test_assert(
  (select processed_at is null and claimed_at is null and last_error = 'boom'
     from public.storage_cleanup_queue where id = :fail_id),
  'a failure leaves the row pending with the error recorded');
select public.test_assert(
  (select available_at > now() + interval '3 minutes'
      and available_at < now() + interval '5 minutes'
     from public.storage_cleanup_queue where id = :fail_id),
  'attempt 2 backs off for about four minutes');

set role service_role;
create temp table claim3 as select * from public.claim_storage_cleanup(50);
reset role;
select public.test_assert((select count(*) from claim3) = 0, 'a backed-off row is not claimed early');

-- Backoff is capped at sixty minutes.
update public.storage_cleanup_queue set attempts = 30, available_at = now() - interval '1 minute' where id = :fail_id;
set role service_role;
create temp table claim4 as select * from public.claim_storage_cleanup(50);
select public.test_assert((select count(*) from claim4) = 1, 'the retried row is claimable again');
select public.complete_storage_cleanup(:fail_id, 'still failing');
reset role;
select public.test_assert(
  (select available_at > now() + interval '59 minutes'
      and available_at < now() + interval '61 minutes'
     from public.storage_cleanup_queue where id = :fail_id),
  'backoff is capped at sixty minutes');

-- A processed path can be queued again later; pending rows still dedupe.
select public.enqueue_image_cleanup(:'board' || '/a.jpg', :'board', 'requeued');
select public.enqueue_image_cleanup(:'board' || '/a.jpg', :'board', 'requeued');
select public.test_assert(
  (select count(*) from public.storage_cleanup_queue
    where object_path = :'board' || '/a.jpg' and processed_at is null) = 1,
  'a processed path can be requeued but pending rows stay unique');

-- ---------------------------------------------------- orphan reconciliation
set request.jwt.claim.sub = '00000000-0000-0000-0000-000000000001';
select public.create_board('Reconcile Board', 'Reconcile', 'Owner') as recon_board \gset
select public.add_friends(:'recon_board', jsonb_build_array(
  jsonb_build_object('name', 'Keep', 'image_path', :'recon_board' || '/keep.jpg', 'position', 1)));

insert into storage.buckets (id, name, public)
values ('other-bucket', 'other-bucket', false)
on conflict (id) do nothing;
insert into storage.objects (bucket_id, name) values
  ('friend-images', :'recon_board' || '/keep.jpg'),
  ('friend-images', :'recon_board' || '/orphan1.jpg'),
  ('friend-images', :'recon_board' || '/orphan2.jpg'),
  ('friend-images', :'recon_board' || '/orphan3.jpg'),
  ('other-bucket', :'recon_board' || '/other.jpg');

select public.enqueue_image_cleanup(:'recon_board' || '/orphan2.jpg', :'recon_board', 'already_pending');

set role service_role;
select public.test_assert(
  public.enqueue_orphaned_storage_objects(200) = 2,
  'reconcile queues only unreferenced objects in the bucket');
select public.test_assert(
  public.enqueue_orphaned_storage_objects(200) = 0,
  'reconcile is idempotent while orphans are pending');
reset role;
select public.test_assert(
  (select count(*) from public.storage_cleanup_queue
    where object_path = :'recon_board' || '/orphan2.jpg' and reason = 'already_pending') = 1,
  'reconcile leaves an existing pending row alone');
select public.test_assert(
  (select count(*) from public.storage_cleanup_queue
    where object_path = :'recon_board' || '/orphan1.jpg' and reason = 'orphan_reconciled') = 1,
  'reconcile records its reason');
select public.test_assert(
  (select count(*) from public.storage_cleanup_queue
    where object_path in (:'recon_board' || '/keep.jpg', :'recon_board' || '/other.jpg')) = 0,
  'reconcile skips referenced and other-bucket objects');

-- Each limited pass picks up the next batch because pending paths are skipped.
delete from public.storage_cleanup_queue
 where object_path like :'recon_board' || '/orphan%';
insert into storage.objects (bucket_id, name) values
  ('friend-images', :'recon_board' || '/orphan4.jpg'),
  ('friend-images', :'recon_board' || '/orphan5.jpg'),
  ('friend-images', :'recon_board' || '/orphan6.jpg');
set role service_role;
select public.enqueue_orphaned_storage_objects(1) as r1 \gset
select public.enqueue_orphaned_storage_objects(1) as r2 \gset
select public.enqueue_orphaned_storage_objects(1) as r3 \gset
select public.enqueue_orphaned_storage_objects(1) as r4 \gset
select public.enqueue_orphaned_storage_objects(1) as r5 \gset
select public.enqueue_orphaned_storage_objects(1) as r6 \gset
select public.enqueue_orphaned_storage_objects(1) as r7 \gset
reset role;
select public.test_assert(
  :r1 = 1 and :r2 = 1 and :r3 = 1 and :r4 = 1 and :r5 = 1 and :r6 = 1 and :r7 = 0,
  'limited reconcile passes walk through the orphan set');
select public.test_assert(
  (select count(distinct object_path) from public.storage_cleanup_queue
    where object_path like :'recon_board' || '/orphan%'
      and processed_at is null) = 6,
  'limited reconcile passes queue each orphan once');

-- A path re-referenced after reconciliation is removed from the queue.
insert into storage.objects (bucket_id, name)
values ('friend-images', :'recon_board' || '/reclaimed.jpg');
set role service_role;
select public.test_assert(
  public.enqueue_orphaned_storage_objects(200) = 1,
  'reconcile queues a newly discovered orphan');
reset role;
set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-000000000001';
insert into public.friends (board_id, name, image_path, position)
values (:'recon_board', 'Reclaimed', :'recon_board' || '/reclaimed.jpg', 2);
reset role;
select public.test_assert(
  (select count(*) from public.storage_cleanup_queue
    where object_path = :'recon_board' || '/reclaimed.jpg'
      and processed_at is null) = 0,
  're-referencing a reconciled path cancels its pending deletion');
set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-000000000001';
delete from public.friends where board_id = :'recon_board' and name = 'Reclaimed';
reset role;
select public.test_assert(
  (select count(*) from public.storage_cleanup_queue
    where object_path = :'recon_board' || '/reclaimed.jpg'
      and reason = 'friend_deleted') = 1,
  'deleting the re-referenced friend queues the path normally');

select public.test_assert(
  has_function_privilege('service_role', 'public.enqueue_orphaned_storage_objects(integer)', 'execute'),
  'service_role can reconcile');
select public.test_assert(
  not has_function_privilege('authenticated', 'public.enqueue_orphaned_storage_objects(integer)', 'execute'),
  'authenticated cannot reconcile');
select public.test_assert(
  not has_function_privilege('anon', 'public.enqueue_orphaned_storage_objects(integer)', 'execute'),
  'anon cannot reconcile');
set role authenticated;
select public.test_raises(
  'select public.enqueue_orphaned_storage_objects(10)',
  'authenticated cannot invoke reconciliation directly');
reset role;

-- ------------------------------------------- owner account deletion (RESTRICT)
-- D5 A + RESTRICT: an account that still owns a board cannot be deleted. Board
-- deletion itself still queues every image and still cascades memberships.
set request.jwt.claim.sub = '00000000-0000-0000-0000-000000000005';
select public.create_board('Cascade Board', 'Cascade', 'Cascade Owner') as cascade_board \gset
select public.add_friends(:'cascade_board', jsonb_build_array(
  jsonb_build_object('name', 'Zed', 'image_path', :'cascade_board' || '/z.jpg', 'position', 1)));

select public.test_raises(
  $sql$delete from auth.users where id = '00000000-0000-0000-0000-000000000005'$sql$,
  'deleting an owner account is blocked while it owns a board');
select public.test_assert(
  (select count(*) from public.boards where id = :'cascade_board') = 1,
  'RESTRICT leaves the owned board in place');
select public.test_assert(
  (select count(*) from public.storage_cleanup_queue
    where object_path = :'cascade_board' || '/z.jpg') = 0,
  'a blocked owner deletion queues nothing');

set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-000000000005';
delete from public.boards where id = :'cascade_board';
reset role;
select public.test_assert(
  (select count(*) from public.boards where id = :'cascade_board') = 0,
  'the owner can still delete the board');
select public.test_assert(
  (select count(*) from public.storage_cleanup_queue
    where object_path = :'cascade_board' || '/z.jpg' and reason = 'board_deleted') = 1,
  'board deletion queues board images');

delete from auth.users where id = '00000000-0000-0000-0000-000000000005';
select public.test_assert(
  (select count(*) from auth.users where id = '00000000-0000-0000-0000-000000000005') = 0,
  'the account can be deleted after the board is gone');

-- -------------------------------------------------------------- privileges
select public.test_assert(
  not has_table_privilege('authenticated', 'public.storage_cleanup_queue', 'select'),
  'authenticated has no queue table access');
select public.test_assert(
  not has_table_privilege('service_role', 'public.storage_cleanup_queue', 'select'),
  'service_role has no direct queue table access');
select public.test_assert(
  has_table_privilege('service_role', 'public.friends', 'select'),
  'service_role can check friend references');
select public.test_assert(
  has_function_privilege('service_role', 'public.claim_storage_cleanup(integer)', 'execute'),
  'service_role can claim');
select public.test_assert(
  has_function_privilege('service_role', 'public.complete_storage_cleanup(bigint,text)', 'execute'),
  'service_role can complete');
select public.test_assert(
  not has_function_privilege('authenticated', 'public.claim_storage_cleanup(integer)', 'execute'),
  'authenticated cannot claim');
select public.test_assert(
  not has_function_privilege('authenticated', 'public.complete_storage_cleanup(bigint,text)', 'execute'),
  'authenticated cannot complete');
select public.test_assert(
  not has_function_privilege('anon', 'public.request_storage_cleanup(uuid,text[])', 'execute'),
  'anon cannot request cleanup');
select public.test_assert(
  has_function_privilege('authenticated', 'public.request_storage_cleanup(uuid,text[])', 'execute'),
  'authenticated can request cleanup');

-- ------------------------------------- browser deletes vs the service worker
-- The editor DELETE policy is gone. The Storage API deletes rows from
-- storage.objects as the authenticated role, so no policy means no browser
-- delete, even for a board editor. The service role bypasses RLS and keeps its
-- direct delete grant for the cleanup worker.
select public.test_assert(
  not exists (
    select 1 from pg_policies
     where schemaname = 'storage' and tablename = 'objects'
       and policyname = 'ranked_images_delete'
  ),
  'the legacy editor storage delete policy is gone');

-- The reconcile board still exists; give the editor a membership there so the
-- browser-delete and failed-upload paths are exercised with an editor JWT.
insert into public.board_members (board_id, user_id, role, display_name)
values (:'recon_board', '00000000-0000-0000-0000-000000000002', 'editor', 'Editor')
on conflict (board_id, user_id) do update
  set role = excluded.role, display_name = excluded.display_name;

insert into storage.objects (bucket_id, name)
values ('friend-images', :'recon_board' || '/direct-delete.jpg')
on conflict do nothing;

set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-000000000002';
with d as (
  delete from storage.objects
   where bucket_id = 'friend-images'
     and name = :'recon_board' || '/direct-delete.jpg'
  returning id
)
select count(*) as denied_delete_rows from d \gset
reset role;
select public.test_assert(
  :'denied_delete_rows' = '0',
  'an editor cannot delete a live Storage object directly');
select public.test_assert(
  exists (
    select 1 from storage.objects
     where bucket_id = 'friend-images'
       and name = :'recon_board' || '/direct-delete.jpg'
  ),
  'the denied editor delete leaves the object in place');

-- Model the per-file upload failure path: the object write happened, then the
-- browser failed and calls request_storage_cleanup (never Storage DELETE).
insert into storage.objects (bucket_id, name)
values ('friend-images', :'recon_board' || '/upload-failed.jpg')
on conflict do nothing;
set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-000000000002';
select public.request_storage_cleanup(
  :'recon_board', array[:'recon_board' || '/upload-failed.jpg']);
reset role;
select public.test_assert(
  (select count(*) from public.storage_cleanup_queue
    where object_path = :'recon_board' || '/upload-failed.jpg'
      and processed_at is null) = 1,
  'a failed upload leaves a pending cleanup row');
select public.test_assert(
  (select reason from public.storage_cleanup_queue
    where object_path = :'recon_board' || '/upload-failed.jpg'
      and processed_at is null) = 'client_requested',
  'a failed upload is queued as a client request');
select public.test_assert(
  exists (
    select 1 from storage.objects
     where bucket_id = 'friend-images'
       and name = :'recon_board' || '/upload-failed.jpg'
  ),
  'the failed upload object vanishes only through the worker');

-- The service-role worker still claims the row and deletes the unreferenced
-- object (the Edge Function does the same storage remove with its key).
set role service_role;
select id as worker_queue_id
  from public.claim_storage_cleanup(200)
 where object_path = :'recon_board' || '/upload-failed.jpg' \gset
with d as (
  delete from storage.objects
   where bucket_id = 'friend-images'
     and name = :'recon_board' || '/upload-failed.jpg'
  returning id
)
select count(*) as worker_deleted_rows from d \gset
select public.complete_storage_cleanup(:worker_queue_id);
reset role;
select public.test_assert(
  :'worker_deleted_rows' = '1',
  'the service-role worker deletes an unreferenced queued object');
select public.test_assert(
  not exists (
    select 1 from storage.objects
     where bucket_id = 'friend-images'
       and name = :'recon_board' || '/upload-failed.jpg'
  ),
  'the worker delete removes the object');
select public.test_assert(
  (select processed_at is not null from public.storage_cleanup_queue
    where id = :worker_queue_id),
  'the worker records the completed cleanup row');

-- Done: the harness leaves the container disposable.
