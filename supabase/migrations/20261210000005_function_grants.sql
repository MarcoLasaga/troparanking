-- RANKED :: explicit function grants
-- PUBLIC has EXECUTE on every function by default. Revoke that and re-grant
-- only the helpers/RPCs the client and worker actually call. Trigger and
-- security-definer helpers keep no client grant.
--
-- Also change the default for future functions created by the migration role,
-- so a new helper does not silently become callable by anon/authenticated.

do $$
declare fn regprocedure;
begin
  for fn in
    select p.oid::regprocedure
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
  loop
    execute format('revoke all on function %s from public, anon, authenticated', fn);
  end loop;
end $$;

alter default privileges in schema public
  revoke execute on functions from public, anon;

grant execute on function
  public.board_role_of(uuid),
  public.can_view(uuid),
  public.can_edit(uuid),
  public.is_owner(uuid),
  public.storage_board_id(text),
  public.create_board(text, text, text, uuid),
  public.create_invitation(uuid, public.board_role, integer, text, uuid),
  public.redeem_invitation(text, text),
  public.revoke_invitation(uuid, boolean),
  public.set_member_role(uuid, uuid, public.board_role),
  public.remove_member(uuid, uuid),
  public.set_my_display_name(uuid, text),
  public.apply_friend_layout(uuid, jsonb, text, jsonb, uuid),
  public.reorder_tiers(uuid, uuid[], uuid),
  public.duplicate_board(uuid, text, uuid),
  public.add_friends(uuid, jsonb, uuid),
  public.add_tier(uuid, text, text, text, double precision, uuid),
  public.request_storage_cleanup(uuid, text[])
to authenticated;

grant execute on function
  public.claim_storage_cleanup(integer),
  public.complete_storage_cleanup(bigint, text),
  public.enqueue_orphaned_storage_objects(integer)
to service_role;
