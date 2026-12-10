-- RANKED :: explicit API grants
-- Supabase does not guarantee default table privileges on every project, and a
-- freshly linked project can have none. The original schema relied on those
-- defaults, which left `authenticated` unable to select even its own boards.
-- Grant exactly what the browser needs; RLS still decides which rows are
-- visible and writable.

grant usage on schema public to authenticated, service_role;

-- Read paths used by the board list, board bundle, activity feed and dialogs.
grant select on public.boards,
                public.board_members,
                public.board_invitations,
                public.tiers,
                public.friends,
                public.board_activity
  to authenticated;

-- Direct writes the client is allowed to make. RLS policies gate each one.
grant update, delete on public.boards to authenticated;
grant insert, update, delete on public.tiers to authenticated;
grant insert, update, delete on public.friends to authenticated;

-- Boards are created through create_board()/duplicate_board(); members,
-- invitations and activity are written by RPCs/triggers.
revoke insert on public.boards from authenticated;
revoke insert, update, delete on public.board_members,
                                  public.board_invitations,
                                  public.board_activity
  from authenticated;

-- Take back the maintenance-only privileges that may arrive from project
-- defaults. MAINTAIN exists from PostgreSQL 17.
revoke truncate, references, trigger on all tables in schema public from authenticated;
do $$
begin
  if current_setting('server_version_num')::int >= 170000 then
    execute 'revoke maintain on all tables in schema public from authenticated';
  end if;
end $$;

-- The storage worker only reads friend references through PostgREST; its
-- queue access is through security-definer RPCs.
grant select on public.friends to service_role;

-- Storage policies call these helpers as the signed-in user.
grant execute on function public.storage_board_id(text) to authenticated;
grant execute on function public.can_view(uuid) to authenticated;
grant execute on function public.can_edit(uuid) to authenticated;
grant execute on function public.is_owner(uuid) to authenticated;
grant execute on function public.board_role_of(uuid) to authenticated;
