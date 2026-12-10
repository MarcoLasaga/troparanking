-- RANKED :: a no-op tier reorder must not write a layout summary
--
-- reorder_tiers is called on drop/undo and again on reconnect. When the
-- resulting order already matches the board, rewriting every position and
-- emitting a cosmetic `layout_applied` row is noise. Keep the mutation-log
-- completion so a retry of the same request id replays a completed no-op
-- instead of failing with `mutation_incomplete`.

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

  perform public.enforce_write_rate_limit();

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

  -- Nothing moved: skip the UPDATE and the cosmetic summary. Complete the
  -- mutation record so a retry is a successful replay, not an incomplete one.
  if coalesce(v_current, '{}'::uuid[]) is not distinct from coalesce(p_order, '{}'::uuid[]) then
    perform public.finish_mutation(p_request_id, '{}'::jsonb);
    return;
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
