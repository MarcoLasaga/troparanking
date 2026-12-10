-- RANKED :: activity is cosmetic (D6 option B, WS7)
--
-- The button actions randomize / clear / restore used to pass a client-supplied
-- p_action and p_meta straight into board_activity, so an editor could make the
-- feed claim anything. We now treat every layout summary as one clearly
-- cosmetic action, `layout_applied`, and derive its metadata on the server.
-- Genuinely server-verified friend/tier/member events stay distinct.
--
-- board_activity.metadata is already bounded to an object <= 16 KiB by
-- board_activity_metadata_valid from Task 08 (20261210000007_hardening.sql).
-- This migration neither duplicates nor weakens that constraint.

-- Normalise rows written before the decision. The old labels were client
-- influenced, so they cannot be shown as specific actions any more.
update public.board_activity
   set action = 'layout_applied',
       metadata = jsonb_build_object(
         'scope', case when action = 'tiers_reordered' then 'tiers' else 'friends' end
       )
 where action in ('rankings_randomized', 'rankings_cleared', 'rankings_restored', 'tiers_reordered');

-- ------------------------------------------------------- friend layout summary
-- Signature and request-id behaviour are unchanged for wire compatibility, but
-- p_action and p_meta are no longer copied into the feed. A caller can still
-- request a layout summary; it always becomes `layout_applied`, with a count
-- derived from p_moves. p_meta is still validated so the Task 08 payload guard
-- remains in force, but its contents are ignored.
create or replace function public.apply_friend_layout(
  p_board uuid,
  p_moves jsonb,
  p_action text default null,
  p_meta jsonb default '{}'::jsonb,
  p_request_id uuid default null
) returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cached jsonb;
begin
  v_cached := public.claim_mutation(p_request_id, 'apply_friend_layout');
  if v_cached is not null then
    return;
  end if;

  if not public.can_edit(p_board) then raise exception 'forbidden' using errcode = '42501'; end if;
  if p_moves is null or jsonb_typeof(p_moves) <> 'array' or jsonb_array_length(p_moves) > 500 then
    raise exception 'invalid_payload' using errcode = 'P0001';
  end if;
  if p_meta is not null
     and (jsonb_typeof(p_meta) <> 'object' or pg_column_size(p_meta) > 16384) then
    raise exception 'invalid_payload' using errcode = 'P0001';
  end if;

  perform set_config('ranked.bulk', 'on', true);

  update public.friends f
     set tier_id = x.tier_id, "position" = x."position"
    from jsonb_to_recordset(p_moves) as x (id uuid, tier_id uuid, "position" double precision)
   where f.id = x.id and f.board_id = p_board;

  perform set_config('ranked.bulk', 'off', true);
  if p_action is not null then
    perform public.log_activity(p_board, 'layout_applied', jsonb_build_object(
      'scope', 'friends',
      'count', jsonb_array_length(p_moves)
    ));
  end if;

  perform public.finish_mutation(p_request_id, '{}'::jsonb);
end $$;

-- ------------------------------------------------------------ tier reorder
-- Reordering is still a server-side action, but it is a layout summary rather
-- than an audit-grade claim. Keep the locked/expected-order guard from Task 04
-- and log one cosmetic event for either layout RPC.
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

  perform public.log_activity(p_board, 'layout_applied', jsonb_build_object(
    'scope', 'tiers',
    'count', coalesce(array_length(p_order, 1), 0)
  ));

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

revoke all on function public.reorder_tiers(uuid, uuid[], uuid[], uuid) from public, anon;
grant execute on function public.reorder_tiers(uuid, uuid[], uuid[], uuid) to authenticated;
revoke all on function public.reorder_tiers(uuid, uuid[], uuid) from public, anon;
grant execute on function public.reorder_tiers(uuid, uuid[], uuid) to authenticated;

-- --------------------------------------------------------- activity retention
-- The feed is cosmetic, so it does not need to be kept forever. A service-role
-- job can delete rows older than the clamped window. The browser has no
-- execute grant. (See supabase/snippets/board-activity-retention.sql.example.)
create or replace function public.prune_board_activity(p_days integer default 365)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_days integer;
  v_deleted integer;
begin
  v_days := least(greatest(coalesce(p_days, 365), 7), 3650);
  delete from public.board_activity
   where created_at < now() - make_interval(days => v_days);
  get diagnostics v_deleted = row_count;
  return v_deleted;
end $$;

revoke all on function public.prune_board_activity(integer) from public, anon, authenticated;
grant execute on function public.prune_board_activity(integer) to service_role;
