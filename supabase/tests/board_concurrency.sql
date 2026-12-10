-- Board concurrency (D7 option A): board versions, locked respacing and
-- preconditioned tier reorders. Run after hardening.sql (it reuses test_assert).
--
-- The two-connection race for respace-vs-move lives in scripts/test-sql.sh.

\set ON_ERROR_STOP on
set client_min_messages = warning;
\o /dev/null

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-00000000000d', 'concurrency-owner@test.local'),
  ('00000000-0000-0000-0000-00000000000e', 'concurrency-editor@test.local')
on conflict (id) do nothing;

set request.jwt.claim.sub = '00000000-0000-0000-0000-00000000000d';
select public.create_board('Concurrency Board', 'Concurrency', 'Owner') as board \gset

insert into public.board_members (board_id, user_id, role, display_name)
values (:'board', '00000000-0000-0000-0000-00000000000e', 'editor', 'Editor')
on conflict (board_id, user_id) do nothing;

-- ------------------------------------------------------------ board version
select public.test_assert(
  (select version from public.boards where id = :'board') = 1,
  'a new board starts at version 1');

update public.boards set title = 'Concurrency v2' where id = :'board';
select public.test_assert(
  (select version from public.boards where id = :'board') = 2,
  'a title change bumps the board version');

update public.boards set title = 'Concurrency v2' where id = :'board';
select public.test_assert(
  (select version from public.boards where id = :'board') = 2,
  'a no-op update does not bump the board version');

update public.boards set settings = jsonb_build_object('view', 'classic') where id = :'board';
select public.test_assert(
  (select version from public.boards where id = :'board') = 3,
  'a settings change bumps the board version');

update public.boards set updated_at = now() - interval '1 hour' where id = :'board';
select public.test_assert(
  (select version from public.boards where id = :'board') = 3,
  'an updated_at-only update does not bump the board version');
select public.test_assert(
  (select updated_at > now() - interval '5 minutes' from public.boards where id = :'board'),
  'the guard keeps updated_at meaningful');

-- Two editors that both read version 3: the first commits, the second is stale.
select version as board_v from public.boards where id = :'board' \gset

with first_edit as (
  update public.boards set title = 'Client A title'
   where id = :'board' and version = :'board_v'
  returning version
)
select version as after_a from first_edit \gset
select public.test_assert(
  :'after_a'::int = :'board_v'::int + 1,
  'the first editor writes and bumps the version');

with second_edit as (
  update public.boards set name = 'Client B name'
   where id = :'board' and version = :'board_v'
  returning 1
)
select count(*) as stale_rows from second_edit \gset
select public.test_assert(:'stale_rows' = '0', 'a stale board edit affects no rows');
select public.test_assert(
  (select name from public.boards where id = :'board') <> 'Client B name',
  'a stale board edit cannot overwrite the first editor');
select public.test_assert(
  (select title from public.boards where id = :'board') = 'Client A title',
  'the first editor title survives the stale edit');

-- ----------------------------------------------------------- tier reordering
select array_agg(id order by position) as current_order
  from public.tiers where board_id = :'board' \gset
select array_agg(id order by position desc) as reversed_order
  from public.tiers where board_id = :'board' \gset

select public.reorder_tiers(:'board', :'reversed_order', :'current_order', null);
select public.test_assert(
  (select array_agg(id order by position) from public.tiers where board_id = :'board')
    = :'reversed_order'::uuid[],
  'a reorder with the expected order applies');

select public.test_raises_like(
  format($sql$select public.reorder_tiers(%L, %L, %L, null)$sql$,
         :'board', :'current_order', :'current_order'),
  '%tier_order_conflict%',
  'a reorder based on a stale order is rejected');
select public.test_assert(
  (select array_agg(id order by position) from public.tiers where board_id = :'board')
    = :'reversed_order'::uuid[],
  'the rejected reorder did not change positions');

select (:'reversed_order'::uuid[])[1:2] as partial_order \gset
select public.test_raises_like(
  format($sql$select public.reorder_tiers(%L, %L::uuid[], null, null)$sql$,
         :'board', :'partial_order'),
  '%invalid_payload%',
  'a reorder that does not list every tier is rejected');

-- The three-argument compatibility entry point still works.
select public.reorder_tiers(:'board', :'current_order', null);
select public.test_assert(
  (select array_agg(id order by position) from public.tiers where board_id = :'board')
    = :'current_order'::uuid[],
  'the legacy reorder signature still applies an order');

-- ---------------------------------------------------------------- respacing
select id as t1 from public.tiers where board_id = :'board' order by position limit 1 \gset

insert into public.friends (id, board_id, name, tier_id, position) values
  ('dddddddd-dddd-4ddd-8ddd-dddddddddd01', :'board', 'Respace One', :'t1', 1),
  ('dddddddd-dddd-4ddd-8ddd-dddddddddd02', :'board', 'Respace Two', :'t1', 1.0001),
  ('dddddddd-dddd-4ddd-8ddd-dddddddddd03', :'board', 'Respace Three', :'t1', 1.0002);

select count(*) as activity_before from public.board_activity where board_id = :'board' \gset

select public.respace_tier(:'board', :'t1', 'dddddddd-0000-4000-8000-000000000100');
select public.test_assert(
  (select array_agg(position order by position)
     from public.friends where board_id = :'board' and tier_id = :'t1')
    = array[1024.0, 2048.0, 3072.0]::double precision[],
  'respace gives a tightly packed tier even spacing');
select public.test_assert(
  (select array_agg(name order by position)
     from public.friends where board_id = :'board' and tier_id = :'t1')
    = array['Respace One', 'Respace Two', 'Respace Three'],
  'respace preserves the current order');

-- A replay of the same request id must not rewrite or reorder anything.
update public.friends set position = position + 1 where board_id = :'board' and tier_id = :'t1';
select public.respace_tier(:'board', :'t1', 'dddddddd-0000-4000-8000-000000000100');
select public.test_assert(
  (select array_agg(position order by position)
     from public.friends where board_id = :'board' and tier_id = :'t1')
    = array[1025.0, 2049.0, 3073.0]::double precision[],
  'a respace replay returns the stored result without rewriting rows');

select count(*) as activity_after from public.board_activity where board_id = :'board' \gset
select public.test_assert(
  :'activity_after' = :'activity_before',
  'respacing does not log activity');

-- Unranked (p_tier null) is respaced by the same RPC.
insert into public.friends (id, board_id, name, tier_id, position) values
  ('dddddddd-dddd-4ddd-8ddd-dddddddddd04', :'board', 'Loose One', null, 10),
  ('dddddddd-dddd-4ddd-8ddd-dddddddddd05', :'board', 'Loose Two', null, 10.0001);
select public.respace_tier(:'board', null, 'dddddddd-0000-4000-8000-000000000101');
select public.test_assert(
  (select array_agg(position order by position)
     from public.friends where board_id = :'board' and tier_id is null)
    = array[1024.0, 2048.0]::double precision[],
  'respace also handles the unranked container');

select public.test_raises_like(
  format($sql$select public.respace_tier(%L, %L, null)$sql$, :'board', gen_random_uuid()),
  '%tier_not_in_board%',
  'respace rejects a tier from another board');

-- ------------------------------------------------- undo vs a newer tier edit
select version as tier_v from public.tiers where id = :'t1' \gset

-- Another editor renames the tier first.
update public.tiers set name = 'Z' where id = :'t1';
select public.test_assert(
  (select version from public.tiers where id = :'t1') = :'tier_v'::int + 1,
  'an edit bumps the tier version');

-- The undo path sends the version it started from; it must not win now.
with stale_undo as (
  update public.tiers set name = 'One'
   where id = :'t1' and version = :'tier_v'
  returning 1
)
select count(*) as undo_rows from stale_undo \gset
select public.test_assert(:'undo_rows' = '0', 'a stale tier undo affects no rows');
select public.test_assert(
  (select name from public.tiers where id = :'t1') = 'Z',
  'a stale tier undo cannot overwrite the newer edit');

-- ------------------------------------------------------------- privileges
select public.test_assert(
  has_function_privilege('authenticated', 'public.respace_tier(uuid,uuid,uuid)', 'execute'),
  'authenticated can respace a tier');
select public.test_assert(
  not has_function_privilege('anon', 'public.respace_tier(uuid,uuid,uuid)', 'execute'),
  'anon cannot respace a tier');
select public.test_assert(
  has_function_privilege('authenticated', 'public.reorder_tiers(uuid,uuid[],uuid[],uuid)', 'execute'),
  'authenticated can use the guarded reorder');
