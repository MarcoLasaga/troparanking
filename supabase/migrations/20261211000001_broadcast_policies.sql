-- RANKED :: 016 broadcast authorization
-- Cursors and remote drag previews travel over the board's private Realtime
-- channel as broadcast events. With private: true, Realtime Authorization
-- evaluates RLS on realtime.messages, so broadcast read (select) and publish
-- (insert) must be limited to members of the board encoded in the topic.
-- RLS cannot distinguish cursor from drag (or any other event): any board
-- member may publish any broadcast event. Payloads are cosmetic and untrusted,
-- so never use them for authorization.

-- Hosted projects expose realtime.messages and realtime.topic(); the local SQL
-- harness provides minimal stubs. Skip cleanly when neither is available so
-- plain PostgreSQL 16/17 setup still works. The drop-before-create keeps this
-- migration re-runnable like the presence one.
do $$
begin
  if to_regclass('realtime.messages') is null or to_regprocedure('realtime.topic()') is null then
    raise notice 'Realtime Authorization surface not found; broadcast policies skipped';
    return;
  end if;

  execute 'drop policy if exists "ranked_broadcast_read" on realtime.messages';
  execute $policy$
    create policy "ranked_broadcast_read"
    on realtime.messages for select to authenticated
    using (
      realtime.messages.extension = 'broadcast'
      and public.can_view(public.board_topic_id(realtime.topic()))
    )
  $policy$;

  execute 'drop policy if exists "ranked_broadcast_write" on realtime.messages';
  execute $policy$
    create policy "ranked_broadcast_write"
    on realtime.messages for insert to authenticated
    with check (
      realtime.messages.extension = 'broadcast'
      and public.can_view(public.board_topic_id(realtime.topic()))
    )
  $policy$;
end $$;
