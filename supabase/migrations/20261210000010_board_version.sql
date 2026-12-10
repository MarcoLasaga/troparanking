-- RANKED :: board concurrency (D7 option A)
-- Boards carry an optimistic-concurrency version that only moves when visible
-- board content changes. Bulk respacing runs on the server under row locks so
-- a concurrent move is never erased, and tier reordering takes an expected
-- order so two reorders cannot silently overwrite each other.

-- --------------------------------------------------------------- board version
alter table public.boards add column if not exists version integer not null default 1;

comment on column public.boards.version is
  'Optimistic-concurrency token. Bumped only when name, title, description or settings change; not on updated_at-only or no-op updates.';

-- Kept as a separate trigger (rather than extending trg_boards_guard) so the
-- ownership/updated_at guard stays untouched. Trigger order is alphabetical:
-- boards_guard runs first, then boards_version_guard. Both are BEFORE UPDATE.
create or replace function public.trg_boards_version() returns trigger
language plpgsql as $$
begin
  if (new.name, new.title, new.description, new.settings)
     is distinct from (old.name, old.title, old.description, old.settings) then
    new.version := old.version + 1;
  else
    new.version := old.version;
  end if;
  return new;
end $$;

drop trigger if exists boards_version_guard on public.boards;
create trigger boards_version_guard before update on public.boards
  for each row execute function public.trg_boards_version();

-- ------------------------------------------------------------------ respacing
-- Recomputes even positions for one container (a tier, or Unranked when
-- p_tier is null) from the data the server currently holds.
--
-- The loop locks exactly the rows it reads. A move that committed before this
-- call is included in the ordering; a move that arrives afterwards waits for
-- these locks, so this pass cannot erase it. The returned rows let the client
-- compute the next insertion position against the fresh spacing.
create or replace function public.respace_tier(
  p_board uuid,
  p_tier uuid,
  p_request_id uuid default null
) returns setof public.friends
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cached jsonb;
  v_ids uuid[] := '{}';
  v_id uuid;
  v_result jsonb;
begin
  v_cached := public.claim_mutation(p_request_id, 'respace_tier');
  if v_cached is not null then
    return query select * from jsonb_populate_recordset(null::public.friends, v_cached);
    return;
  end if;

  if not public.can_edit(p_board) then raise exception 'forbidden' using errcode = '42501'; end if;

  if p_tier is not null then
    perform 1 from public.tiers t where t.id = p_tier and t.board_id = p_board for update;
    if not found then raise exception 'tier_not_in_board' using errcode = 'P0001'; end if;
  end if;

  for v_id in
    select f.id
      from public.friends f
     where f.board_id = p_board and f.tier_id is not distinct from p_tier
     order by f."position", f.created_at, f.id
       for update
  loop
    v_ids := array_append(v_ids, v_id);
  end loop;

  if cardinality(v_ids) = 0 then
    perform public.finish_mutation(p_request_id, '[]'::jsonb);
    return;
  end if;

  perform set_config('ranked.bulk', 'on', true);
  update public.friends f
     set "position" = o.ord * 1024.0
    from unnest(v_ids) with ordinality as o (id, ord)
   where f.id = o.id;
  perform set_config('ranked.bulk', 'off', true);

  select coalesce(jsonb_agg(to_jsonb(f) order by f."position", f.created_at, f.id), '[]'::jsonb)
    into v_result
    from public.friends f
   where f.id = any (v_ids);

  perform public.finish_mutation(p_request_id, v_result);
  return query select * from jsonb_populate_recordset(null::public.friends, v_result);
end $$;

-- -------------------------------------------------------------- tier reorder
-- p_expected_order is the tier order the client read before the drag. When it
-- no longer matches the locked server order, the reorder is rejected instead
-- of silently overwriting a concurrent reorder. Passing NULL keeps the legacy
-- behaviour for old callers.
create or replace function public.reorder_tiers(
  p_board uuid,
  p_order uuid[],
  p_expected_order uuid[],
  p_request_id uuid
) returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cached jsonb;
  v_current uuid[];
  v_count integer;
begin
  v_cached := public.claim_mutation(p_request_id, 'reorder_tiers');
  if v_cached is not null then
    return;
  end if;

  if not public.can_edit(p_board) then raise exception 'forbidden' using errcode = '42501'; end if;

  -- Lock every tier of the board so the precondition check and the write see
  -- one state. Lock order is deterministic to avoid deadlocks between reorders.
  perform 1 from public.tiers t where t.board_id = p_board order by t.id for update;

  select count(*) into v_count from public.tiers where board_id = p_board;
  if coalesce(cardinality(p_order), 0) <> v_count
     or (select count(distinct x) from unnest(p_order) x) <> v_count
     or exists (
       select 1 from unnest(p_order) x
        where not exists (
          select 1 from public.tiers t where t.id = x and t.board_id = p_board
        )
     ) then
    raise exception 'invalid_payload' using errcode = 'P0001';
  end if;

  select array_agg(t.id order by t."position", t.id) into v_current
    from public.tiers t
   where t.board_id = p_board;

  if p_expected_order is not null and v_current is distinct from p_expected_order then
    raise exception 'tier_order_conflict' using errcode = 'P0001';
  end if;

  update public.tiers t set "position" = o.ord
    from unnest(p_order) with ordinality as o (id, ord)
   where t.id = o.id and t.board_id = p_board;

  perform public.log_activity(p_board, 'tiers_reordered', '{}'::jsonb);
  perform public.finish_mutation(p_request_id, '{}'::jsonb);
end $$;

-- Compatibility entry point for callers that do not send an expected order.
create or replace function public.reorder_tiers(
  p_board uuid,
  p_order uuid[],
  p_request_id uuid default null
) returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.reorder_tiers(p_board, p_order, null::uuid[], p_request_id);
end $$;

-- ---------------------------------------------------------------- privileges
revoke all on function public.respace_tier(uuid, uuid, uuid) from public, anon;
grant execute on function public.respace_tier(uuid, uuid, uuid) to authenticated;

revoke all on function public.reorder_tiers(uuid, uuid[], uuid[], uuid) from public, anon;
grant execute on function public.reorder_tiers(uuid, uuid[], uuid[], uuid) to authenticated;

revoke all on function public.reorder_tiers(uuid, uuid[], uuid) from public, anon;
grant execute on function public.reorder_tiers(uuid, uuid[], uuid) to authenticated;
