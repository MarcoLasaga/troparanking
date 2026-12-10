-- RANKED :: invitation policy (D4 B, A5/A12/A14)
-- 72-hour default TTL with a per-link override; optional max_uses (1-100)
-- enforced atomically under the invitation row lock; viewers upgrade to editor
-- but an invitation can never demote an editor or the owner.
--
-- Token policy: the plaintext token stays in the URL path (/join/:token) and the
-- app sends `Referrer-Policy: no-referrer` (index.html + vercel.json). Tokens are
-- never put in query strings or logs, and only the SHA-256 hash is stored here.
--
-- `use_count` counts NEW memberships only. Refreshing an existing member's name
-- or upgrading a viewer to editor does not consume a use, so an exhausted link
-- can never block an existing member from being upgraded.

-- ----------------------------------------------------------------- max_uses
alter table public.board_invitations
  add column if not exists max_uses integer;

alter table public.board_invitations
  drop constraint if exists board_invitations_max_uses_check;
alter table public.board_invitations
  add constraint board_invitations_max_uses_check
  check (max_uses is null or max_uses between 1 and 100);

-- ------------------------------------------------------- create_invitation
-- The extra p_max_uses argument changes the signature; drop the old overload so
-- calls are never ambiguous (and so a client that omits p_max_uses still gets
-- the 72-hour default).
drop function if exists public.create_invitation(uuid, public.board_role, integer, text, uuid);

create or replace function public.create_invitation(
  p_board uuid,
  p_role public.board_role,
  p_expires_hours integer default 72,
  p_label text default null,
  p_request_id uuid default null,
  p_max_uses integer default null
) returns table (id uuid, token text, expires_at timestamptz)
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_token text;
  v_id uuid;
  v_exp timestamptz;
  v_cached jsonb;
  v_result jsonb;
begin
  v_cached := public.claim_mutation(p_request_id, 'create_invitation');
  if v_cached is not null then
    return query
      select (v_cached->>'id')::uuid, v_cached->>'token', (v_cached->>'expires_at')::timestamptz;
    return;
  end if;

  if not public.is_owner(p_board) then raise exception 'forbidden' using errcode = '42501'; end if;
  if p_role not in ('editor', 'viewer') then raise exception 'invalid_role' using errcode = 'P0001'; end if;
  if p_expires_hours is null or p_expires_hours < 1 or p_expires_hours > 24 * 90 then
    raise exception 'invalid_expiry' using errcode = 'P0001';
  end if;
  if p_max_uses is not null and (p_max_uses < 1 or p_max_uses > 100) then
    raise exception 'invalid_max_uses' using errcode = 'P0001';
  end if;
  if (select count(*) from public.board_invitations i
       where i.board_id = p_board and i.revoked_at is null and i.expires_at > now()) >= 25 then
    raise exception 'too_many_invitations' using errcode = 'P0001';
  end if;

  v_token := replace(replace(replace(encode(extensions.gen_random_bytes(24), 'base64'), '+', '-'), '/', '_'), '=', '');
  v_exp := now() + make_interval(hours => p_expires_hours);

  insert into public.board_invitations (board_id, token_hash, role, label, created_by, expires_at, max_uses)
  values (p_board, encode(extensions.digest(v_token, 'sha256'), 'hex'), p_role,
          nullif(btrim(p_label), ''), auth.uid(), v_exp, p_max_uses)
  returning board_invitations.id into v_id;

  v_result := jsonb_build_object('id', v_id, 'token', v_token, 'expires_at', v_exp);
  perform public.finish_mutation(p_request_id, v_result);
  return query select v_id, v_token, v_exp;
end $$;

-- ------------------------------------------------------- redeem_invitation
-- Keep the Task 01 row lock and post-lock revoke/expiry checks. max_uses is
-- checked after the lock and before inserting a new membership, so two
-- concurrent redeemers cannot both take the last slot. An existing member
-- (rename or viewer -> editor upgrade) never consumes a use.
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

  -- Take the row lock before checking revocation/expiry/use cap. revoke_invitation
  -- takes the same lock, so a redeem either commits before the revoke or sees
  -- the committed state and fails.
  select * into v_inv from public.board_invitations
   where token_hash = encode(extensions.digest(p_token, 'sha256'), 'hex')
   for update;
  if not found then raise exception 'invitation_invalid' using errcode = 'P0001'; end if;
  if v_inv.revoked_at is not null then raise exception 'invitation_revoked' using errcode = 'P0001'; end if;
  if v_inv.expires_at <= now() then raise exception 'invitation_expired' using errcode = 'P0001'; end if;

  v_name := coalesce(nullif(btrim(p_display_name), ''), 'Guest');
  select role into v_existing from public.board_members where board_id = v_inv.board_id and user_id = v_uid;

  if v_existing is null then
    if v_inv.max_uses is not null and v_inv.use_count >= v_inv.max_uses then
      raise exception 'invitation_exhausted' using errcode = 'P0001';
    end if;

    insert into public.board_members (board_id, user_id, role, display_name, invitation_id)
    values (v_inv.board_id, v_uid, v_inv.role, v_name, v_inv.id);
    update public.board_invitations set use_count = use_count + 1 where id = v_inv.id;
    perform public.log_activity(v_inv.board_id, 'member_joined', jsonb_build_object('name', v_name, 'role', v_inv.role));
  elsif v_existing = 'viewer' and v_inv.role = 'editor' then
    -- Upgrade only. Never downgrade an existing editor/owner from a link. This is
    -- not a new membership, so use_count is left alone; log exactly one change.
    update public.board_members
       set role = 'editor', display_name = v_name
     where board_id = v_inv.board_id and user_id = v_uid;
    perform public.log_activity(v_inv.board_id, 'member_role_changed', jsonb_build_object(
      'name', v_name, 'role', 'editor', 'from', 'viewer', 'to', 'editor'));
  else
    update public.board_members set display_name = v_name where board_id = v_inv.board_id and user_id = v_uid;
  end if;
  return v_inv.board_id;
end $$;

-- Signatures are unchanged for redeem/revoke; create_invitation is new, so
-- re-assert the grants explicitly for fresh installs and the new overload.
revoke all on function public.create_invitation(uuid, public.board_role, integer, text, uuid, integer) from public, anon, authenticated;
revoke all on function public.redeem_invitation(text, text) from public, anon;
revoke all on function public.revoke_invitation(uuid, boolean) from public, anon;
grant execute on function public.create_invitation(uuid, public.board_role, integer, text, uuid, integer) to authenticated;
grant execute on function public.redeem_invitation(text, text) to authenticated;
grant execute on function public.revoke_invitation(uuid, boolean) to authenticated;
