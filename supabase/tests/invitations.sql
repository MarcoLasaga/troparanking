-- Invitation locking checks (A5): revoke/expiry must win over a later redeem.
-- Two-connection races are exercised by scripts/test-sql.sh after this file.
-- Run after storage_cleanup.sql and idempotency.sql.

\set ON_ERROR_STOP on
set client_min_messages = warning;
\o /dev/null

create or replace function public.test_assert(p_cond boolean, p_msg text) returns void
language plpgsql as $$
begin
  if p_cond is not true then
    raise exception 'ASSERT FAILED: %', p_msg;
  end if;
end $$;

create or replace function public.test_raises(p_sql text, p_msg text) returns void
language plpgsql as $$
begin
  begin
    execute p_sql;
  exception when others then
    return;
  end;
  raise exception 'ASSERT FAILED (expected an error): %', p_msg;
end $$;

create or replace function public.test_raises_like(p_sql text, p_like text, p_msg text) returns void
language plpgsql as $$
declare v_msg text;
begin
  begin
    execute p_sql;
  exception when others then
    get stacked diagnostics v_msg = message_text;
    if v_msg not like p_like then
      raise exception 'ASSERT FAILED: % (got "%")', p_msg, v_msg;
    end if;
    return;
  end;
  raise exception 'ASSERT FAILED (expected an error): %', p_msg;
end $$;

grant execute on function public.test_assert(boolean, text) to public;
grant execute on function public.test_raises(text, text) to public;
grant execute on function public.test_raises_like(text, text, text) to public;

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-000000000008', 'invite-owner@test.local'),
  ('00000000-0000-0000-0000-000000000009', 'invite-guest@test.local'),
  ('00000000-0000-0000-0000-00000000000a', 'invite-other@test.local'),
  ('00000000-0000-0000-0000-00000000000b', 'invite-upgrade@test.local'),
  ('00000000-0000-0000-0000-00000000000c', 'invite-max@test.local')
on conflict (id) do nothing;

set request.jwt.claim.sub = '00000000-0000-0000-0000-000000000008';
select public.create_board('Invite Lock Board', 'Lock', 'Owner') as board \gset

-- ------------------------------------------------------- expiry boundary
insert into public.board_invitations (board_id, token_hash, role, created_by, expires_at)
values (:'board',
        encode(extensions.digest('invitation-expired-token-000000001', 'sha256'), 'hex'),
        'editor', '00000000-0000-0000-0000-000000000008', now())
returning id as expired_inv \gset

set request.jwt.claim.sub = '00000000-0000-0000-0000-000000000009';
select public.test_raises_like(
  $sql$select public.redeem_invitation('invitation-expired-token-000000001', 'Late')$sql$,
  '%invitation_expired%',
  'redeeming an invitation whose expires_at is now fails as expired');
select public.test_assert(
  (select count(*) from public.board_members
    where board_id = :'board' and user_id = '00000000-0000-0000-0000-000000000009') = 0,
  'an expired invitation creates no membership');
select public.test_assert(
  (select use_count from public.board_invitations where id = :'expired_inv') = 0,
  'an expired invitation does not increment use_count');

-- ------------------------------------------------------------ redeem works
set request.jwt.claim.sub = '00000000-0000-0000-0000-000000000008';
insert into public.board_invitations (board_id, token_hash, role, created_by, expires_at)
values (:'board',
        encode(extensions.digest('invitation-active-token-0000000001', 'sha256'), 'hex'),
        'editor', '00000000-0000-0000-0000-000000000008', now() + interval '1 hour')
returning id as active_inv \gset

set request.jwt.claim.sub = '00000000-0000-0000-0000-000000000009';
select public.redeem_invitation('invitation-active-token-0000000001', 'Guest Nine');
select public.test_assert(
  (select role from public.board_members
    where board_id = :'board' and user_id = '00000000-0000-0000-0000-000000000009') = 'editor',
  'redeeming an active invitation creates the invited role');
select public.test_assert(
  (select invitation_id from public.board_members
    where board_id = :'board' and user_id = '00000000-0000-0000-0000-000000000009') = :'active_inv',
  'the membership records the redeemed invitation');
select public.test_assert(
  (select use_count from public.board_invitations where id = :'active_inv') = 1,
  'a successful redeem increments use_count exactly once');
select public.test_assert(
  (select count(*) from public.board_activity
    where board_id = :'board' and action = 'member_joined'
      and metadata->>'name' = 'Guest Nine') = 1,
  'a successful redeem logs one member_joined event');

-- Re-redeeming only refreshes the display name; it is not a second use.
select public.redeem_invitation('invitation-active-token-0000000001', 'Guest Renamed');
select public.test_assert(
  (select count(*) from public.board_members
    where board_id = :'board' and user_id = '00000000-0000-0000-0000-000000000009') = 1,
  're-redeeming does not create a duplicate membership');
select public.test_assert(
  (select display_name from public.board_members
    where board_id = :'board' and user_id = '00000000-0000-0000-0000-000000000009') = 'Guest Renamed',
  're-redeeming refreshes the display name');
select public.test_assert(
  (select use_count from public.board_invitations where id = :'active_inv') = 1,
  're-redeeming an existing member does not increment use_count');
select public.test_assert(
  (select count(*) from public.board_activity
    where board_id = :'board' and action = 'member_joined') = 1,
  're-redeeming logs no second member_joined event');

-- ----------------------------------------------------------- revoke wins
set request.jwt.claim.sub = '00000000-0000-0000-0000-000000000008';
insert into public.board_invitations (board_id, token_hash, role, created_by, expires_at)
values (:'board',
        encode(extensions.digest('invitation-revoked-token-000000001', 'sha256'), 'hex'),
        'editor', '00000000-0000-0000-0000-000000000008', now() + interval '1 hour')
returning id as revoked_inv \gset

select public.revoke_invitation(:'revoked_inv', false);
select public.test_assert(
  (select revoked_at is not null from public.board_invitations where id = :'revoked_inv'),
  'revoke_invitation records revoked_at');

set request.jwt.claim.sub = '00000000-0000-0000-0000-00000000000a';
select public.test_raises_like(
  $sql$select public.redeem_invitation('invitation-revoked-token-000000001', 'Late')$sql$,
  '%invitation_revoked%',
  'redeeming a revoked invitation fails as revoked');
select public.test_assert(
  (select count(*) from public.board_members
    where board_id = :'board' and user_id = '00000000-0000-0000-0000-00000000000a') = 0,
  'a revoked invitation creates no membership');
select public.test_assert(
  (select use_count from public.board_invitations where id = :'revoked_inv') = 0,
  'a revoked invitation does not increment use_count');

-- An editor cannot revoke links.
select public.test_raises_like(
  format('select public.revoke_invitation(%L, false)', :'revoked_inv'),
  '%forbidden%',
  'a non-owner cannot revoke an invitation');

-- ------------------------------------------------------- invalid tokens
select public.test_raises_like(
  $sql$select public.redeem_invitation('invitation-does-not-exist-0000001', 'Nobody')$sql$,
  '%invitation_invalid%',
  'an unknown token fails as invalid');
select public.test_raises_like(
  $sql$select public.redeem_invitation('short', 'Nobody')$sql$,
  '%invitation_invalid%',
  'a malformed token fails as invalid');

-- ------------------------------------------------------- max_uses (D4 B)
set request.jwt.claim.sub = '00000000-0000-0000-0000-000000000008';
insert into public.board_invitations (board_id, token_hash, role, created_by, expires_at, max_uses)
values (:'board',
        encode(extensions.digest('invitation-max-use-token-00000001', 'sha256'), 'hex'),
        'viewer', '00000000-0000-0000-0000-000000000008', now() + interval '1 hour', 1)
returning id as max_inv \gset

set request.jwt.claim.sub = '00000000-0000-0000-0000-00000000000c';
select public.redeem_invitation('invitation-max-use-token-00000001', 'Max One');
select public.test_assert(
  (select role from public.board_members
    where board_id = :'board' and user_id = '00000000-0000-0000-0000-00000000000c') = 'viewer',
  'the first redeem through a capped link creates the membership');
select public.test_assert(
  (select use_count from public.board_invitations where id = :'max_inv') = 1,
  'the first redeem through a capped link uses exactly one slot');

set request.jwt.claim.sub = '00000000-0000-0000-0000-00000000000a';
select public.test_raises_like(
  $sql$select public.redeem_invitation('invitation-max-use-token-00000001', 'Too Many')$sql$,
  '%invitation_exhausted%',
  'redeeming a capped link after use_count reaches max_uses fails');
select public.test_assert(
  (select count(*) from public.board_members
    where board_id = :'board' and user_id = '00000000-0000-0000-0000-00000000000a') = 0,
  'an exhausted invitation creates no membership');
select public.test_assert(
  (select use_count from public.board_invitations where id = :'max_inv') = 1,
  'a failed redeem past max_uses does not increment use_count');

-- ------------------------------------------- default TTL and max_uses bounds
set request.jwt.claim.sub = '00000000-0000-0000-0000-000000000008';
select expires_at as default_exp from public.create_invitation(:'board', 'viewer') \gset
select public.test_assert(
  :'default_exp'::timestamptz between now() + interval '71 hours' and now() + interval '73 hours',
  'the default invitation TTL is 72 hours');
select public.test_raises_like(
  format('select * from public.create_invitation(%L, ''viewer'', 72, null, null, 0)', :'board'),
  '%invalid_max_uses%',
  'max_uses below 1 is rejected');
select public.test_raises_like(
  format('select * from public.create_invitation(%L, ''viewer'', 72, null, null, 101)', :'board'),
  '%invalid_max_uses%',
  'max_uses above 100 is rejected');

-- --------------------------------------------- role upgrade, never demote
set request.jwt.claim.sub = '00000000-0000-0000-0000-000000000008';
insert into public.board_invitations (board_id, token_hash, role, created_by, expires_at)
values
  (:'board', encode(extensions.digest('invitation-upgrade-viewer-0000001', 'sha256'), 'hex'),
   'viewer', '00000000-0000-0000-0000-000000000008', now() + interval '1 hour'),
  (:'board', encode(extensions.digest('invitation-upgrade-editor-0000001', 'sha256'), 'hex'),
   'editor', '00000000-0000-0000-0000-000000000008', now() + interval '1 hour'),
  (:'board', encode(extensions.digest('invitation-no-demote-viewer-0000001', 'sha256'), 'hex'),
   'viewer', '00000000-0000-0000-0000-000000000008', now() + interval '1 hour');

set request.jwt.claim.sub = '00000000-0000-0000-0000-00000000000b';
select public.redeem_invitation('invitation-upgrade-viewer-0000001', 'Upgrade Me');
select public.test_assert(
  (select role from public.board_members
    where board_id = :'board' and user_id = '00000000-0000-0000-0000-00000000000b') = 'viewer',
  'a new member joins through a viewer link as a viewer');

select public.redeem_invitation('invitation-upgrade-editor-0000001', 'Upgrade Me');
select public.test_assert(
  (select role from public.board_members
    where board_id = :'board' and user_id = '00000000-0000-0000-0000-00000000000b') = 'editor',
  'a viewer redeeming an editor link is upgraded to editor');
select public.test_assert(
  (select use_count from public.board_invitations
    where token_hash = encode(extensions.digest('invitation-upgrade-editor-0000001', 'sha256'), 'hex')) = 0,
  'a role upgrade does not increment use_count (not a new membership)');
select public.test_assert(
  (select count(*) from public.board_activity
    where board_id = :'board' and action = 'member_role_changed'
      and metadata->>'from' = 'viewer' and metadata->>'to' = 'editor') = 1,
  'a role upgrade logs exactly one member_role_changed event with from/to');

select public.redeem_invitation('invitation-no-demote-viewer-0000001', 'Upgrade Me');
select public.test_assert(
  (select role from public.board_members
    where board_id = :'board' and user_id = '00000000-0000-0000-0000-00000000000b') = 'editor',
  'an editor redeeming a viewer link stays an editor');
select public.test_assert(
  (select use_count from public.board_invitations
    where token_hash = encode(extensions.digest('invitation-no-demote-viewer-0000001', 'sha256'), 'hex')) = 0,
  'an existing member redeeming a link does not consume a use');
select public.test_assert(
  (select count(*) from public.board_activity
    where board_id = :'board' and action = 'member_role_changed') = 1,
  'a non-upgrading redeem logs no extra member_role_changed event');
