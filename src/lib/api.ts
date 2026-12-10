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

/** True when every field in the patch already matches the stored row. */
function matchesPatch<T extends object>(row: T, patch: Partial<T>): boolean {
  return (Object.keys(patch) as Array<keyof T>).every((key) => row[key] === patch[key]);
}

// ------------------------------------------------------------------ boards
export async function createBoard(
  name: string, title: string, displayName: string, requestId: string,
): Promise<string> {
  const res = await supabase.rpc('create_board', {
    p_name: name, p_title: title, p_display_name: displayName, p_request_id: requestId,
  });
  return unwrap<string>(res);
}

/** Number of activity rows fetched per page. Older pages use the last id as a cursor. */
export const ACTIVITY_PAGE_SIZE = 100;

/**
 * Newest activity first. `id` is the stable tie-breaker and the pagination
 * cursor; `created_at` remains the human-facing sort key for display rows.
 */
export async function fetchActivity(
  boardId: string, beforeId?: number, limit = ACTIVITY_PAGE_SIZE,
): Promise<Activity[]> {
  let query = supabase.from('board_activity').select('*').eq('board_id', boardId);
  if (typeof beforeId === 'number') query = query.lt('id', beforeId);
  const res = await query
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(limit);
  return unwrap<Activity[]>(res as never);
}

export async function fetchBoardBundle(boardId: string): Promise<BoardBundle> {
  const [board, tiers, friends, members, activity] = await Promise.all([
    supabase.from('boards').select('*').eq('id', boardId).maybeSingle(),
    supabase.from('tiers').select('*').eq('board_id', boardId).order('position'),
    supabase.from('friends').select('*').eq('board_id', boardId).order('position'),
    supabase.from('board_members').select('*').eq('board_id', boardId).order('joined_at'),
    fetchActivity(boardId),
  ]);
  const b = unwrap<Board | null>(board as never);
  if (!b) throw new AppError('notfound', 'This board does not exist, or you do not have access to it.');
  return {
    board: b,
    tiers: unwrap<Tier[]>(tiers as never),
    friends: unwrap<Friend[]>(friends as never),
    members: unwrap<Member[]>(members as never),
    activity,
  };
}

export interface BoardQuota {
  friend_count: number;
  friend_limit: number;
  tier_count: number;
  tier_limit: number;
  storage_object_count: number;
  storage_bytes: number;
  storage_limit: number;
  rate_limit_per_minute: number;
}

/**
 * Reads the server-side caps and current usage for the browser pre-check. The
 * database remains authoritative; this only avoids uploading a batch that is
 * already known not to fit.
 */
export async function getBoardQuota(boardId: string): Promise<BoardQuota> {
  const quota = unwrap<BoardQuota | null>(
    (await supabase.rpc('get_board_quota', { p_board: boardId })) as never,
  );
  if (!quota) throw new AppError('unknown', 'Could not read this board’s limits.');
  return quota;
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
  id: string,
  patch: Partial<Pick<Board, 'name' | 'title' | 'description' | 'settings'>>,
  expectedVersion: number,
): Promise<Board> {
  const res = await supabase
    .from('boards')
    .update(patch)
    .eq('id', id)
    .eq('version', expectedVersion)
    .select()
    .maybeSingle();
  const row = unwrap<Board | null>(res as never);
  if (row) return row;

  // A lost response can make a retry look like a version conflict. Re-read and
  // treat our own committed values as success; otherwise report a real conflict.
  const current = unwrap<Board | null>(
    (await supabase.from('boards').select('*').eq('id', id).maybeSingle()) as never,
  );
  if (!current) throw new AppError('permission', 'You do not have permission to change this board.');
  if (matchesPatch(current, patch)) return current;
  throw new AppError(
    'conflict',
    'Someone else changed this board while you were editing. Your change was not saved — reopen settings to see the latest version.',
  );
}

export async function deleteBoard(id: string): Promise<void> {
  const res = await supabase.from('boards').delete().eq('id', id).select('id');
  const rows = unwrap<Array<{ id: string }>>(res as never);
  if (rows.length) return;
  // A retry after a committed delete sees zero rows. Only report a permission
  // error if the board is still visible to this user.
  const current = unwrap<{ id: string } | null>(
    (await supabase.from('boards').select('id').eq('id', id).maybeSingle()) as never,
  );
  if (current) throw new AppError('permission', 'Only the owner can delete a board.');
}

export async function duplicateBoard(sourceId: string, name: string, requestId: string) {
  const res = await supabase.rpc('duplicate_board', {
    p_source: sourceId, p_name: name, p_request_id: requestId,
  });
  return unwrap<Array<{ new_board: string; friend_id: string | null; source_path: string | null }>>(res as never);
}

// ------------------------------------------------------------------ tiers
export async function insertTier(
  t: Pick<Tier, 'board_id' | 'name' | 'label' | 'color' | 'position'>, requestId: string,
): Promise<Tier> {
  return unwrap<Tier>((await supabase.rpc('add_tier', {
    p_board: t.board_id,
    p_name: t.name,
    p_label: t.label,
    p_color: t.color,
    p_position: t.position,
    p_request_id: requestId,
  })) as never);
}

export async function updateTier(
  id: string, patch: Partial<Pick<Tier, 'name' | 'label' | 'color'>>, expectedVersion?: number,
): Promise<Tier> {
  let q = supabase.from('tiers').update(patch).eq('id', id);
  if (expectedVersion !== undefined) q = q.eq('version', expectedVersion);
  const row = unwrap<Tier | null>((await q.select().maybeSingle()) as never);
  if (row) return row;

  // A lost response can make a retry look like a version conflict. Re-read and
  // treat our own committed values as success.
  const current = unwrap<Tier | null>(
    (await supabase.from('tiers').select('*').eq('id', id).maybeSingle()) as never,
  );
  if (!current) throw new AppError('notfound', 'That tier no longer exists.');
  if (matchesPatch(current, patch)) return current;
  throw new AppError('conflict', 'Someone else changed this tier. Your edit was not applied.');
}

export async function deleteTier(id: string): Promise<void> {
  const rows = unwrap<Array<{ id: string }>>(
    (await supabase.from('tiers').delete().eq('id', id).select('id')) as never,
  );
  if (rows.length) return;
  const current = unwrap<{ id: string } | null>(
    (await supabase.from('tiers').select('id').eq('id', id).maybeSingle()) as never,
  );
  if (current) throw new AppError('permission', 'You do not have permission to delete this tier.');
}

export async function reorderTiers(
  boardId: string, order: string[], expectedOrder: string[], requestId: string,
): Promise<void> {
  unwrap<unknown>((await supabase.rpc('reorder_tiers', {
    p_board: boardId, p_order: order, p_expected_order: expectedOrder, p_request_id: requestId,
  })) as never);
}

// ---------------------------------------------------------------- friends
export async function addFriends(
  boardId: string,
  items: Array<{ name: string; image_path: string | null; position: number }>,
  requestId: string,
): Promise<Friend[]> {
  return unwrap<Friend[]>((await supabase.rpc('add_friends', {
    p_board: boardId, p_items: items, p_request_id: requestId,
  })) as never);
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
  if (row) return row;

  // A retry after a committed write carries the old expected version. If the
  // current row already holds our values, the write succeeded; don't report a
  // false conflict.
  const current = unwrap<Friend | null>(
    (await supabase.from('friends').select('*').eq('id', id).maybeSingle()) as never,
  );
  if (!current) throw new AppError('notfound', 'That friend no longer exists.');
  if (matchesPatch(current, patch)) return current;
  throw new AppError('conflict', 'Someone else changed this friend while you were editing. Reopen it to see the latest version.');
}

export async function deleteFriendRow(id: string): Promise<void> {
  const rows = unwrap<Array<{ id: string }>>(
    (await supabase.from('friends').delete().eq('id', id).select('id')) as never,
  );
  if (rows.length) return;
  const current = unwrap<{ id: string } | null>(
    (await supabase.from('friends').select('id').eq('id', id).maybeSingle()) as never,
  );
  if (current) {
    throw new AppError('notfound', 'That friend no longer exists, or you no longer have permission to remove them.');
  }
}

/**
 * Re-spaces one container (a tier, or Unranked when tierId is null) on the
 * server under row locks, so positions are computed from current data instead
 * of a possibly stale client snapshot. Returns the fresh rows.
 */
export async function respaceTier(
  boardId: string, tierId: string | null, requestId: string,
): Promise<Friend[]> {
  return unwrap<Friend[]>((await supabase.rpc('respace_tier', {
    p_board: boardId, p_tier: tierId, p_request_id: requestId,
  })) as never);
}

/** Reads the current image paths for duplicate-copy retry checks. */
export async function getFriendImagePaths(ids: string[]): Promise<Record<string, string | null>> {
  const unique = Array.from(new Set(ids.filter(Boolean)));
  const out: Record<string, string | null> = {};
  for (let i = 0; i < unique.length; i += 100) {
    const rows = unwrap<Array<{ id: string; image_path: string | null }>>(
      (await supabase.from('friends').select('id, image_path').in('id', unique.slice(i, i + 100))) as never,
    );
    for (const row of rows) out[row.id] = row.image_path;
  }
  return out;
}

/**
 * Queues files for the storage worker instead of deleting them in the browser.
 * Used for files that never became rows (failed uploads/copies); the worker
 * re-checks references before deleting, so an ambiguous retry is safe.
 */
export async function requestStorageCleanup(boardId: string, paths: string[]): Promise<void> {
  const unique = Array.from(new Set(paths.filter((p) => !!p)));
  for (let i = 0; i < unique.length; i += 100) {
    unwrap<unknown>(
      (await supabase.rpc('request_storage_cleanup', {
        p_board: boardId, p_paths: unique.slice(i, i + 100),
      })) as never,
    );
  }
}

export async function applyLayout(
  boardId: string,
  moves: LayoutMove[],
  action: string | null,
  meta: Record<string, unknown>,
  requestId: string,
): Promise<void> {
  unwrap<unknown>(
    (await supabase.rpc('apply_friend_layout', {
      p_board: boardId, p_moves: moves, p_action: action, p_meta: meta, p_request_id: requestId,
    })) as never,
  );
}

// ------------------------------------------------- invitations & members
export async function createInvitation(
  boardId: string, role: Role, hours: number, maxUses: number | null, label: string | null, requestId: string,
) {
  const res = await supabase.rpc('create_invitation', {
    p_board: boardId, p_role: role, p_expires_hours: hours, p_max_uses: maxUses,
    p_label: label, p_request_id: requestId,
  });
  const rows = unwrap<Array<{ id: string; token: string; expires_at: string }>>(res as never);
  if (!rows.length) throw new AppError('unknown', 'Could not create the invitation.');
  return rows[0];
}

export async function listInvitations(boardId: string): Promise<Invitation[]> {
  const res = await supabase
    .from('board_invitations')
    .select('id, board_id, role, label, expires_at, revoked_at, use_count, max_uses, created_at')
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

export async function transferOwnership(boardId: string, userId: string): Promise<void> {
  unwrap<unknown>((await supabase.rpc('transfer_ownership', { p_board: boardId, p_new_owner: userId })) as never);
}

export async function setMyDisplayName(boardId: string, name: string): Promise<void> {
  unwrap<unknown>((await supabase.rpc('set_my_display_name', { p_board: boardId, p_name: name })) as never);
}

// Test-only seam: the E2E suite runs against a production build but still needs
// to exercise the app's lost-response recovery. `scripts/e2e-server.mjs` sets
// VITE_E2E_HOOK=1 for the test build only; normal production builds omit this.
if (import.meta.env.VITE_E2E_HOOK === '1' && typeof window !== 'undefined') {
  (window as unknown as { __rankedApi?: Record<string, unknown> }).__rankedApi = {
    updateBoard,
    updateFriendRow,
  };
}
