import { supabase } from './supabase';
import { AppError, toAppError } from './errors';
import type {
  Activity, Board, BoardBundle, Friend, Invitation, LayoutMove, Member, Role, Tier,
} from '@/types';

/** Unwraps a PostgREST/RPC response or throws a normalised AppError. */
function unwrap<T>(res: { data: T | null; error: unknown }): T {
  if (res.error) throw toAppError(res.error);
  return res.data as T;
}

// ------------------------------------------------------------------ boards
export async function createBoard(name: string, title: string, displayName: string): Promise<string> {
  const res = await supabase.rpc('create_board', { p_name: name, p_title: title, p_display_name: displayName });
  return unwrap<string>(res);
}

export async function fetchBoardBundle(boardId: string): Promise<BoardBundle> {
  const [board, tiers, friends, members, activity] = await Promise.all([
    supabase.from('boards').select('*').eq('id', boardId).maybeSingle(),
    supabase.from('tiers').select('*').eq('board_id', boardId).order('position'),
    supabase.from('friends').select('*').eq('board_id', boardId).order('position'),
    supabase.from('board_members').select('*').eq('board_id', boardId).order('joined_at'),
    supabase.from('board_activity').select('*').eq('board_id', boardId).order('created_at', { ascending: false }).limit(100),
  ]);
  const b = unwrap<Board | null>(board as never);
  if (!b) throw new AppError('notfound', 'This board does not exist, or you do not have access to it.');
  return {
    board: b,
    tiers: unwrap<Tier[]>(tiers as never),
    friends: unwrap<Friend[]>(friends as never),
    members: unwrap<Member[]>(members as never),
    activity: unwrap<Activity[]>(activity as never),
  };
}

export interface BoardSummary {
  id: string;
  name: string;
  title: string;
  updated_at: string;
  role: Role;
}

export async function listMyBoards(userId: string): Promise<BoardSummary[]> {
  const res = await supabase
    .from('board_members')
    .select('role, boards ( id, name, title, updated_at )')
    .eq('user_id', userId);
  const rows = unwrap<Array<{ role: Role; boards: Omit<BoardSummary, 'role'> | Array<Omit<BoardSummary, 'role'>> | null }>>(res as never);
  return rows
    .map((r) => {
      const b = Array.isArray(r.boards) ? r.boards[0] : r.boards;
      return b ? { ...b, role: r.role } : null;
    })
    .filter((x): x is BoardSummary => x !== null)
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
}

export async function updateBoard(
  id: string, patch: Partial<Pick<Board, 'name' | 'title' | 'description' | 'settings'>>,
): Promise<Board> {
  const res = await supabase.from('boards').update(patch).eq('id', id).select().maybeSingle();
  const row = unwrap<Board | null>(res as never);
  if (!row) throw new AppError('permission', 'You do not have permission to change this board.');
  return row;
}

export async function deleteBoard(id: string): Promise<void> {
  const res = await supabase.from('boards').delete().eq('id', id).select('id');
  const rows = unwrap<Array<{ id: string }>>(res as never);
  if (!rows.length) throw new AppError('permission', 'Only the owner can delete a board.');
}

export async function duplicateBoard(sourceId: string, name: string) {
  const res = await supabase.rpc('duplicate_board', { p_source: sourceId, p_name: name });
  return unwrap<Array<{ new_board: string; friend_id: string | null; source_path: string | null }>>(res as never);
}

// ------------------------------------------------------------------ tiers
export async function insertTier(t: Pick<Tier, 'board_id' | 'name' | 'label' | 'color' | 'position'>): Promise<Tier> {
  return unwrap<Tier>((await supabase.from('tiers').insert(t).select().single()) as never);
}

export async function updateTier(
  id: string, patch: Partial<Pick<Tier, 'name' | 'label' | 'color'>>, expectedVersion?: number,
): Promise<Tier> {
  let q = supabase.from('tiers').update(patch).eq('id', id);
  if (expectedVersion !== undefined) q = q.eq('version', expectedVersion);
  const row = unwrap<Tier | null>((await q.select().maybeSingle()) as never);
  if (!row) throw new AppError('conflict', 'Someone else changed this tier. Your edit was not applied.');
  return row;
}

export async function deleteTier(id: string): Promise<void> {
  unwrap<unknown>((await supabase.from('tiers').delete().eq('id', id)) as never);
}

export async function reorderTiers(boardId: string, order: string[]): Promise<void> {
  unwrap<unknown>((await supabase.rpc('reorder_tiers', { p_board: boardId, p_order: order })) as never);
}

// ---------------------------------------------------------------- friends
export async function addFriends(
  boardId: string, items: Array<{ name: string; image_path: string | null; position: number }>,
): Promise<Friend[]> {
  return unwrap<Friend[]>((await supabase.rpc('add_friends', { p_board: boardId, p_items: items })) as never);
}

export async function moveFriendRow(id: string, tierId: string | null, position: number): Promise<Friend> {
  const row = unwrap<Friend | null>(
    (await supabase.from('friends').update({ tier_id: tierId, position }).eq('id', id).select().maybeSingle()) as never,
  );
  if (!row) throw new AppError('notfound', 'That friend no longer exists.');
  return row;
}

export async function updateFriendRow(
  id: string,
  patch: Partial<Pick<Friend, 'name' | 'description' | 'image_path'>>,
  expectedVersion: number,
): Promise<Friend> {
  const row = unwrap<Friend | null>(
    (await supabase.from('friends').update(patch).eq('id', id).eq('version', expectedVersion).select().maybeSingle()) as never,
  );
  if (!row) throw new AppError('conflict', 'Someone else changed this friend while you were editing. Reopen it to see the latest version.');
  return row;
}

export async function deleteFriendRow(id: string): Promise<void> {
  unwrap<unknown>((await supabase.from('friends').delete().eq('id', id)) as never);
}

export async function applyLayout(
  boardId: string, moves: LayoutMove[], action: string | null = null, meta: Record<string, unknown> = {},
): Promise<void> {
  unwrap<unknown>(
    (await supabase.rpc('apply_friend_layout', { p_board: boardId, p_moves: moves, p_action: action, p_meta: meta })) as never,
  );
}

// ------------------------------------------------- invitations & members
export async function createInvitation(boardId: string, role: Role, hours: number, label: string | null) {
  const res = await supabase.rpc('create_invitation', {
    p_board: boardId, p_role: role, p_expires_hours: hours, p_label: label,
  });
  const rows = unwrap<Array<{ id: string; token: string; expires_at: string }>>(res as never);
  if (!rows.length) throw new AppError('unknown', 'Could not create the invitation.');
  return rows[0];
}

export async function listInvitations(boardId: string): Promise<Invitation[]> {
  const res = await supabase
    .from('board_invitations')
    .select('id, board_id, role, label, expires_at, revoked_at, use_count, created_at')
    .eq('board_id', boardId)
    .order('created_at', { ascending: false });
  return unwrap<Invitation[]>(res as never);
}

export async function revokeInvitation(id: string, removeMembers: boolean): Promise<void> {
  unwrap<unknown>((await supabase.rpc('revoke_invitation', { p_invitation: id, p_remove_members: removeMembers })) as never);
}

export async function redeemInvitation(token: string, displayName: string): Promise<string> {
  return unwrap<string>((await supabase.rpc('redeem_invitation', { p_token: token, p_display_name: displayName })) as never);
}

export async function setMemberRole(boardId: string, userId: string, role: Role): Promise<void> {
  unwrap<unknown>((await supabase.rpc('set_member_role', { p_board: boardId, p_user: userId, p_role: role })) as never);
}

export async function removeMember(boardId: string, userId: string): Promise<void> {
  unwrap<unknown>((await supabase.rpc('remove_member', { p_board: boardId, p_user: userId })) as never);
}

export async function setMyDisplayName(boardId: string, name: string): Promise<void> {
  unwrap<unknown>((await supabase.rpc('set_my_display_name', { p_board: boardId, p_name: name })) as never);
}
