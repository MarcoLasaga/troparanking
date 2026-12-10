-- RANKED :: 003 row level security
-- Everything is deny-by-default. Membership (not knowledge of a UUID) grants access.

alter table public.boards            enable row level security;
alter table public.board_members     enable row level security;
alter table public.board_invitations enable row level security;
alter table public.tiers             enable row level security;
alter table public.friends           enable row level security;
alter table public.board_activity    enable row level security;

-- boards: created only through create_board()/duplicate_board()
drop policy if exists boards_select on public.boards;
create policy boards_select on public.boards for select to authenticated using (public.can_view(id));
drop policy if exists boards_update on public.boards;
create policy boards_update on public.boards for update to authenticated
  using (public.can_edit(id)) with check (public.can_edit(id));
drop policy if exists boards_delete on public.boards;
create policy boards_delete on public.boards for delete to authenticated using (public.is_owner(id));

-- members: read-only for members; writes go through RPCs
drop policy if exists members_select on public.board_members;
create policy members_select on public.board_members for select to authenticated using (public.can_view(board_id));

-- invitations: only the owner can see them; writes go through RPCs
drop policy if exists invitations_select on public.board_invitations;
create policy invitations_select on public.board_invitations for select to authenticated using (public.is_owner(board_id));

-- tiers
drop policy if exists tiers_select on public.tiers;
create policy tiers_select on public.tiers for select to authenticated using (public.can_view(board_id));
drop policy if exists tiers_insert on public.tiers;
create policy tiers_insert on public.tiers for insert to authenticated with check (public.can_edit(board_id));
drop policy if exists tiers_update on public.tiers;
create policy tiers_update on public.tiers for update to authenticated
  using (public.can_edit(board_id)) with check (public.can_edit(board_id));
drop policy if exists tiers_delete on public.tiers;
create policy tiers_delete on public.tiers for delete to authenticated using (public.can_edit(board_id));

-- friends
drop policy if exists friends_select on public.friends;
create policy friends_select on public.friends for select to authenticated using (public.can_view(board_id));
drop policy if exists friends_insert on public.friends;
create policy friends_insert on public.friends for insert to authenticated with check (public.can_edit(board_id));
drop policy if exists friends_update on public.friends;
create policy friends_update on public.friends for update to authenticated
  using (public.can_edit(board_id)) with check (public.can_edit(board_id));
drop policy if exists friends_delete on public.friends;
create policy friends_delete on public.friends for delete to authenticated using (public.can_edit(board_id));

-- activity: members can read; rows are written only by SECURITY DEFINER triggers
drop policy if exists activity_select on public.board_activity;
create policy activity_select on public.board_activity for select to authenticated using (public.can_view(board_id));

-- No table access at all for the anonymous (not signed-in) role.
revoke all on public.boards, public.board_members, public.board_invitations,
              public.tiers, public.friends, public.board_activity from anon;
-- Authenticated users get row-level-controlled access; invitations/members/activity are read-only.
revoke insert, update, delete on public.board_members, public.board_invitations, public.board_activity from authenticated;
revoke insert on public.boards from authenticated;
