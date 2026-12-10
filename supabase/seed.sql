-- RANKED :: optional sample seed
-- Creates one sample board (no images) owned by the first user in auth.users.
-- If nobody has signed in yet (no users), this file does nothing.
do $$
declare v_user uuid; v_board uuid; v_s uuid; v_a uuid; v_b uuid;
begin
  select id into v_user from auth.users order by created_at limit 1;
  if v_user is null then
    raise notice 'No users yet: open the app once (it signs in a guest), then run this seed again.';
    return;
  end if;

  insert into public.boards (name, title, owner_id) values ('Sample Squad', 'Who Has the Best Aura?', v_user) returning id into v_board;
  insert into public.board_members (board_id, user_id, role, display_name) values (v_board, v_user, 'owner', 'Sample Owner');

  perform set_config('ranked.bulk', 'on', true);
  insert into public.tiers (board_id, name, label, color, position) values
    (v_board, 'S', 'LEGENDARY', '#E2B14B', 1) returning id into v_s;
  insert into public.tiers (board_id, name, label, color, position) values
    (v_board, 'A', 'ELITE', '#8FC27A', 2) returning id into v_a;
  insert into public.tiers (board_id, name, label, color, position) values
    (v_board, 'B', 'SOLID', '#5BB5A2', 3) returning id into v_b;
  insert into public.tiers (board_id, name, label, color, position) values
    (v_board, 'C', 'MID', '#6C9BD1', 4), (v_board, 'D', 'QUESTIONABLE', '#A38BD0', 5), (v_board, 'F', 'ABSOLUTE CHAOS', '#D4707A', 6);

  insert into public.friends (board_id, name, tier_id, position, created_by) values
    (v_board, 'Maya', v_s, 1, v_user), (v_board, 'Jun', v_a, 1, v_user), (v_board, 'Ari', v_a, 2, v_user),
    (v_board, 'Leo', v_b, 1, v_user), (v_board, 'Sam', null, 1, v_user), (v_board, 'Kai', null, 2, v_user);
  perform set_config('ranked.bulk', 'off', true);
end $$;
