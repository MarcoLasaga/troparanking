-- Hardening checks (WS9): indexes, payload validation, bulk GUC scope, and
-- mutation-log retention. Run after invitations.sql.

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
  ('00000000-0000-0000-0000-00000000000b', 'hardening-owner@test.local'),
  ('00000000-0000-0000-0000-00000000000c', 'retention-user@test.local')
on conflict (id) do nothing;

set request.jwt.claim.sub = '00000000-0000-0000-0000-00000000000b';
select public.create_board('Hardening Board', 'Hardening', 'Owner') as board \gset

-- ---------------------------------------------------------------- indexes
select public.test_assert(to_regclass('public.idx_boards_owner') is not null, 'boards(owner_id) index exists');
select public.test_assert(to_regclass('public.idx_activity_actor') is not null, 'board_activity(actor_id) index exists');
select public.test_assert(to_regclass('public.idx_friends_created_by') is not null, 'friends(created_by) index exists');
select public.test_assert(to_regclass('public.idx_invitations_created_by') is not null, 'board_invitations(created_by) index exists');
select public.test_assert(to_regclass('public.idx_members_invitation') is not null, 'board_members(invitation_id) index exists');
select public.test_assert(to_regclass('public.idx_friends_board_position') is not null, 'friends(board_id, position) index exists');

-- ------------------------------------------------------------- validation
update public.boards set settings = jsonb_build_object('theme', 'dark') where id = :'board';
select public.test_assert(
  (select settings->>'theme' from public.boards where id = :'board') = 'dark',
  'a small object settings payload is accepted');

select public.test_raises_like(
  format($sql$update public.boards set settings = '[]'::jsonb where id = %L$sql$, :'board'),
  '%boards_settings_valid%',
  'a non-object settings payload is rejected');

select public.test_raises_like(
  format($sql$update public.boards set settings = jsonb_build_object('blob', repeat('x', 20000)) where id = %L$sql$, :'board'),
  '%boards_settings_valid%',
  'an oversized settings payload is rejected');

select public.test_raises_like(
  format($sql$insert into public.board_activity (board_id, action, metadata) values (%L, 'test', '[]'::jsonb)$sql$, :'board'),
  '%board_activity_metadata_valid%',
  'a non-object activity metadata payload is rejected');

select public.test_raises_like(
  format($sql$insert into public.board_activity (board_id, action, metadata) values (%L, 'test', jsonb_build_object('blob', repeat('x', 20000)))$sql$, :'board'),
  '%board_activity_metadata_valid%',
  'an oversized activity metadata payload is rejected');

-- ---------------------------------------------------------- null payloads
select public.test_raises_like(
  format($sql$select public.add_friends(%L, null, null)$sql$, :'board'),
  '%invalid_payload%',
  'add_friends rejects a null payload');

select public.test_raises_like(
  format($sql$select public.add_friends(%L, '{}'::jsonb, null)$sql$, :'board'),
  '%invalid_payload%',
  'add_friends rejects a non-array payload');

select public.test_raises_like(
  format($sql$select public.apply_friend_layout(%L, null, null, '{}'::jsonb, null)$sql$, :'board'),
  '%invalid_payload%',
  'apply_friend_layout rejects a null moves payload');

select public.test_raises_like(
  format($sql$select public.apply_friend_layout(%L, '[]'::jsonb, 'ignored_action', '[]'::jsonb, null)$sql$, :'board'),
  '%invalid_payload%',
  'apply_friend_layout rejects non-object metadata');

select public.test_raises_like(
  format($sql$select public.apply_friend_layout(%L, '[]'::jsonb, 'ignored_action', jsonb_build_object('blob', repeat('x', 20000)), null)$sql$, :'board'),
  '%invalid_payload%',
  'apply_friend_layout rejects oversized metadata');

-- A bounded object metadata still logs one cosmetic summary, never the
-- caller's action or metadata.
select public.apply_friend_layout(:'board', '[]'::jsonb, 'ignored_action',
  jsonb_build_object('count', 999, 'name', 'Spoofed'), null);
select public.test_assert(
  (select count(*) from public.board_activity
    where board_id = :'board' and action = 'layout_applied'
      and metadata = jsonb_build_object('scope', 'friends', 'count', 0)) = 1,
  'a bounded layout call logs one server-derived cosmetic summary');
select public.test_assert(
  (select count(*) from public.board_activity
    where board_id = :'board' and action = 'ignored_action') = 0,
  'the caller-supplied action is not written to the feed');

-- --------------------------------------------------------- bulk GUC scope
select array_agg(id) as bulk_ids from public.add_friends(:'board', jsonb_build_array(
  jsonb_build_object('name', 'Bulk One', 'image_path', null, 'position', 1),
  jsonb_build_object('name', 'Bulk Two', 'image_path', null, 'position', 2)), null) \gset

select public.test_assert(
  coalesce(current_setting('ranked.bulk', true), '') <> 'on',
  'a committed bulk call does not leave ranked.bulk active');

begin;
select public.add_friends(:'board', jsonb_build_array(
  jsonb_build_object('name', 'Rollback One', 'image_path', null, 'position', 3),
  jsonb_build_object('name', 'Rollback Two', 'image_path', null, 'position', 4)), null);
rollback;
select public.test_assert(
  coalesce(current_setting('ranked.bulk', true), '') <> 'on',
  'a rolled-back bulk call does not leave ranked.bulk active');
select public.test_assert(
  (select count(*) from public.friends where board_id = :'board' and name like 'Rollback%') = 0,
  'the rolled-back bulk insert added no rows');

begin;
select public.test_raises(
  format($sql$select public.add_friends(%L, jsonb_build_array(
    jsonb_build_object('name', null, 'image_path', null, 'position', 5),
    jsonb_build_object('name', 'Bad Two', 'image_path', null, 'position', 6)), null)$sql$, :'board'),
  'a bulk insert with a null name fails');
select public.test_assert(
  coalesce(current_setting('ranked.bulk', true), '') <> 'on',
  'a failed bulk call does not leak ranked.bulk inside the caller transaction');
rollback;

-- -------------------------------------------------- mutation-log retention
insert into public.mutation_log (user_id, request_id, operation, status, result, created_at) values
  ('00000000-0000-0000-0000-00000000000c', 'bbbbbbbb-0000-4000-8000-000000000001', 'test', 'succeeded', '{}'::jsonb, now() - interval '10 days'),
  ('00000000-0000-0000-0000-00000000000c', 'bbbbbbbb-0000-4000-8000-000000000002', 'test', 'succeeded', '{}'::jsonb, now() - interval '3 days'),
  ('00000000-0000-0000-0000-00000000000c', 'bbbbbbbb-0000-4000-8000-000000000003', 'test', 'succeeded', '{}'::jsonb, now() - interval '12 hours');

select public.prune_mutation_log(0) as pruned_low \gset
select public.test_assert(:'pruned_low' = '2', 'prune_mutation_log(0) clamps to one day and deletes two old rows');
select public.test_assert(
  (select count(*) from public.mutation_log
    where user_id = '00000000-0000-0000-0000-00000000000c') = 1,
  'prune_mutation_log keeps the recent row');

select public.prune_mutation_log(null) as pruned_default \gset
select public.test_assert(:'pruned_default' = '0', 'the default seven-day window keeps the recent row');

select public.prune_mutation_log(100000) as pruned_high \gset
select public.test_assert(:'pruned_high' = '0', 'the upper clamp keeps rows younger than 365 days');

select public.test_assert(
  not has_function_privilege('authenticated', 'public.prune_mutation_log(integer)', 'execute'),
  'authenticated cannot prune mutation_log');
select public.test_assert(
  has_function_privilege('service_role', 'public.prune_mutation_log(integer)', 'execute'),
  'service_role can prune mutation_log');
select public.test_assert(
  has_function_privilege('authenticated', 'public.add_friends(uuid,jsonb,uuid)', 'execute'),
  'authenticated can still add friends after the payload-guard replacement');
select public.test_assert(
  has_function_privilege('authenticated', 'public.apply_friend_layout(uuid,jsonb,text,jsonb,uuid)', 'execute'),
  'authenticated can still apply layouts after the payload-guard replacement');
select public.test_assert(
  not has_function_privilege('anon', 'public.apply_friend_layout(uuid,jsonb,text,jsonb,uuid)', 'execute'),
  'anon cannot apply layouts');

set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-00000000000b';
select public.test_raises(
  $sql$select public.prune_mutation_log(7)$sql$,
  'an authenticated caller cannot execute prune_mutation_log');
reset role;
