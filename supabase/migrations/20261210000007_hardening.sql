-- RANKED :: low-risk hardening (WS9)
-- Indexes for foreign-key lookups/read paths, payload validation on the
-- client-facing RPCs and tables, and retention for mutation_log.
--
-- Deliberately out of scope: D3-D8 decisions, viewer duplication, cap races,
-- storage worker/queue changes, and cron schedules.

-- ----------------------------------------------------------------- indexes
create index if not exists idx_boards_owner           on public.boards (owner_id);
create index if not exists idx_activity_actor         on public.board_activity (actor_id);
create index if not exists idx_friends_created_by     on public.friends (created_by);
create index if not exists idx_invitations_created_by on public.board_invitations (created_by);
create index if not exists idx_members_invitation     on public.board_members (invitation_id);
create index if not exists idx_friends_board_position on public.friends (board_id, position);

-- -------------------------------------------------------------- validation
-- A board's settings are a small JSON object. Existing rows are checked by
-- VALIDATE, which fails loudly if a legacy row does not match.
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.boards'::regclass
       and conname = 'boards_settings_valid'
  ) then
    alter table public.boards add constraint boards_settings_valid
      check (jsonb_typeof(settings) = 'object' and pg_column_size(settings) <= 16384)
      not valid;
  end if;
end $$;
alter table public.boards validate constraint boards_settings_valid;

-- Activity metadata is also a bounded JSON object. Trigger/function metadata is
-- tiny; the bound stops a client-supplied summary from bloating the feed.
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.board_activity'::regclass
       and conname = 'board_activity_metadata_valid'
  ) then
    alter table public.board_activity add constraint board_activity_metadata_valid
      check (jsonb_typeof(metadata) = 'object' and pg_column_size(metadata) <= 16384)
      not valid;
  end if;
end $$;
alter table public.board_activity validate constraint board_activity_metadata_valid;

-- ------------------------------------------------------ RPC payload guards
-- Replace the current versions. Signatures and request-id behaviour are
-- unchanged; this only rejects null/non-array/oversized payloads that used to
-- slip through because `NULL <> 'array'` is unknown.
create or replace function public.add_friends(
  p_board uuid,
  p_items jsonb,
  p_request_id uuid default null
) returns setof public.friends
language plpgsql
security definer
set search_path = public
as $$
declare
  v_n integer;
  v_cached jsonb;
  v_result jsonb;
begin
  v_cached := public.claim_mutation(p_request_id, 'add_friends');
  if v_cached is not null then
    return query select * from jsonb_populate_recordset(null::public.friends, v_cached);
    return;
  end if;

  if not public.can_edit(p_board) then raise exception 'forbidden' using errcode = '42501'; end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' then
    raise exception 'invalid_payload' using errcode = 'P0001';
  end if;
  v_n := jsonb_array_length(p_items);
  if v_n < 1 or v_n > 100 then raise exception 'invalid_payload' using errcode = 'P0001'; end if;
  if v_n > 1 then perform set_config('ranked.bulk', 'on', true); end if;

  with ins as (
    insert into public.friends (board_id, name, image_path, tier_id, position, created_by)
    select p_board, left(btrim(x.name), 60), x.image_path, null, x."position", auth.uid()
      from jsonb_to_recordset(p_items) as x (name text, image_path text, "position" double precision)
    returning *
  )
  select coalesce(jsonb_agg(to_jsonb(ins)), '[]'::jsonb) into v_result
    from ins;

  if v_n > 1 then
    perform set_config('ranked.bulk', 'off', true);
    perform public.log_activity(p_board, 'friends_added', jsonb_build_object(
      'count', v_n,
      'names', (select coalesce(jsonb_agg(y.name), '[]'::jsonb)
                  from (select name from jsonb_to_recordset(p_items) as z (name text) limit 3) y)));
  end if;

  perform public.finish_mutation(p_request_id, v_result);
  return query select * from jsonb_populate_recordset(null::public.friends, v_result);
end $$;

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
  if p_action in ('rankings_randomized', 'rankings_cleared', 'rankings_restored') then
    perform public.log_activity(p_board, p_action, coalesce(p_meta, '{}'::jsonb));
  end if;

  perform public.finish_mutation(p_request_id, '{}'::jsonb);
end $$;

-- `ranked.bulk` is set with is_local = true. That makes it transaction-scoped:
-- it disappears on COMMIT and is restored on ROLLBACK, so a PostgREST request
-- (one transaction per RPC) cannot leak suppression into the next request.
-- Tests in supabase/tests/hardening.sql assert this for commit and rollback.

-- ---------------------------------------------------- mutation-log retention
-- mutation_log stores short-lived invitation tokens in replay results. Prune
-- old rows daily from a service-role job; never grant this to the browser.
create or replace function public.prune_mutation_log(p_days integer default 7)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_days integer;
  v_deleted integer;
begin
  v_days := least(greatest(coalesce(p_days, 7), 1), 365);
  delete from public.mutation_log
   where created_at < now() - make_interval(days => v_days);
  get diagnostics v_deleted = row_count;
  return v_deleted;
end $$;

revoke all on function public.add_friends(uuid, jsonb, uuid) from public, anon;
revoke all on function public.apply_friend_layout(uuid, jsonb, text, jsonb, uuid) from public, anon;
revoke all on function public.prune_mutation_log(integer) from public, anon, authenticated;
grant execute on function public.add_friends(uuid, jsonb, uuid) to authenticated;
grant execute on function public.apply_friend_layout(uuid, jsonb, text, jsonb, uuid) to authenticated;
grant execute on function public.prune_mutation_log(integer) to service_role;
