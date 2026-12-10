-- RANKED :: 009 presence privacy (D3 A)
-- Realtime Presence moves to a private channel per board. Realtime Authorization
-- evaluates RLS on realtime.messages when a client joins a private channel, so
-- presence read (select) and track (insert) are limited to members of the board
-- encoded in the topic. Postgres Changes keeps its own table RLS.

-- Safe topic parser: only "board:<uuid>" is accepted. Anything else returns
-- NULL instead of being cast to uuid, so a malformed or hostile topic can never
-- raise inside a policy (a raise would reject/leak more than a plain deny).
create or replace function public.board_topic_id(p_topic text) returns uuid
language plpgsql immutable
set search_path = public
as $$
begin
  if p_topic is null
     or p_topic !~* '^board:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return null;
  end if;
  begin
    return substr(p_topic, 7)::uuid;
  exception when others then
    return null;
  end;
end $$;

-- The function is called by Realtime's policy check as the authenticated role.
grant execute on function public.board_topic_id(text) to authenticated;

-- Realtime Authorization policies. Hosted projects expose realtime.messages and
-- realtime.topic(); the local SQL harness provides minimal stubs. Skip cleanly
-- when neither is available so plain PostgreSQL 16/17 setup still works.
do $$
begin
  if to_regclass('realtime.messages') is null or to_regprocedure('realtime.topic()') is null then
    raise notice 'Realtime Authorization surface not found; presence policies skipped';
    return;
  end if;

  execute 'drop policy if exists "ranked_presence_read" on realtime.messages';
  execute $policy$
    create policy "ranked_presence_read"
    on realtime.messages for select to authenticated
    using (
      realtime.messages.extension = 'presence'
      and public.can_view(public.board_topic_id(realtime.topic()))
    )
  $policy$;

  execute 'drop policy if exists "ranked_presence_track" on realtime.messages';
  execute $policy$
    create policy "ranked_presence_track"
    on realtime.messages for insert to authenticated
    with check (
      realtime.messages.extension = 'presence'
      and public.can_view(public.board_topic_id(realtime.topic()))
    )
  $policy$;
end $$;
