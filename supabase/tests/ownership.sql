-- Ownership lifecycle checks (WS6, D5 A + RESTRICT).
-- Exactly one owner membership must match boards.owner_id; transfers are
-- owner-only and atomic; deleting an owner account is blocked until transfer.
-- Run after the other SQL test files.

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
    if v_msg like p_like then
      return;
    end if;
    raise exception 'ASSERT FAILED: % (got "%")', p_msg, v_msg;
  end;
  raise exception 'ASSERT FAILED (expected an error): %', p_msg;
end $$;

-- Deferred constraint triggers only fire at commit, so force them to fire at
-- statement end inside the error-catching function. Works for both the
-- invariant triggers and ordinary errors.
create or replace function public.test_deferred_violation(p_sql text, p_like text, p_msg text)
returns void
language plpgsql as $$
declare v_msg text;
begin
  set constraints all immediate;
  begin
    execute p_sql;
  exception when others then
    get stacked diagnostics v_msg = message_text;
    if v_msg like p_like then
      return;
    end if;
    raise exception 'ASSERT FAILED: % (got "%")', p_msg, v_msg;
  end;
  raise exception 'ASSERT FAILED (expected an error): %', p_msg;
end $$;

grant execute on function public.test_assert(boolean, text) to public;
grant execute on function public.test_raises(text, text) to public;
grant execute on function public.test_raises_like(text, text, text) to public;
grant execute on function public.test_deferred_violation(text, text, text) to public;

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-0000000000d1', 'ownership-owner@test.local'),
  ('00000000-0000-0000-0000-0000000000d2', 'ownership-target@test.local'),
  ('00000000-0000-0000-0000-0000000000d3', 'ownership-outsider@test.local')
on conflict (id) do nothing;

set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000d1';
select public.create_board('Ownership Board', 'Ownership', 'Original Owner') as board \gset

select public.test_assert(
  (select confdeltype from pg_constraint
    where conrelid = 'public.boards'::regclass
      and conname = 'boards_owner_id_fkey') = 'r',
  'the boards.owner_id foreign key is ON DELETE RESTRICT');

-- Every board created so far must already satisfy the invariant.
select public.test_assert(
  (select count(*) from public.boards b
    where (select count(*) from public.board_members m
            where m.board_id = b.id and m.role = 'owner') <> 1
       or b.owner_id is distinct from
          (select m.user_id from public.board_members m
            where m.board_id = b.id and m.role = 'owner' limit 1)) = 0,
  'every existing board has exactly one owner membership matching owner_id');

select public.test_assert(
  (select count(*) from public.board_members
    where board_id = :'board' and role = 'owner') = 1,
  'a new board starts with exactly one owner');
select public.test_assert(
  (select b.owner_id from public.boards b where b.id = :'board') =
  (select m.user_id from public.board_members m
    where m.board_id = :'board' and m.role = 'owner'),
  'a new board owner_id matches its owner membership');

-- Add a second member who can receive ownership later.
insert into public.board_members (board_id, user_id, role, display_name)
values (:'board', '00000000-0000-0000-0000-0000000000d2', 'editor', 'Target');

-- ------------------------------------------------- direct writes are rejected
select public.test_deferred_violation(
  format($sql$insert into public.board_members (board_id, user_id, role, display_name)
              values (%L, %L, 'owner', 'Second Owner')$sql$,
         :'board', '00000000-0000-0000-0000-0000000000d3'),
  '%board_owner_invariant%',
  'a direct insert cannot create a second owner');

select public.test_deferred_violation(
  format($sql$update public.board_members set role = 'owner'
               where board_id = %L and user_id = %L$sql$,
         :'board', '00000000-0000-0000-0000-0000000000d2'),
  '%board_owner_invariant%',
  'a direct role update cannot create a second owner');

select public.test_deferred_violation(
  format($sql$update public.board_members set role = 'editor'
               where board_id = %L and user_id = %L$sql$,
         :'board', '00000000-0000-0000-0000-0000000000d1'),
  '%board_owner_invariant%',
  'a direct demotion cannot leave a board without an owner');

select public.test_deferred_violation(
  format($sql$delete from public.board_members
               where board_id = %L and user_id = %L$sql$,
         :'board', '00000000-0000-0000-0000-0000000000d1'),
  '%board_owner_invariant%',
  'a direct delete cannot remove the owner membership');

-- A direct boards.owner_id change is blocked by the guard. Disable the guard
-- inside a rolled-back transaction to prove the deferred invariant also catches
-- a mismatch between owner_id and the single owner membership.
select public.test_raises_like(
  format($sql$update public.boards set owner_id = %L where id = %L$sql$,
         '00000000-0000-0000-0000-0000000000d2', :'board'),
  '%owner_immutable%',
  'the boards guard rejects a direct owner_id change');

begin;
alter table public.boards disable trigger boards_guard;
select public.test_deferred_violation(
  format($sql$update public.boards set owner_id = %L where id = %L$sql$,
         '00000000-0000-0000-0000-0000000000d2', :'board'),
  '%board_owner_invariant%',
  'the deferred invariant rejects an owner_id that does not match the owner membership');
rollback;

-- ------------------------------------------------------------ transfer rules
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000d2';
select public.test_raises_like(
  format($sql$select public.transfer_ownership(%L, %L)$sql$,
         :'board', '00000000-0000-0000-0000-0000000000d3'),
  '%forbidden%',
  'a non-owner cannot transfer ownership');

set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000d1';
select public.test_raises_like(
  format($sql$select public.transfer_ownership(%L, %L)$sql$,
         :'board', '00000000-0000-0000-0000-0000000000d3'),
  '%target_not_member%',
  'ownership can only be transferred to an existing member');
select public.test_raises_like(
  format($sql$select public.transfer_ownership(%L, %L)$sql$,
         :'board', '00000000-0000-0000-0000-0000000000d1'),
  '%invalid_target%',
  'ownership cannot be transferred to the current owner');
select public.test_assert(
  (select owner_id from public.boards where id = :'board') = '00000000-0000-0000-0000-0000000000d1',
  'a rejected transfer leaves owner_id unchanged');
select public.test_assert(
  (select count(*) from public.board_members
    where board_id = :'board' and role = 'owner') = 1,
  'a rejected transfer leaves exactly one owner');

-- ---------------------------------------------------------- transfer succeeds
select public.transfer_ownership(:'board', '00000000-0000-0000-0000-0000000000d2');

select public.test_assert(
  (select owner_id from public.boards where id = :'board') = '00000000-0000-0000-0000-0000000000d2',
  'transfer updates boards.owner_id');
select public.test_assert(
  (select count(*) from public.board_members
    where board_id = :'board' and role = 'owner') = 1,
  'transfer leaves exactly one owner membership');
select public.test_assert(
  (select user_id from public.board_members
    where board_id = :'board' and role = 'owner') = '00000000-0000-0000-0000-0000000000d2',
  'transfer makes the target the owner membership');
select public.test_assert(
  (select role from public.board_members
    where board_id = :'board' and user_id = '00000000-0000-0000-0000-0000000000d1') = 'editor',
  'transfer demotes the previous owner to editor');
select public.test_assert(
  (select count(*) from public.board_activity
    where board_id = :'board' and action = 'ownership_transferred'
      and metadata->>'to' = 'Target') = 1,
  'transfer logs one clear activity event');

select public.test_assert(
  has_function_privilege('authenticated', 'public.transfer_ownership(uuid,uuid)', 'execute'),
  'authenticated can call transfer_ownership');
select public.test_assert(
  not has_function_privilege('anon', 'public.transfer_ownership(uuid,uuid)', 'execute'),
  'anon cannot call transfer_ownership');
select public.test_assert(
  not has_function_privilege('authenticated', 'public.assert_board_ownership(uuid)', 'execute'),
  'the invariant helper is not callable by the client');

-- --------------------------------------------------- owner deletion is blocked
select public.test_raises_like(
  format('delete from auth.users where id = %L', '00000000-0000-0000-0000-0000000000d2'),
  '%boards_owner_id_fkey%',
  'an owner account cannot be deleted while it owns a board');
select public.test_assert(
  (select count(*) from public.boards where id = :'board') = 1,
  'the blocked owner deletion leaves the board in place');

-- The previous owner is now an editor, so that account can be deleted.
delete from auth.users where id = '00000000-0000-0000-0000-0000000000d1';
select public.test_assert(
  (select count(*) from public.boards where id = :'board') = 1,
  'deleting a former owner does not delete the transferred board');
select public.test_assert(
  (select count(*) from public.board_members
    where board_id = :'board' and user_id = '00000000-0000-0000-0000-0000000000d1') = 0,
  'deleting a former owner removes their membership');
select public.test_assert(
  (select count(*) from public.board_members
    where board_id = :'board' and role = 'owner') = 1,
  'the board still has exactly one owner after account deletion');

-- Board deletion still works under RESTRICT, including its owner.
set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000d2';
delete from public.boards where id = :'board';
reset role;

select public.test_assert(
  (select count(*) from public.boards where id = :'board') = 0,
  'the owner can still delete the board');
select public.test_assert(
  (select count(*) from public.board_members where board_id = :'board') = 0,
  'board deletion still cascades memberships');
delete from auth.users where id = '00000000-0000-0000-0000-0000000000d2';
select public.test_assert(
  (select count(*) from auth.users where id = '00000000-0000-0000-0000-0000000000d2') = 0,
  'an account can be deleted after its boards are gone');
