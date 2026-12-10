-- Idempotency checks: replaying the same request id must not duplicate rows,
-- activity, or invitations. Run after storage_cleanup.sql.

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
  ('00000000-0000-0000-0000-000000000006', 'idem-owner@test.local'),
  ('00000000-0000-0000-0000-000000000007', 'idem-editor@test.local')
on conflict (id) do nothing;

-- ------------------------------------------------------- create_board replay
set request.jwt.claim.sub = '00000000-0000-0000-0000-000000000006';
select public.create_board('Idem Board', 'Idem', 'Owner', 'aaaaaaaa-0000-4000-8000-000000000001') as board1 \gset
select public.create_board('Idem Board', 'Idem', 'Owner', 'aaaaaaaa-0000-4000-8000-000000000001') as board1_replay \gset
select public.test_assert(:'board1_replay' = :'board1', 'create_board replays the same board id');
select public.test_assert(
  (select count(*) from public.boards where owner_id = '00000000-0000-0000-0000-000000000006') = 1,
  'create_board replay does not create a second board');
select public.test_assert(
  (select count(*) from public.board_activity
    where board_id = :'board1' and action = 'board_created') = 1,
  'create_board replay does not duplicate activity');
select public.test_assert(
  (select status from public.mutation_log
    where user_id = '00000000-0000-0000-0000-000000000006'
      and request_id = 'aaaaaaaa-0000-4000-8000-000000000001') = 'succeeded',
  'create_board stores a succeeded mutation');

select public.create_board('Idem Board 2', 'Idem', 'Owner', 'aaaaaaaa-0000-4000-8000-000000000002') as board2 \gset
select public.test_assert(:'board2' <> :'board1', 'a new request id creates a new board');

-- -------------------------------------------------------- add_friends replay
select array_agg(id::text order by id) as ids1
  from public.add_friends(:'board1', jsonb_build_array(
    jsonb_build_object('name', 'One', 'image_path', :'board1' || '/one.jpg', 'position', 1),
    jsonb_build_object('name', 'Two', 'image_path', :'board1' || '/two.jpg', 'position', 2)
  ), 'aaaaaaaa-0000-4000-8000-000000000003') \gset
select array_agg(id::text order by id) as ids1_replay
  from public.add_friends(:'board1', jsonb_build_array(
    jsonb_build_object('name', 'One', 'image_path', :'board1' || '/one.jpg', 'position', 1),
    jsonb_build_object('name', 'Two', 'image_path', :'board1' || '/two.jpg', 'position', 2)
  ), 'aaaaaaaa-0000-4000-8000-000000000003') \gset
select public.test_assert(:'ids1_replay' = :'ids1', 'add_friends replays the same rows');
select public.test_assert(
  (select count(*) from public.friends where board_id = :'board1') = 2,
  'add_friends replay does not create duplicate friends');
select public.test_assert(
  (select count(*) from public.board_activity
    where board_id = :'board1' and action = 'friends_added') = 1,
  'add_friends replay does not duplicate the batch activity');
select public.test_assert(
  (select count(*) from public.friends
    where board_id = :'board1' and image_path is not null) = 2,
  'add_friends keeps image paths on replay');

select id as f1 from public.friends where board_id = :'board1' and name = 'One' \gset
select id as f2 from public.friends where board_id = :'board1' and name = 'Two' \gset

-- ----------------------------------------------------------- add_tier replay
select id as tier1 from public.add_tier(
  :'board1', 'Z', '', '#112233', 7, 'aaaaaaaa-0000-4000-8000-000000000005') \gset
select id as tier1_replay from public.add_tier(
  :'board1', 'Z', '', '#112233', 7, 'aaaaaaaa-0000-4000-8000-000000000005') \gset
select public.test_assert(:'tier1_replay' = :'tier1', 'add_tier replays the same tier');
select public.test_assert(
  (select count(*) from public.tiers where board_id = :'board1' and name = 'Z') = 1,
  'add_tier replay does not create a duplicate tier');
select public.test_assert(
  (select count(*) from public.board_activity
    where board_id = :'board1' and action = 'tier_added'
      and metadata->>'name' = 'Z') = 1,
  'add_tier replay does not duplicate activity');

-- -------------------------------------------------- apply_friend_layout replay
select public.apply_friend_layout(:'board1', jsonb_build_array(
    jsonb_build_object('id', :'f1', 'tier_id', :'tier1', 'position', 1),
    jsonb_build_object('id', :'f2', 'tier_id', :'tier1', 'position', 2)
  ), 'rankings_randomized', jsonb_build_object('count', 2),
  'aaaaaaaa-0000-4000-8000-000000000006');
select public.apply_friend_layout(:'board1', jsonb_build_array(
    jsonb_build_object('id', :'f1', 'tier_id', :'tier1', 'position', 1),
    jsonb_build_object('id', :'f2', 'tier_id', :'tier1', 'position', 2)
  ), 'rankings_randomized', jsonb_build_object('count', 2),
  'aaaaaaaa-0000-4000-8000-000000000006');
select public.test_assert(
  (select count(*) from public.friends
    where board_id = :'board1' and tier_id = :'tier1') = 2,
  'apply_friend_layout applies the move');
select public.test_assert(
  (select count(*) from public.board_activity
    where board_id = :'board1' and action = 'layout_applied'
      and metadata->>'scope' = 'friends' and metadata->>'count' = '2') = 1,
  'apply_friend_layout replay does not duplicate the cosmetic summary');
select public.test_assert(
  (select count(*) from public.board_activity
    where board_id = :'board1'
      and action in ('rankings_randomized', 'rankings_cleared', 'rankings_restored')) = 0,
  'apply_friend_layout never writes a forgeable ranking action');

-- ------------------------------------------------------- reorder_tiers replay
-- Reverse the order so the first call is a real change; a no-op reorder is
-- deliberately not logged (see activity.sql).
select array_agg(id order by position desc) as tier_order
  from public.tiers where board_id = :'board1' \gset
select public.reorder_tiers(:'board1', :'tier_order', 'aaaaaaaa-0000-4000-8000-000000000007');
select public.reorder_tiers(:'board1', :'tier_order', 'aaaaaaaa-0000-4000-8000-000000000007');
select public.test_assert(
  (select count(*) from public.board_activity
    where board_id = :'board1' and action = 'layout_applied'
      and metadata->>'scope' = 'tiers') = 1,
  'reorder_tiers replay does not duplicate the cosmetic summary');
select public.test_assert(
  (select count(*) from public.board_activity
    where board_id = :'board1' and action = 'tiers_reordered') = 0,
  'reorder_tiers never writes the old forgeable summary');

-- ---------------------------------------------------- create_invitation replay
select id as inv1, token as token1
  from public.create_invitation(:'board1', 'editor', 24, null,
    'aaaaaaaa-0000-4000-8000-000000000008') \gset
select id as inv1_replay, token as token1_replay
  from public.create_invitation(:'board1', 'editor', 24, null,
    'aaaaaaaa-0000-4000-8000-000000000008') \gset
select public.test_assert(
  :'inv1_replay' = :'inv1' and :'token1_replay' = :'token1',
  'create_invitation replays the same invitation and token');
select public.test_assert(
  (select count(*) from public.board_invitations where board_id = :'board1') = 1,
  'create_invitation replay does not create a second link');

-- -------------------------------------------------------- duplicate replay
select new_board as dup_board, count(*) as dup_rows
  from public.duplicate_board(:'board1', 'Idem copy',
    'aaaaaaaa-0000-4000-8000-000000000009')
  group by new_board \gset
select new_board as dup_board_replay, count(*) as dup_rows_replay
  from public.duplicate_board(:'board1', 'Idem copy',
    'aaaaaaaa-0000-4000-8000-000000000009')
  group by new_board \gset
select public.test_assert(
  :'dup_board_replay' = :'dup_board' and :'dup_rows_replay' = :'dup_rows',
  'duplicate_board replays the same board and rows');
select public.test_assert(
  (select count(*) from public.board_activity
    where board_id = :'dup_board' and action = 'board_created'
      and metadata->>'duplicated' = 'true') = 1,
  'duplicate_board replay does not duplicate activity');
select public.test_assert(
  (select count(*) from public.boards
    where owner_id = '00000000-0000-0000-0000-000000000006') = 3,
  'duplicate_board replay does not create a second copy');

-- ------------------------------------------------ request ids are per user
insert into public.board_members (board_id, user_id, role, display_name)
values (:'board1', '00000000-0000-0000-0000-000000000007', 'editor', 'Idem Editor')
on conflict (board_id, user_id) do update set role = excluded.role;

set request.jwt.claim.sub = '00000000-0000-0000-0000-000000000007';
select public.add_friends(:'board1', jsonb_build_array(
  jsonb_build_object('name', 'Editor add', 'image_path', null, 'position', 3)
), 'aaaaaaaa-0000-4000-8000-000000000010');

set request.jwt.claim.sub = '00000000-0000-0000-0000-000000000006';
select public.add_friends(:'board1', jsonb_build_array(
  jsonb_build_object('name', 'Owner add', 'image_path', null, 'position', 4)
), 'aaaaaaaa-0000-4000-8000-000000000010');
select public.test_assert(
  (select count(*) from public.friends where board_id = :'board1') = 4,
  'the same request id by two users executes twice');

-- ------------------------------------------------ mismatched key/operation
set request.jwt.claim.sub = '00000000-0000-0000-0000-000000000006';
select public.test_raises(
  $sql$select public.create_board('Wrong', 'Wrong', 'Wrong', 'aaaaaaaa-0000-4000-8000-000000000003')$sql$,
  'a request id cannot be reused for a different operation');

-- ------------------------------------------- no duplicate role/invite events
select public.set_member_role(:'board1', '00000000-0000-0000-0000-000000000007', 'viewer');
select public.set_member_role(:'board1', '00000000-0000-0000-0000-000000000007', 'viewer');
select public.test_assert(
  (select count(*) from public.board_activity
    where board_id = :'board1' and action = 'member_role_changed'
      and metadata->>'role' = 'viewer') = 1,
  'setting the same role twice logs one event');
select public.set_member_role(:'board1', '00000000-0000-0000-0000-000000000007', 'editor');
select public.test_assert(
  (select count(*) from public.board_activity
    where board_id = :'board1' and action = 'member_role_changed') = 2,
  'a real role change logs a second event');

select public.revoke_invitation(:'inv1', false);
select public.revoke_invitation(:'inv1', false);
select public.test_assert(
  (select count(*) from public.board_activity
    where board_id = :'board1' and action = 'invitation_revoked') = 1,
  'revoking the same invitation twice logs one event');

-- ------------------------------------------------------------- privileges
select public.test_assert(
  not has_table_privilege('authenticated', 'public.mutation_log', 'select'),
  'authenticated cannot read mutation_log');
select public.test_assert(
  not has_table_privilege('service_role', 'public.mutation_log', 'select'),
  'service_role cannot read mutation_log');
select public.test_assert(
  not has_function_privilege('authenticated', 'public.claim_mutation(uuid,text)', 'execute'),
  'authenticated cannot claim mutations');
select public.test_assert(
  not has_function_privilege('authenticated', 'public.finish_mutation(uuid,jsonb)', 'execute'),
  'authenticated cannot finish mutations');
select public.test_assert(
  has_function_privilege('authenticated', 'public.create_board(text,text,text,uuid)', 'execute'),
  'authenticated can create boards');
select public.test_assert(
  has_function_privilege('authenticated', 'public.add_friends(uuid,jsonb,uuid)', 'execute'),
  'authenticated can add friends');
select public.test_assert(
  has_function_privilege('authenticated', 'public.add_tier(uuid,text,text,text,double precision,uuid)', 'execute'),
  'authenticated can add tiers');

set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-000000000006';
select public.test_raises(
  'select count(*) from public.mutation_log',
  'authenticated cannot select mutation_log');
select public.test_raises(
  $sql$select public.claim_mutation(gen_random_uuid(), 'x')$sql$,
  'authenticated cannot claim mutations directly');
reset role;

set role anon;
select public.test_raises(
  'select count(*) from public.mutation_log',
  'anon cannot select mutation_log');
reset role;
