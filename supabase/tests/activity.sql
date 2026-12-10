-- Activity checks (WS7, D6 option B): cosmetic summaries, retry de-duplication,
-- stable ordering/pagination, and retention. Run after hardening.sql.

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
  ('00000000-0000-0000-0000-00000000000d', 'activity-owner@test.local')
on conflict (id) do nothing;

set request.jwt.claim.sub = '00000000-0000-0000-0000-00000000000d';
select public.create_board('Activity Board', 'Activity', 'Owner') as board \gset

-- The Task 08 bound is still the only metadata-size guard; this migration did
-- not add a second constraint.
select public.test_assert(
  (select count(*) from pg_constraint
    where conrelid = 'public.board_activity'::regclass
      and conname = 'board_activity_metadata_valid') = 1,
  'board_activity.metadata keeps its single Task 08 size/object constraint');

-- ------------------------------------------------ cosmetic layout summaries
select public.apply_friend_layout(
  :'board', '[]'::jsonb, 'friend_added',
  jsonb_build_object('name', 'Spoofed', 'count', 99),
  'cccccccc-0000-4000-8000-000000000001');

select public.test_assert(
  (select count(*) from public.board_activity
    where board_id = :'board' and action = 'layout_applied'
      and metadata = jsonb_build_object('scope', 'friends', 'count', 0)) = 1,
  'a layout call logs exactly one server-derived cosmetic summary');

select public.test_assert(
  (select count(*) from public.board_activity
    where board_id = :'board'
      and (action = 'friend_added' or metadata ? 'name')) = 0,
  'the caller cannot inject a privileged action or metadata');

-- A replay with the same request id must not log a second summary.
select public.apply_friend_layout(
  :'board', '[]'::jsonb, 'friend_added',
  jsonb_build_object('name', 'Spoofed', 'count', 99),
  'cccccccc-0000-4000-8000-000000000001');

select public.test_assert(
  (select count(*) from public.board_activity
    where board_id = :'board' and action = 'layout_applied'
      and metadata->>'scope' = 'friends') = 1,
  'a retried layout call logs the cosmetic summary once');

-- Reordering is also a cosmetic layout summary, and replays once. Use the
-- reversed order so this is a real change: a no-op reorder is covered below.
select array_agg(id order by position desc) as tier_order
  from public.tiers where board_id = :'board' \gset
select public.reorder_tiers(:'board', :'tier_order', 'cccccccc-0000-4000-8000-000000000002');
select public.reorder_tiers(:'board', :'tier_order', 'cccccccc-0000-4000-8000-000000000002');

select public.test_assert(
  (select count(*) from public.board_activity
    where board_id = :'board' and action = 'layout_applied'
      and metadata->>'scope' = 'tiers') = 1,
  'a retried tier reorder logs one cosmetic summary');

-- A reorder that matches the current order is a no-op: no activity row, and a
-- retry with the same request id still replays cleanly.
select count(*) as tier_summary_before
  from public.board_activity
 where board_id = :'board' and action = 'layout_applied'
   and metadata->>'scope' = 'tiers' \gset
select public.reorder_tiers(
  :'board', :'tier_order', :'tier_order', 'cccccccc-0000-4000-8000-000000000003');
select public.test_assert(
  (select count(*) from public.board_activity
    where board_id = :'board' and action = 'layout_applied'
      and metadata->>'scope' = 'tiers') = :'tier_summary_before'::bigint,
  'a no-op tier reorder logs no cosmetic summary');
select public.test_assert(
  (select array_agg(id order by position) from public.tiers where board_id = :'board')
    = :'tier_order'::uuid[],
  'a no-op tier reorder leaves the order unchanged');
select public.reorder_tiers(
  :'board', :'tier_order', :'tier_order', 'cccccccc-0000-4000-8000-000000000003');
select public.test_assert(
  (select count(*) from public.board_activity
    where board_id = :'board' and action = 'layout_applied'
      and metadata->>'scope' = 'tiers') = :'tier_summary_before'::bigint,
  'a retried no-op tier reorder still logs nothing');

select public.test_assert(
  (select count(*) from public.board_activity
    where board_id = :'board'
      and action in ('rankings_randomized', 'rankings_cleared',
                     'rankings_restored', 'tiers_reordered')) = 0,
  'no forgeable action name is written any more');

-- -------------------------------------------------- ordering and pagination
-- Rows with the same created_at are ordered by the id tie-breaker.
select now() - interval '2 hours' as tie_ts \gset
insert into public.board_activity (board_id, action, created_at)
  values (:'board', 'test_order', :'tie_ts')
  returning id as old_a \gset
insert into public.board_activity (board_id, action, created_at)
  values (:'board', 'test_order', :'tie_ts')
  returning id as old_b \gset
insert into public.board_activity (board_id, action, created_at)
  values (:'board', 'test_order', now() - interval '1 hour')
  returning id as newer \gset

select public.test_assert(
  (select array_agg(id order by created_at desc, id desc)
     from public.board_activity
    where board_id = :'board' and action = 'test_order')
  = array[:'newer'::bigint, :'old_b'::bigint, :'old_a'::bigint],
  'activity orders by created_at then id as a stable tie-breaker');

select array_agg(id order by created_at desc, id desc) as page1
  from (
    select id, created_at from public.board_activity
     where board_id = :'board' and action = 'test_order'
     order by created_at desc, id desc
     limit 2
  ) p \gset
select public.test_assert(
  (:'page1')::bigint[] = array[:'newer'::bigint, :'old_b'::bigint],
  'the first activity page contains the two newest rows');

select id as cursor
  from public.board_activity
 where board_id = :'board' and action = 'test_order'
 order by created_at desc, id desc
 offset 1 limit 1 \gset
select array_agg(id order by created_at desc, id desc) as page2
  from public.board_activity
 where board_id = :'board' and action = 'test_order'
   and id < :'cursor'::bigint \gset
select public.test_assert(
  (:'page2')::bigint[] = array[:'old_a'::bigint],
  'the id cursor returns exactly the next older page');

-- --------------------------------------------------------------- retention
insert into public.board_activity (board_id, action, created_at) values
  (:'board', 'test_retention', now() - interval '10 days'),
  (:'board', 'test_retention', now() - interval '3 days'),
  (:'board', 'test_retention', now() - interval '12 hours');

select public.prune_board_activity(0) as pruned_low \gset
select public.test_assert(:'pruned_low' = '1',
  'prune_board_activity(0) clamps to seven days and deletes the old row');
select public.test_assert(
  (select count(*) from public.board_activity
    where board_id = :'board' and action = 'test_retention') = 2,
  'retention keeps rows inside the window');

select public.prune_board_activity(100000) as pruned_high \gset
select public.test_assert(:'pruned_high' = '0',
  'the upper clamp keeps recent activity');
select public.prune_board_activity(null) as pruned_default \gset
select public.test_assert(:'pruned_default' = '0',
  'the default one-year window keeps recent activity');

select public.test_assert(
  not has_function_privilege('authenticated', 'public.prune_board_activity(integer)', 'execute'),
  'authenticated cannot prune activity');
select public.test_assert(
  has_function_privilege('service_role', 'public.prune_board_activity(integer)', 'execute'),
  'service_role can prune activity');

set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-00000000000d';
select public.test_raises(
  $sql$select public.prune_board_activity(365)$sql$,
  'an authenticated caller cannot execute prune_board_activity');
reset role;
