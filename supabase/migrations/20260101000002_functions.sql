-- RANKED :: 002 functions
-- Permission helpers, activity logging triggers and the RPCs the app calls.

-- ------------------------------------------------------- permission helpers
create or replace function public.board_role_of(p_board uuid) returns public.board_role
language sql stable security definer set search_path = public as $$
  select role from public.board_members where board_id = p_board and user_id = auth.uid()
$$;

create or replace function public.can_view(p_board uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.board_members where board_id = p_board and user_id = auth.uid())
$$;

create or replace function public.can_edit(p_board uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.board_members
                 where board_id = p_board and user_id = auth.uid() and role in ('owner', 'editor'))
$$;

create or replace function public.is_owner(p_board uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.board_members
                 where board_id = p_board and user_id = auth.uid() and role = 'owner')
$$;

-- Extracts the board id from a storage path like "<board uuid>/<file>". NULL if malformed.
create or replace function public.storage_board_id(p_name text) returns uuid
language plpgsql immutable as $$
begin
  return (split_part(p_name, '/', 1))::uuid;
exception when others then
  return null;
end $$;

-- ------------------------------------------------------------ activity log
create or replace function public.log_activity(p_board uuid, p_action text, p_meta jsonb default '{}'::jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare v_name text;
begin
  -- the board may already be gone during a cascading delete
  if not exists (select 1 from public.boards where id = p_board) then
    return;
  end if;
  select display_name into v_name from public.board_members
   where board_id = p_board and user_id = auth.uid();
  insert into public.board_activity (board_id, actor_id, actor_name, action, metadata)
  values (p_board, auth.uid(), v_name, p_action, coalesce(p_meta, '{}'::jsonb));
end $$;

create or replace function public.trg_friends_activity() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_from text; v_to text;
begin
  if coalesce(current_setting('ranked.bulk', true), '') = 'on' then
    return null;
  end if;
  if tg_op = 'INSERT' then
    perform public.log_activity(new.board_id, 'friend_added', jsonb_build_object('name', new.name));
  elsif tg_op = 'UPDATE' then
    if new.tier_id is distinct from old.tier_id then
      select coalesce(nullif(label, ''), name) into v_from from public.tiers where id = old.tier_id;
      select coalesce(nullif(label, ''), name) into v_to   from public.tiers where id = new.tier_id;
      perform public.log_activity(new.board_id, 'friend_moved', jsonb_build_object(
        'name', new.name,
        'from', coalesce(v_from, 'Not ranked'), 'to', coalesce(v_to, 'Not ranked'),
        'to_tier', (select name from public.tiers where id = new.tier_id)));
    end if;
    if new.image_path is distinct from old.image_path then
      perform public.log_activity(new.board_id, 'picture_replaced', jsonb_build_object('name', new.name));
    end if;
    if new.name is distinct from old.name then
      perform public.log_activity(new.board_id, 'friend_renamed', jsonb_build_object('from', old.name, 'to', new.name));
    end if;
  elsif tg_op = 'DELETE' then
    perform public.log_activity(old.board_id, 'friend_removed', jsonb_build_object('name', old.name));
  end if;
  return null;
end $$;

drop trigger if exists friends_activity on public.friends;
create trigger friends_activity after insert or update or delete on public.friends
  for each row execute function public.trg_friends_activity();

create or replace function public.trg_tiers_before_delete() returns trigger
language plpgsql as $$
begin
  -- friends fall back to Unranked via ON DELETE SET NULL; don't log each one
  perform set_config('ranked.bulk', 'on', true);
  return old;
end $$;

drop trigger if exists tiers_before_delete on public.tiers;
create trigger tiers_before_delete before delete on public.tiers
  for each row execute function public.trg_tiers_before_delete();

create or replace function public.trg_tiers_activity() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    if coalesce(current_setting('ranked.bulk', true), '') <> 'on' then
      perform public.log_activity(new.board_id, 'tier_added', jsonb_build_object('name', new.name, 'label', new.label));
    end if;
  elsif tg_op = 'UPDATE' then
    if (new.name, new.label) is distinct from (old.name, old.label) then
      perform public.log_activity(new.board_id, 'tier_renamed', jsonb_build_object(
        'from', concat_ws(' ', old.name, nullif(old.label, '')), 'to', concat_ws(' ', new.name, nullif(new.label, ''))));
    elsif new.color is distinct from old.color then
      perform public.log_activity(new.board_id, 'tier_recolored', jsonb_build_object('name', new.name));
    end if;
  elsif tg_op = 'DELETE' then
    perform public.log_activity(old.board_id, 'tier_deleted', jsonb_build_object('name', old.name, 'label', old.label));
  end if;
  return null;
end $$;

drop trigger if exists tiers_activity on public.tiers;
create trigger tiers_activity after insert or update or delete on public.tiers
  for each row execute function public.trg_tiers_activity();

create or replace function public.trg_boards_activity() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.title is distinct from old.title then
    perform public.log_activity(new.id, 'title_changed', jsonb_build_object('from', old.title, 'to', new.title));
  end if;
  if new.name is distinct from old.name then
    perform public.log_activity(new.id, 'board_renamed', jsonb_build_object('from', old.name, 'to', new.name));
  end if;
  return null;
end $$;

drop trigger if exists boards_activity on public.boards;
create trigger boards_activity after update on public.boards
  for each row execute function public.trg_boards_activity();

-- --------------------------------------------------------------------- RPCs
create or replace function public.create_board(p_name text, p_title text, p_display_name text)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_id uuid; v_uid uuid := auth.uid(); v_count integer;
begin
  if v_uid is null then raise exception 'not_authenticated' using errcode = 'P0001'; end if;
  select count(*) into v_count from public.boards where owner_id = v_uid;
  if v_count >= 50 then raise exception 'board_limit_reached' using errcode = 'P0001'; end if;

  insert into public.boards (name, title, owner_id)
  values (btrim(p_name), coalesce(nullif(btrim(p_title), ''), 'Ranking Our Friend Group'), v_uid)
  returning id into v_id;

  insert into public.board_members (board_id, user_id, role, display_name)
  values (v_id, v_uid, 'owner', coalesce(nullif(btrim(p_display_name), ''), 'Guest'));

  perform set_config('ranked.bulk', 'on', true);
  insert into public.tiers (board_id, name, label, color, position) values
    (v_id, 'S', 'LEGENDARY',      '#E2B14B', 1),
    (v_id, 'A', 'ELITE',          '#8FC27A', 2),
    (v_id, 'B', 'SOLID',          '#5BB5A2', 3),
    (v_id, 'C', 'MID',            '#6C9BD1', 4),
    (v_id, 'D', 'QUESTIONABLE',   '#A38BD0', 5),
    (v_id, 'F', 'ABSOLUTE CHAOS', '#D4707A', 6);
  perform set_config('ranked.bulk', 'off', true);

  perform public.log_activity(v_id, 'board_created', '{}'::jsonb);
  return v_id;
end $$;

create or replace function public.create_invitation(
  p_board uuid, p_role public.board_role, p_expires_hours integer default 168, p_label text default null)
returns table (id uuid, token text, expires_at timestamptz)
language plpgsql security definer set search_path = public, extensions as $$
declare v_token text; v_id uuid; v_exp timestamptz;
begin
  if not public.is_owner(p_board) then raise exception 'forbidden' using errcode = '42501'; end if;
  if p_role not in ('editor', 'viewer') then raise exception 'invalid_role' using errcode = 'P0001'; end if;
  if p_expires_hours is null or p_expires_hours < 1 or p_expires_hours > 24 * 90 then
    raise exception 'invalid_expiry' using errcode = 'P0001';
  end if;
  if (select count(*) from public.board_invitations i
       where i.board_id = p_board and i.revoked_at is null and i.expires_at > now()) >= 25 then
    raise exception 'too_many_invitations' using errcode = 'P0001';
  end if;

  v_token := replace(replace(replace(encode(extensions.gen_random_bytes(24), 'base64'), '+', '-'), '/', '_'), '=', '');
  v_exp := now() + make_interval(hours => p_expires_hours);

  insert into public.board_invitations (board_id, token_hash, role, label, created_by, expires_at)
  values (p_board, encode(extensions.digest(v_token, 'sha256'), 'hex'), p_role, nullif(btrim(p_label), ''), auth.uid(), v_exp)
  returning board_invitations.id into v_id;

  return query select v_id, v_token, v_exp;
end $$;

create or replace function public.redeem_invitation(p_token text, p_display_name text)
returns uuid language plpgsql security definer set search_path = public, extensions as $$
declare v_inv public.board_invitations; v_name text; v_uid uuid := auth.uid(); v_existing public.board_role;
begin
  if v_uid is null then raise exception 'not_authenticated' using errcode = 'P0001'; end if;
  if p_token is null or char_length(p_token) < 20 or char_length(p_token) > 128 then
    raise exception 'invitation_invalid' using errcode = 'P0001';
  end if;

  select * into v_inv from public.board_invitations
   where token_hash = encode(extensions.digest(p_token, 'sha256'), 'hex');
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
declare v_board uuid;
begin
  select board_id into v_board from public.board_invitations where id = p_invitation;
  if v_board is null then raise exception 'not_found' using errcode = 'P0001'; end if;
  if not public.is_owner(v_board) then raise exception 'forbidden' using errcode = '42501'; end if;

  update public.board_invitations set revoked_at = coalesce(revoked_at, now()) where id = p_invitation;
  if p_remove_members then
    delete from public.board_members where invitation_id = p_invitation and role <> 'owner';
  end if;
  perform public.log_activity(v_board, 'invitation_revoked', jsonb_build_object('removed_members', p_remove_members));
end $$;

create or replace function public.set_member_role(p_board uuid, p_user uuid, p_role public.board_role)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_owner(p_board) then raise exception 'forbidden' using errcode = '42501'; end if;
  if p_role not in ('editor', 'viewer') then raise exception 'invalid_role' using errcode = 'P0001'; end if;
  update public.board_members set role = p_role
   where board_id = p_board and user_id = p_user and role <> 'owner';
  perform public.log_activity(p_board, 'member_role_changed', jsonb_build_object(
    'name', (select display_name from public.board_members where board_id = p_board and user_id = p_user), 'role', p_role));
end $$;

create or replace function public.remove_member(p_board uuid, p_user uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_name text;
begin
  if p_user <> auth.uid() and not public.is_owner(p_board) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  select display_name into v_name from public.board_members where board_id = p_board and user_id = p_user and role <> 'owner';
  delete from public.board_members where board_id = p_board and user_id = p_user and role <> 'owner';
  if v_name is not null then
    perform public.log_activity(p_board, 'member_removed', jsonb_build_object('name', v_name, 'self', p_user = auth.uid()));
  end if;
end $$;

create or replace function public.set_my_display_name(p_board uuid, p_name text)
returns void language sql security definer set search_path = public as $$
  update public.board_members set display_name = left(coalesce(nullif(btrim(p_name), ''), 'Guest'), 40)
   where board_id = p_board and user_id = auth.uid();
$$;

-- Atomic multi-friend update: randomize, clear, undo of those, and position rebalancing.
create or replace function public.apply_friend_layout(
  p_board uuid, p_moves jsonb, p_action text default null, p_meta jsonb default '{}'::jsonb)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.can_edit(p_board) then raise exception 'forbidden' using errcode = '42501'; end if;
  if jsonb_typeof(p_moves) <> 'array' or jsonb_array_length(p_moves) > 500 then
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
end $$;

create or replace function public.reorder_tiers(p_board uuid, p_order uuid[])
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.can_edit(p_board) then raise exception 'forbidden' using errcode = '42501'; end if;
  update public.tiers t set position = o.ord
    from unnest(p_order) with ordinality as o (id, ord)
   where t.id = o.id and t.board_id = p_board;
  perform public.log_activity(p_board, 'tiers_reordered', '{}'::jsonb);
end $$;

-- Copies tiers and friends. Images cannot be copied in SQL (they live in Storage), so each new
-- friend is returned with its source path and the client copies the file into the new board folder.
create or replace function public.duplicate_board(p_source uuid, p_name text)
returns table (new_board uuid, friend_id uuid, source_path text)
language plpgsql security definer set search_path = public as $$
declare
  v_new uuid; v_uid uuid := auth.uid(); v_map jsonb := '{}'::jsonb;
  v_t record; v_f record; v_tid uuid; v_fid uuid; v_dn text; v_any boolean := false;
begin
  if v_uid is null then raise exception 'not_authenticated' using errcode = 'P0001'; end if;
  if not public.can_view(p_source) then raise exception 'forbidden' using errcode = '42501'; end if;
  if (select count(*) from public.boards where owner_id = v_uid) >= 50 then
    raise exception 'board_limit_reached' using errcode = 'P0001';
  end if;

  select display_name into v_dn from public.board_members where board_id = p_source and user_id = v_uid;
  insert into public.boards (name, title, description, owner_id, settings)
  select coalesce(nullif(btrim(p_name), ''), left(b.name, 70) || ' copy'), b.title, b.description, v_uid, b.settings
    from public.boards b where b.id = p_source
  returning id into v_new;

  insert into public.board_members (board_id, user_id, role, display_name)
  values (v_new, v_uid, 'owner', coalesce(v_dn, 'Guest'));

  perform set_config('ranked.bulk', 'on', true);
  for v_t in select * from public.tiers where board_id = p_source order by position loop
    insert into public.tiers (board_id, name, label, color, position)
    values (v_new, v_t.name, v_t.label, v_t.color, v_t.position) returning id into v_tid;
    v_map := v_map || jsonb_build_object(v_t.id::text, v_tid::text);
  end loop;

  for v_f in select * from public.friends where board_id = p_source order by position loop
    insert into public.friends (board_id, name, description, image_path, tier_id, position, created_by)
    values (v_new, v_f.name, v_f.description, null,
            case when v_f.tier_id is null then null else (v_map ->> v_f.tier_id::text)::uuid end,
            v_f.position, v_uid)
    returning id into v_fid;
    if v_f.image_path is not null then
      v_any := true;
      new_board := v_new; friend_id := v_fid; source_path := v_f.image_path;
      return next;
    end if;
  end loop;
  perform set_config('ranked.bulk', 'off', true);

  perform public.log_activity(v_new, 'board_created', jsonb_build_object('duplicated', true));
  if not v_any then
    new_board := v_new; friend_id := null; source_path := null;
    return next;
  end if;
end $$;

-- Adds many friends in one transaction (used by bulk upload). One activity entry for the batch.
create or replace function public.add_friends(p_board uuid, p_items jsonb)
returns setof public.friends language plpgsql security definer set search_path = public as $$
declare v_n integer;
begin
  if not public.can_edit(p_board) then raise exception 'forbidden' using errcode = '42501'; end if;
  if jsonb_typeof(p_items) <> 'array' then raise exception 'invalid_payload' using errcode = 'P0001'; end if;
  v_n := jsonb_array_length(p_items);
  if v_n < 1 or v_n > 100 then raise exception 'invalid_payload' using errcode = 'P0001'; end if;
  if v_n > 1 then perform set_config('ranked.bulk', 'on', true); end if;

  return query
  with ins as (
    insert into public.friends (board_id, name, image_path, tier_id, position, created_by)
    select p_board, left(btrim(x.name), 60), x.image_path, null, x."position", auth.uid()
      from jsonb_to_recordset(p_items) as x (name text, image_path text, "position" double precision)
    returning *
  ) select * from ins;

  if v_n > 1 then
    perform set_config('ranked.bulk', 'off', true);
    perform public.log_activity(p_board, 'friends_added', jsonb_build_object(
      'count', v_n,
      'names', (select coalesce(jsonb_agg(y.name), '[]'::jsonb)
                  from (select name from jsonb_to_recordset(p_items) as z (name text) limit 3) y)));
  end if;
end $$;

-- ------------------------------------------------------------- privileges
-- Only signed-in sessions (including Supabase anonymous guests) may call these.
do $$
declare fn text;
begin
  foreach fn in array array[
    'board_role_of(uuid)', 'can_view(uuid)', 'can_edit(uuid)', 'is_owner(uuid)',
    'create_board(text,text,text)', 'create_invitation(uuid,public.board_role,integer,text)',
    'redeem_invitation(text,text)', 'revoke_invitation(uuid,boolean)',
    'set_member_role(uuid,uuid,public.board_role)', 'remove_member(uuid,uuid)',
    'set_my_display_name(uuid,text)', 'apply_friend_layout(uuid,jsonb,text,jsonb)',
    'reorder_tiers(uuid,uuid[])', 'duplicate_board(uuid,text)', 'add_friends(uuid,jsonb)'
  ] loop
    execute format('revoke all on function public.%s from public, anon', fn);
    execute format('grant execute on function public.%s to authenticated', fn);
  end loop;
  -- internal helpers must not be callable directly
  revoke all on function public.log_activity(uuid, text, jsonb) from public, anon, authenticated;
end $$;
