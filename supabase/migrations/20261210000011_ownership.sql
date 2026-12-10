-- RANKED :: ownership lifecycle (WS6, D5 = A + RESTRICT)
--
-- Ownership stays on `boards.owner_id`, but it is no longer an unchecked
-- duplicate of the owner membership. At transaction end every board must have
-- exactly one `board_members.role = 'owner'` row and its user must equal
-- `boards.owner_id`. A deferred constraint trigger enforces both directions.
--
-- `transfer_ownership` is the only write path that changes `owner_id`. The
-- existing boards guard still rejects direct owner changes; it now also checks
-- that the owner memberships were swapped first, which clients cannot do
-- because `board_members` is read-only for authenticated users.
--
-- Owner account deletion changes from CASCADE to RESTRICT: an auth user who
-- still owns a board cannot be deleted until ownership is transferred (or the
-- board is deleted). Board deletion itself is unchanged.

-- ------------------------------------------------------------- backfill
-- Normalise legacy rows before the strict invariant is enabled. We never
-- delete a member: a missing owner membership is inserted, and any extra owner
-- rows are demoted to editor. Every change is reported as a WARNING with the
-- board/user ids so it is visible in the migration output.
do $$
declare
  r record;
  v_missing integer := 0;
  v_demoted integer := 0;
  v_ids text := '';
begin
  for r in
    select b.id,
           b.owner_id,
           coalesce(
             (select m.display_name from public.board_members m
               where m.board_id = b.id and m.user_id = b.owner_id),
             (select m.display_name from public.board_members m
               where m.board_id = b.id
               order by (m.role = 'owner') desc, m.joined_at
               limit 1),
             'Guest') as display_name
      from public.boards b
     where not exists (
       select 1 from public.board_members m
        where m.board_id = b.id
          and m.user_id = b.owner_id
          and m.role = 'owner')
  loop
    insert into public.board_members (board_id, user_id, role, display_name)
    values (r.id, r.owner_id, 'owner',
            left(coalesce(nullif(btrim(r.display_name), ''), 'Guest'), 40))
    on conflict (board_id, user_id) do update set role = 'owner';
    v_missing := v_missing + 1;
    v_ids := v_ids || format(' board=%s owner=%s;', r.id, r.owner_id);
  end loop;

  if v_missing > 0 then
    raise warning 'ownership backfill: inserted/promoted % owner membership(s):%', v_missing, v_ids;
  end if;

  for r in
    select m.board_id, m.user_id
      from public.board_members m
      join public.boards b on b.id = m.board_id
     where m.role = 'owner' and m.user_id <> b.owner_id
  loop
    update public.board_members
       set role = 'editor'
     where board_id = r.board_id and user_id = r.user_id;
    v_demoted := v_demoted + 1;
    raise warning 'ownership backfill: board=% had extra owner=%; demoted to editor',
      r.board_id, r.user_id;
  end loop;

  if v_demoted > 0 then
    raise warning 'ownership backfill: demoted % extra owner membership(s); boards.owner_id remains the single owner',
      v_demoted;
  end if;
end $$;

-- Fail loudly instead of enabling the invariant on a board that could not be
-- normalised. After the block above this should always be empty.
do $$
declare
  r record;
  v_bad text := '';
begin
  for r in
    select b.id,
           b.owner_id,
           (select count(*) from public.board_members m
             where m.board_id = b.id and m.role = 'owner') as owner_count,
           (select m.user_id from public.board_members m
             where m.board_id = b.id and m.role = 'owner'
             order by m.joined_at limit 1) as owner_user
      from public.boards b
  loop
    if r.owner_count <> 1 or r.owner_user is distinct from r.owner_id then
      v_bad := v_bad || format(
        ' board=%s owner_id=%s owner_count=%s owner_user=%s;',
        r.id, r.owner_id, r.owner_count, r.owner_user);
    end if;
  end loop;
  if v_bad <> '' then
    raise exception 'ownership backfill could not normalise:%', v_bad using errcode = 'P0001';
  end if;
end $$;

-- -------------------------------------------------- owner deletion policy
-- Keep the default constraint name so existing installs can be upgraded in
-- place. Dropping first also makes the generated setup.sql safe to re-run.
alter table public.boards drop constraint if exists boards_owner_id_fkey;
alter table public.boards add constraint boards_owner_id_fkey
  foreign key (owner_id) references auth.users (id) on delete restrict;

-- ------------------------------------------------------- invariant helper
-- Runs at transaction end from the constraint triggers below. A board that is
-- already gone (a board delete cascading its memberships) is ignored.
create or replace function public.assert_board_ownership(p_board uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_owner_id uuid;
  v_owner_count integer;
  v_owner_user uuid;
  v_owners text;
begin
  select owner_id into v_owner_id from public.boards where id = p_board;
  if not found then
    return;
  end if;

  select count(*),
         (array_agg(user_id order by joined_at))[1],
         string_agg(user_id::text, ', ' order by joined_at)
    into v_owner_count, v_owner_user, v_owners
    from public.board_members
   where board_id = p_board and role = 'owner';

  if v_owner_count <> 1 then
    raise exception 'board_owner_invariant' using
      errcode = 'P0001',
      detail = format(
        'board %s has %s owner membership(s), expected exactly one: %s; boards.owner_id is %s',
        p_board, v_owner_count, coalesce(v_owners, 'none'), v_owner_id);
  end if;

  if v_owner_user is distinct from v_owner_id then
    raise exception 'board_owner_invariant' using
      errcode = 'P0001',
      detail = format(
        'board %s owner membership is %s but boards.owner_id is %s',
        p_board, v_owner_user, v_owner_id);
  end if;
end $$;

create or replace function public.trg_board_ownership_check()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_table_name = 'boards' then
    if tg_op = 'DELETE' then
      return null;
    end if;
    perform public.assert_board_ownership(new.id);
    if tg_op = 'UPDATE' and old.id is distinct from new.id then
      perform public.assert_board_ownership(old.id);
    end if;
  else
    if tg_op = 'DELETE' then
      perform public.assert_board_ownership(old.board_id);
    else
      perform public.assert_board_ownership(new.board_id);
      if tg_op = 'UPDATE' and old.board_id is distinct from new.board_id then
        perform public.assert_board_ownership(old.board_id);
      end if;
    end if;
  end if;
  return null;
end $$;

drop trigger if exists boards_owner_invariant on public.boards;
create constraint trigger boards_owner_invariant
  after insert or update or delete on public.boards
  deferrable initially deferred
  for each row execute function public.trg_board_ownership_check();

drop trigger if exists members_owner_invariant on public.board_members;
create constraint trigger members_owner_invariant
  after insert or update or delete on public.board_members
  deferrable initially deferred
  for each row execute function public.trg_board_ownership_check();

-- ------------------------------------------------------- immutable guard
-- Owner changes stay private to transfer_ownership(). The function swaps both
-- membership roles before updating boards.owner_id, so this check passes there.
-- A direct client update cannot reproduce that state: `board_members` writes
-- are revoked from authenticated, and the membership checks are evaluated in
-- the same transaction as the boards update.
create or replace function public.trg_boards_guard() returns trigger
language plpgsql as $$
begin
  if new.owner_id is distinct from old.owner_id then
    if not exists (
      select 1 from public.board_members m
       where m.board_id = old.id
         and m.user_id = new.owner_id
         and m.role = 'owner'
    ) or exists (
      select 1 from public.board_members m
       where m.board_id = old.id
         and m.user_id = old.owner_id
         and m.role = 'owner'
    ) then
      raise exception 'owner_immutable' using errcode = 'P0001';
    end if;
  end if;
  new.updated_at := now();
  return new;
end $$;

-- ---------------------------------------------------------- transfer RPC
-- Owner-only. The target must already be a member. The old owner becomes an
-- editor; ownership is never left empty, so the last owner cannot be demoted.
create or replace function public.transfer_ownership(p_board uuid, p_new_owner uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_owner_id uuid;
  v_old_name text;
  v_new_name text;
begin
  if auth.uid() is null then
    raise exception 'not_authenticated' using errcode = 'P0001';
  end if;

  -- Serialise transfers for this board. Locking the board first also gives the
  -- guard a stable owner_id/old row to compare against.
  select owner_id into v_owner_id
    from public.boards
   where id = p_board
   for update;
  if not found then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if v_owner_id is distinct from auth.uid() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if p_new_owner is null or p_new_owner = v_owner_id then
    raise exception 'invalid_target' using errcode = 'P0001';
  end if;

  -- The target must already be on the board; transferring never adds people.
  select display_name into v_new_name
    from public.board_members
   where board_id = p_board and user_id = p_new_owner
   for update;
  if not found then
    raise exception 'target_not_member' using errcode = 'P0001';
  end if;

  select display_name into v_old_name
    from public.board_members
   where board_id = p_board and user_id = v_owner_id
   for update;
  if not found then
    raise exception 'owner_membership_missing' using errcode = 'P0001';
  end if;

  -- Swap both roles first. The deferred constraint trigger allows this
  -- transient zero-owner state inside the transaction.
  update public.board_members
     set role = 'editor'
   where board_id = p_board and user_id = v_owner_id;
  update public.board_members
     set role = 'owner'
   where board_id = p_board and user_id = p_new_owner;
  update public.boards
     set owner_id = p_new_owner
   where id = p_board;

  perform public.log_activity(p_board, 'ownership_transferred', jsonb_build_object(
    'from', v_old_name, 'to', v_new_name));
end $$;

-- -------------------------------------------------------------- privileges
revoke all on function public.assert_board_ownership(uuid) from public, anon, authenticated;
revoke all on function public.trg_board_ownership_check() from public, anon, authenticated;
revoke all on function public.transfer_ownership(uuid, uuid) from public, anon;
grant execute on function public.transfer_ownership(uuid, uuid) to authenticated;
