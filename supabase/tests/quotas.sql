-- Quota checks (D8 = C): friend/tier/storage caps, grandfathering, direct
-- insert backstops, and the per-user write limiter. Run after hardening.sql.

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

create or replace function public.test_raises_like(p_sql text, p_like text, p_msg text) returns void
language plpgsql as $$
declare v_msg text;
begin
  begin
    execute p_sql;
  exception when others then
    get stacked diagnostics v_msg = message_text;
    if v_msg not like p_like then
      raise exception 'ASSERT FAILED: % (got "%")', p_msg, v_msg;
    end if;
    return;
  end;
  raise exception 'ASSERT FAILED (expected an error): %', p_msg;
end $$;

grant execute on function public.test_assert(boolean, text) to public;
grant execute on function public.test_raises(text, text) to public;
grant execute on function public.test_raises_like(text, text, text) to public;

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-0000000000d1', 'quota-owner@test.local'),
  ('00000000-0000-0000-0000-0000000000d2', 'quota-rate@test.local')
on conflict (id) do nothing;

-- Fixed boards are shared with the concurrency checks in scripts/test-sql.sh.
begin;
insert into public.boards (id, name, title, owner_id) values
  ('aaaaaaaa-0000-4000-8000-0000000000f1', 'Quota friends', 'Quota', '00000000-0000-0000-0000-0000000000d1'),
  ('aaaaaaaa-0000-4000-8000-0000000000f2', 'Quota tiers', 'Quota', '00000000-0000-0000-0000-0000000000d1'),
  ('aaaaaaaa-0000-4000-8000-0000000000f3', 'Quota grand friends', 'Quota', '00000000-0000-0000-0000-0000000000d1'),
  ('aaaaaaaa-0000-4000-8000-0000000000f4', 'Quota storage', 'Quota', '00000000-0000-0000-0000-0000000000d1'),
  ('aaaaaaaa-0000-4000-8000-0000000000f5', 'Quota grand storage', 'Quota', '00000000-0000-0000-0000-0000000000d1'),
  ('aaaaaaaa-0000-4000-8000-0000000000f6', 'Quota grand tiers', 'Quota', '00000000-0000-0000-0000-0000000000d1'),
  ('aaaaaaaa-0000-4000-8000-0000000000f7', 'Quota direct writes', 'Quota', '00000000-0000-0000-0000-0000000000d2'),
  ('aaaaaaaa-0000-4000-8000-0000000000f8', 'Quota batch', 'Quota', '00000000-0000-0000-0000-0000000000d1')
on conflict (id) do nothing;

insert into public.board_members (board_id, user_id, role, display_name)
select b.id, b.owner_id, 'owner', 'Quota Owner'
  from public.boards b
 where b.id in (
   'aaaaaaaa-0000-4000-8000-0000000000f1',
   'aaaaaaaa-0000-4000-8000-0000000000f2',
   'aaaaaaaa-0000-4000-8000-0000000000f3',
   'aaaaaaaa-0000-4000-8000-0000000000f4',
   'aaaaaaaa-0000-4000-8000-0000000000f5',
   'aaaaaaaa-0000-4000-8000-0000000000f6',
   'aaaaaaaa-0000-4000-8000-0000000000f7',
   'aaaaaaaa-0000-4000-8000-0000000000f8')
on conflict (board_id, user_id) do update
  set role = 'owner', display_name = excluded.display_name;
commit;

-- 499 friends: enough to test a one-row add and the two-session race.
insert into public.friends (board_id, name, position)
select 'aaaaaaaa-0000-4000-8000-0000000000f1', 'Friend ' || g, g
  from generate_series(1, 499) g;

-- 29 tiers: the race board.
insert into public.tiers (board_id, name, label, color, position)
select 'aaaaaaaa-0000-4000-8000-0000000000f2', 'T' || g, '', '#8A8A8A', g
  from generate_series(1, 29) g;

set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000d1';

-- --------------------------------------------------------------- friend cap
select public.test_raises_like(
  format($sql$select public.add_friends(%L, jsonb_build_array(
    jsonb_build_object('name', 'Batch A', 'image_path', null, 'position', 500),
    jsonb_build_object('name', 'Batch B', 'image_path', null, 'position', 501)), null)$sql$,
    'aaaaaaaa-0000-4000-8000-0000000000f1'),
  '%friend_limit_reached%',
  'a batch that would pass 500 friends is rejected before any row is inserted');
select public.test_assert(
  (select count(*) from public.friends where board_id = 'aaaaaaaa-0000-4000-8000-0000000000f1') = 499,
  'the rejected batch inserted no friends');

select public.add_friends('aaaaaaaa-0000-4000-8000-0000000000f1', jsonb_build_array(
  jsonb_build_object('name', 'The 500th', 'image_path', null, 'position', 500)), null);
select public.test_assert(
  (select count(*) from public.friends where board_id = 'aaaaaaaa-0000-4000-8000-0000000000f1') = 500,
  'the 500th friend is accepted');

select public.test_raises_like(
  $sql$insert into public.friends (board_id, name, position)
       values ('aaaaaaaa-0000-4000-8000-0000000000f1', 'Direct 501', 501)$sql$,
  '%friend_limit_reached%',
  'a direct insert cannot pass the friend cap');

select public.test_raises_like(
  $sql$select public.add_friends('aaaaaaaa-0000-4000-8000-0000000000f1', jsonb_build_array(
    jsonb_build_object('name', 'One more', 'image_path', null, 'position', 501)), null)$sql$,
  '%friend_limit_reached%',
  'add_friends cannot pass the friend cap');

-- Put the fixed race board back at 499 for the concurrent check.
delete from public.friends
 where id = (select id from public.friends
              where board_id = 'aaaaaaaa-0000-4000-8000-0000000000f1'
              order by position limit 1);
select public.test_assert(
  (select count(*) from public.friends where board_id = 'aaaaaaaa-0000-4000-8000-0000000000f1') = 499,
  'the race board is back at 499 friends');
select public.test_raises_like(
  $sql$insert into public.friends (board_id, name, position)
       select 'aaaaaaaa-0000-4000-8000-0000000000f1', 'Multi ' || g, 9000 + g
         from generate_series(1, 2) g$sql$,
  '%friend_limit_reached%',
  'a multi-row direct insert cannot pass the friend cap');
select public.test_assert(
  (select count(*) from public.friends where board_id = 'aaaaaaaa-0000-4000-8000-0000000000f1') = 499,
  'the multi-row direct insert inserted no friends');

-- ------------------------------------------------------- 100-item batch cap
-- The client raises its cap to 100; the database keeps the same limit.
delete from public.write_rate_limits where user_id = '00000000-0000-0000-0000-0000000000d1';
select public.add_friends(
  'aaaaaaaa-0000-4000-8000-0000000000f8',
  (select jsonb_agg(jsonb_build_object('name', 'Batch ' || g, 'image_path', null, 'position', g))
     from generate_series(1, 100) g),
  null);
select public.test_assert(
  (select count(*) from public.friends where board_id = 'aaaaaaaa-0000-4000-8000-0000000000f8') = 100,
  'add_friends accepts exactly 100 items');
select public.test_assert(
  (select writes from public.write_rate_limits
    where user_id = '00000000-0000-0000-0000-0000000000d1'
      and window_start = date_trunc('minute', now())) = 1,
  'a 100-friend bulk add consumes one write slot');
select public.test_raises_like(
  $sql$select public.add_friends(
    'aaaaaaaa-0000-4000-8000-0000000000f8',
    (select jsonb_agg(jsonb_build_object('name', 'Over ' || g, 'image_path', null, 'position', g))
       from generate_series(1, 101) g),
    null)$sql$,
  '%invalid_payload%',
  'add_friends rejects a 101-item batch');
select public.test_assert(
  (select count(*) from public.friends where board_id = 'aaaaaaaa-0000-4000-8000-0000000000f8') = 100,
  'the rejected 101-item batch inserted no friends');

-- ------------------------------------------------------------ grandfathered
alter table public.friends disable trigger friends_quota;
insert into public.friends (board_id, name, position)
select 'aaaaaaaa-0000-4000-8000-0000000000f3', 'Legacy ' || g, g
  from generate_series(1, 510) g;
alter table public.friends enable trigger friends_quota;

select public.test_assert(
  (select count(*) from public.friends where board_id = 'aaaaaaaa-0000-4000-8000-0000000000f3') = 510,
  'a grandfather board above the friend cap keeps every row');
update public.friends set name = name || ' renamed'
 where board_id = 'aaaaaaaa-0000-4000-8000-0000000000f3'
   and name = 'Legacy 1';
select public.test_assert(
  (select count(*) from public.friends where board_id = 'aaaaaaaa-0000-4000-8000-0000000000f3') = 510,
  'editing an existing friend on a grandfather board still works');
select public.test_raises_like(
  $sql$select public.add_friends('aaaaaaaa-0000-4000-8000-0000000000f3', jsonb_build_array(
    jsonb_build_object('name', 'Over cap', 'image_path', null, 'position', 511)), null)$sql$,
  '%friend_limit_reached%',
  'a grandfather board only blocks new friends');
select public.test_raises_like(
  $sql$select public.duplicate_board('aaaaaaaa-0000-4000-8000-0000000000f3', 'Too big copy')$sql$,
  '%friend_limit_reached%',
  'duplicating a grandfather board above the friend cap is rejected');

-- Deleting from a grandfathered board is allowed and never asks for room.
delete from public.friends
 where board_id = 'aaaaaaaa-0000-4000-8000-0000000000f3' and name = 'Legacy 2';
select public.test_assert(
  (select count(*) from public.friends where board_id = 'aaaaaaaa-0000-4000-8000-0000000000f3') = 509,
  'a grandfather friend board can still delete');
select public.test_raises_like(
  $sql$insert into public.friends (board_id, name, position)
       values ('aaaaaaaa-0000-4000-8000-0000000000f3', 'Still over cap', 600)$sql$,
  '%friend_limit_reached%',
  'a delete does not reopen writes while the board is still over the friend cap');

-- ---------------------------------------------------------------- tier cap
select public.add_tier('aaaaaaaa-0000-4000-8000-0000000000f2', 'T30', '', '#8A8A8A', 30, null);
select public.test_assert(
  (select count(*) from public.tiers where board_id = 'aaaaaaaa-0000-4000-8000-0000000000f2') = 30,
  'the 30th tier is accepted');
select public.test_raises_like(
  $sql$insert into public.tiers (board_id, name, label, color, position)
       values ('aaaaaaaa-0000-4000-8000-0000000000f2', 'T31', '', '#8A8A8A', 31)$sql$,
  '%tier_limit_reached%',
  'a direct insert cannot pass the tier cap');
select public.test_raises_like(
  $sql$select public.add_tier('aaaaaaaa-0000-4000-8000-0000000000f2', 'T31', '', '#8A8A8A', 31, null)$sql$,
  '%tier_limit_reached%',
  'add_tier cannot pass the tier cap');

delete from public.tiers
 where id = (select id from public.tiers
              where board_id = 'aaaaaaaa-0000-4000-8000-0000000000f2'
              order by position desc limit 1);
select public.test_assert(
  (select count(*) from public.tiers where board_id = 'aaaaaaaa-0000-4000-8000-0000000000f2') = 29,
  'the race board is back at 29 tiers');

alter table public.tiers disable trigger tiers_quota;
insert into public.tiers (board_id, name, label, color, position)
select 'aaaaaaaa-0000-4000-8000-0000000000f6', 'G' || g, '', '#8A8A8A', g
  from generate_series(1, 35) g;
alter table public.tiers enable trigger tiers_quota;
select public.test_assert(
  (select count(*) from public.tiers where board_id = 'aaaaaaaa-0000-4000-8000-0000000000f6') = 35,
  'a grandfather board above the tier cap keeps every row');
update public.tiers set label = 'still editable'
 where board_id = 'aaaaaaaa-0000-4000-8000-0000000000f6' and name = 'G1';
select public.test_raises_like(
  $sql$select public.add_tier('aaaaaaaa-0000-4000-8000-0000000000f6', 'G36', '', '#8A8A8A', 36, null)$sql$,
  '%tier_limit_reached%',
  'a grandfather tier board only blocks new tiers');
select public.test_raises_like(
  $sql$select public.duplicate_board('aaaaaaaa-0000-4000-8000-0000000000f6', 'Too many tiers copy')$sql$,
  '%tier_limit_reached%',
  'duplicating a grandfather board above the tier cap is rejected');
delete from public.tiers
 where board_id = 'aaaaaaaa-0000-4000-8000-0000000000f6' and name = 'G35';
select public.test_assert(
  (select count(*) from public.tiers where board_id = 'aaaaaaaa-0000-4000-8000-0000000000f6') = 34,
  'a grandfather tier board can still delete');
select public.test_raises_like(
  $sql$insert into public.tiers (board_id, name, label, color, position)
       values ('aaaaaaaa-0000-4000-8000-0000000000f6', 'G36b', '', '#8A8A8A', 36)$sql$,
  '%tier_limit_reached%',
  'a delete does not reopen writes while the board is still over the tier cap');

-- ------------------------------------------------------------ storage quota
insert into storage.objects (bucket_id, name, metadata) values
  ('friend-images', 'aaaaaaaa-0000-4000-8000-0000000000f4/one.jpg',   '{"size": 209715200}'),
  ('friend-images', 'aaaaaaaa-0000-4000-8000-0000000000f4/two.jpg',   '{"size": 62914560}'),
  ('friend-images', 'aaaaaaaa-0000-4000-8000-0000000000f4/small.jpg', '{"size": 10485760}'),
  ('friend-images', 'aaaaaaaa-0000-4000-8000-0000000000f5/legacy.jpg','{"size": 314572800}'),
  ('friend-images', 'aaaaaaaa-0000-4000-8000-0000000000f5/small.jpg', '{"size": 10485760}')
on conflict do nothing;

select public.add_friends('aaaaaaaa-0000-4000-8000-0000000000f4', jsonb_build_array(
  jsonb_build_object('name', 'Heavy', 'image_path', 'aaaaaaaa-0000-4000-8000-0000000000f4/one.jpg', 'position', 1)), null);
select public.test_assert(
  (public.get_board_quota('aaaaaaaa-0000-4000-8000-0000000000f4')->>'storage_bytes')::bigint = 209715200,
  'a 200 MB referenced image is allowed');
select public.test_assert(
  (public.get_board_quota('aaaaaaaa-0000-4000-8000-0000000000f4')->>'storage_object_count')::bigint = 1,
  'quota counts only referenced images');

select public.test_raises_like(
  $sql$select public.add_friends('aaaaaaaa-0000-4000-8000-0000000000f4', jsonb_build_array(
    jsonb_build_object('name', 'Too heavy', 'image_path', 'aaaaaaaa-0000-4000-8000-0000000000f4/two.jpg', 'position', 2)), null)$sql$,
  '%storage_limit_reached%',
  'adding an image past 250 MB is rejected');
select public.test_assert(
  (select count(*) from public.friends where board_id = 'aaaaaaaa-0000-4000-8000-0000000000f4') = 1,
  'the rejected storage write inserted no friend');
select public.test_assert(
  (public.get_board_quota('aaaaaaaa-0000-4000-8000-0000000000f4')->>'storage_bytes')::bigint = 209715200,
  'the rejected write did not change referenced storage');

-- Replacing a large image with a small one is measured as -old + new.
update public.friends
   set image_path = 'aaaaaaaa-0000-4000-8000-0000000000f4/small.jpg'
 where board_id = 'aaaaaaaa-0000-4000-8000-0000000000f4' and name = 'Heavy';
select public.test_assert(
  (public.get_board_quota('aaaaaaaa-0000-4000-8000-0000000000f4')->>'storage_bytes')::bigint = 10485760,
  'a smaller replacement frees storage instead of double-counting the old image');
select public.add_friends('aaaaaaaa-0000-4000-8000-0000000000f4', jsonb_build_array(
  jsonb_build_object('name', 'Now fits', 'image_path', 'aaaaaaaa-0000-4000-8000-0000000000f4/two.jpg', 'position', 2)), null);
select public.test_assert(
  (public.get_board_quota('aaaaaaaa-0000-4000-8000-0000000000f4')->>'storage_bytes')::bigint = 73400320,
  'after the replacement the 60 MB image fits');

-- Grandfather an existing board above 250 MB.
alter table public.friends disable trigger friends_quota;
insert into public.friends (board_id, name, image_path, position)
values ('aaaaaaaa-0000-4000-8000-0000000000f5', 'Legacy heavy',
        'aaaaaaaa-0000-4000-8000-0000000000f5/legacy.jpg', 1);
alter table public.friends enable trigger friends_quota;

select public.test_assert(
  (public.get_board_quota('aaaaaaaa-0000-4000-8000-0000000000f5')->>'storage_bytes')::bigint = 314572800,
  'a grandfather board above the storage cap keeps its image');
update public.friends set name = 'Legacy heavy renamed'
 where board_id = 'aaaaaaaa-0000-4000-8000-0000000000f5';
select public.test_assert(
  (select count(*) from public.friends where board_id = 'aaaaaaaa-0000-4000-8000-0000000000f5') = 1,
  'editing a grandfather storage board still works');
select public.test_raises_like(
  $sql$select public.add_friends('aaaaaaaa-0000-4000-8000-0000000000f5', jsonb_build_array(
    jsonb_build_object('name', 'New image', 'image_path', 'aaaaaaaa-0000-4000-8000-0000000000f5/small.jpg', 'position', 2)), null)$sql$,
  '%storage_limit_reached%',
  'a grandfather storage board only blocks new images');
select public.test_raises_like(
  $sql$select public.duplicate_board('aaaaaaaa-0000-4000-8000-0000000000f5', 'Too heavy copy')$sql$,
  '%storage_limit_reached%',
  'duplicating a grandfather board above the storage cap is rejected');

-- A grandfathered over-quota board can still read and delete; deletion frees
-- the referenced bytes and queues the object for the worker.
select public.test_assert(
  (public.get_board_quota('aaaaaaaa-0000-4000-8000-0000000000f5')->>'storage_bytes')::bigint = 314572800,
  'an over-quota grandfather board remains readable');
delete from public.friends
 where board_id = 'aaaaaaaa-0000-4000-8000-0000000000f5' and name = 'Legacy heavy renamed';
select public.test_assert(
  (select count(*) from public.friends where board_id = 'aaaaaaaa-0000-4000-8000-0000000000f5') = 0,
  'an over-quota grandfather board can delete its friend');
select public.test_assert(
  (public.get_board_quota('aaaaaaaa-0000-4000-8000-0000000000f5')->>'storage_bytes')::bigint = 0,
  'deleting the friend frees grandfathered storage usage');
select public.test_assert(
  (select count(*) from public.storage_cleanup_queue
    where object_path = 'aaaaaaaa-0000-4000-8000-0000000000f5/legacy.jpg'
      and reason = 'friend_deleted'
      and processed_at is null) = 1,
  'deleting a grandfathered image queues it for the worker');

-- ------------------------------------------------------------- rate limit
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000d2';
delete from public.write_rate_limits where user_id = '00000000-0000-0000-0000-0000000000d2';

select public.enforce_write_rate_limit() from generate_series(1, 60);
select public.test_assert(
  (select writes from public.write_rate_limits
    where user_id = '00000000-0000-0000-0000-0000000000d2'
      and window_start = date_trunc('minute', now())) = 60,
  '60 writes fit in one minute');
select public.test_raises_like(
  $sql$select public.enforce_write_rate_limit()$sql$,
  '%rate_limited%',
  'the 61st write is blocked');
select public.test_raises_like(
  $sql$select public.create_board('Rate limited', 'Rate', 'Owner')$sql$,
  '%rate_limited%',
  'a mutating RPC is blocked by the same limiter');
select public.test_raises_like(
  $sql$insert into public.friends (board_id, name, position)
       values ('aaaaaaaa-0000-4000-8000-0000000000f7', 'Direct rate', 1)$sql$,
  '%rate_limited%',
  'a direct table write is blocked by the same limiter');
select public.test_assert(
  (select count(*) from public.friends where board_id = 'aaaaaaaa-0000-4000-8000-0000000000f7') = 0,
  'the rate-limited direct insert added no row');

-- The limiter is keyed by user, so another user has an independent window.
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000d1';
delete from public.write_rate_limits where user_id = '00000000-0000-0000-0000-0000000000d1';
select public.enforce_write_rate_limit();
select public.test_assert(
  (select writes from public.write_rate_limits
    where user_id = '00000000-0000-0000-0000-0000000000d1'
      and window_start = date_trunc('minute', now())) = 1,
  'a different user starts with a fresh write bucket');
select public.test_assert(
  (select writes from public.write_rate_limits
    where user_id = '00000000-0000-0000-0000-0000000000d2'
      and window_start = date_trunc('minute', now())) = 60,
  'one user’s limit does not consume another user’s slots');
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000d2';

-- Move the filled window into the past; the next call starts a new window.
update public.write_rate_limits
   set window_start = date_trunc('minute', now()) - interval '1 minute'
 where user_id = '00000000-0000-0000-0000-0000000000d2';
select public.enforce_write_rate_limit();
select public.test_assert(
  (select writes from public.write_rate_limits
    where user_id = '00000000-0000-0000-0000-0000000000d2'
      and window_start = date_trunc('minute', now())) = 1,
  'the limiter resets in a new one-minute window');

-- A direct UPDATE consumes exactly one operation through the row trigger.
delete from public.write_rate_limits where user_id = '00000000-0000-0000-0000-0000000000d2';
update public.boards set title = 'Direct write counted'
 where id = 'aaaaaaaa-0000-4000-8000-0000000000f7';
select public.test_assert(
  (select writes from public.write_rate_limits
    where user_id = '00000000-0000-0000-0000-0000000000d2'
      and window_start = date_trunc('minute', now())) = 1,
  'a direct table update consumes one limiter operation');
delete from public.write_rate_limits where user_id = '00000000-0000-0000-0000-0000000000d2';

-- ------------------------------------------- retried request ids are free
-- A retry after a lost response replays the first result and must not consume
-- another slot in the per-user write window.
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000d2';
delete from public.write_rate_limits where user_id = '00000000-0000-0000-0000-0000000000d2';
select id as retry_friend from public.add_friends(
  'aaaaaaaa-0000-4000-8000-0000000000f7',
  jsonb_build_array(jsonb_build_object('name', 'Retry One', 'image_path', null, 'position', 1)),
  'dddddddd-0000-4000-8000-0000000000d2') \gset
select id as retry_friend_again from public.add_friends(
  'aaaaaaaa-0000-4000-8000-0000000000f7',
  jsonb_build_array(jsonb_build_object('name', 'Retry One', 'image_path', null, 'position', 1)),
  'dddddddd-0000-4000-8000-0000000000d2') \gset
select public.test_assert(
  :'retry_friend_again' = :'retry_friend',
  'a retried add_friends returns the original row');
select public.test_assert(
  (select count(*) from public.friends where board_id = 'aaaaaaaa-0000-4000-8000-0000000000f7') = 1,
  'a retried add_friends does not insert duplicates');
select public.test_assert(
  (select writes from public.write_rate_limits
    where user_id = '00000000-0000-0000-0000-0000000000d2'
      and window_start = date_trunc('minute', now())) = 1,
  'a retried request id consumes only one write slot');

-- ------------------------------------------------------------- privileges
select public.test_assert(
  has_function_privilege('authenticated', 'public.get_board_quota(uuid)', 'execute'),
  'authenticated can read its board quota');
select public.test_assert(
  not has_function_privilege('authenticated', 'public.enforce_write_rate_limit()', 'execute'),
  'authenticated cannot increment the limiter directly');
select public.test_assert(
  not has_function_privilege('authenticated', 'public.assert_friend_capacity(uuid,integer)', 'execute'),
  'authenticated cannot call quota helpers');
select public.test_assert(
  not has_table_privilege('authenticated', 'public.write_rate_limits', 'select'),
  'authenticated cannot read the rate-limit table');
select public.test_assert(
  not has_table_privilege('anon', 'public.write_rate_limits', 'select'),
  'anon cannot read the rate-limit table');

set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000d1';
select public.test_raises(
  'select public.enforce_write_rate_limit()',
  'authenticated cannot call the limiter helper');
reset role;
