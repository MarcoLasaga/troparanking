-- RANKED :: invitation locking (A5)
-- A redeem must not join a board after a concurrent revoke commits, and must
-- not join after expiry. Both paths lock the invitation row and re-check state
-- after the lock, so the outcome is one of the two valid serial orders.
--
-- Lock order is always: board_invitations row first, then board_members rows.
-- Keep it that way to avoid deadlocks between redeem and revoke.

create or replace function public.redeem_invitation(p_token text, p_display_name text)
returns uuid language plpgsql security definer set search_path = public, extensions as $$
declare
  v_inv public.board_invitations;
  v_name text;
  v_uid uuid := auth.uid();
  v_existing public.board_role;
begin
  if v_uid is null then raise exception 'not_authenticated' using errcode = 'P0001'; end if;
  if p_token is null or char_length(p_token) < 20 or char_length(p_token) > 128 then
    raise exception 'invitation_invalid' using errcode = 'P0001';
  end if;

  -- Take the row lock before checking revocation/expiry. revoke_invitation
  -- takes the same lock, so a redeem either commits before the revoke or sees
  -- the committed revoked_at and fails.
  select * into v_inv from public.board_invitations
   where token_hash = encode(extensions.digest(p_token, 'sha256'), 'hex')
   for update;
  if not found then raise exception 'invitation_invalid' using errcode = 'P0001'; end if;
  if v_inv.revoked_at is not null then raise exception 'invitation_revoked' using errcode = 'P0001'; end if;
  if v_inv.expires_at <= now() then raise exception 'invitation_expired' using errcode = 'P0001'; end if;

  v_name := coalesce(nullif(btrim(p_display_name), ''), 'Guest');
  select role into v_existing from public.board_members where board_id = v_inv.board_id and user_id = v_uid;

  if v_existing is null then
    insert into public.board_members (board_id, user_id, role, display_name, invitation_id)
    values (v_inv.board_id, v_uid, v_inv.role, v_name, v_inv.id);
    update public.board_invitations set use_count = use_count + 1 where id = v_inv.id;
    perform public.log_activity(v_inv.board_id, 'member_joined', jsonb_build_object('name', v_name, 'role', v_inv.role));
  else
    update public.board_members set display_name = v_name where board_id = v_inv.board_id and user_id = v_uid;
  end if;
  return v_inv.board_id;
end $$;

create or replace function public.revoke_invitation(p_invitation uuid, p_remove_members boolean default false)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_board uuid;
  v_changed boolean;
begin
  -- Lock the invitation first, exactly like redeem_invitation. A redeem that is
  -- already in flight commits first; a later redeem sees this revoke.
  select board_id into v_board from public.board_invitations
   where id = p_invitation
   for update;
  if v_board is null then raise exception 'not_found' using errcode = 'P0001'; end if;
  if not public.is_owner(v_board) then raise exception 'forbidden' using errcode = '42501'; end if;

  update public.board_invitations
     set revoked_at = now()
   where id = p_invitation and revoked_at is null;
  v_changed := found;

  if p_remove_members then
    delete from public.board_members where invitation_id = p_invitation and role <> 'owner';
  end if;
  if v_changed then
    perform public.log_activity(v_board, 'invitation_revoked', jsonb_build_object('removed_members', p_remove_members));
  end if;
end $$;

-- Signatures are unchanged, so the existing grants from the function-grants
-- migration still apply. Re-assert them defensively for fresh installs.
revoke all on function public.redeem_invitation(text, text) from public, anon;
revoke all on function public.revoke_invitation(uuid, boolean) from public, anon;
grant execute on function public.redeem_invitation(text, text) to authenticated;
grant execute on function public.revoke_invitation(uuid, boolean) to authenticated;
