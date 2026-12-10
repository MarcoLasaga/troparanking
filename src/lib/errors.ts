export type ErrorCode =
  | 'network'
  | 'permission'
  | 'conflict'
  | 'notfound'
  | 'invalid'
  | 'invitation_invalid'
  | 'invitation_expired'
  | 'invitation_revoked'
  | 'invitation_exhausted'
  | 'limit'
  | 'unknown';

export class AppError extends Error {
  code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = 'AppError';
  }
}

interface PgLike {
  message?: string;
  code?: string;
  details?: string;
  status?: number;
  name?: string;
}

const FRIENDLY: Record<string, [ErrorCode, string]> = {
  invitation_invalid: ['invitation_invalid', 'This invitation link is not valid.'],
  invitation_expired: ['invitation_expired', 'This invitation link has expired. Ask the owner for a new one.'],
  invitation_revoked: ['invitation_revoked', 'This invitation link was revoked by the board owner.'],
  invitation_exhausted: ['invitation_exhausted', 'This invitation link has reached its join limit. Ask the owner for a new one.'],
  board_limit_reached: ['limit', 'You have reached the limit of 50 boards.'],
  friend_limit_reached: ['limit', 'This board already has the maximum of 500 friends. Remove someone before adding more.'],
  tier_limit_reached: ['limit', 'This board already has the maximum of 30 tiers. Delete a tier before adding another.'],
  storage_limit_reached: ['limit', 'This board has reached its 250 MB image limit. Remove some pictures before adding more.'],
  rate_limited: ['limit', 'Too many changes in a minute. Wait a moment and try again.'],
  too_many_invitations: ['limit', 'There are already 25 active invitation links. Revoke one first.'],
  tier_order_conflict: ['conflict', 'Someone else reordered the tiers. Refresh and try again.'],
  forbidden: ['permission', 'You do not have permission to do that.'],
  target_not_member: ['invalid', 'That person needs to be a member before they can own the board.'],
  invalid_target: ['invalid', 'Choose another member to own this board.'],
  owner_membership_missing: ['invalid', 'The board owner membership is missing. Refresh and try again.'],
  board_owner_invariant: ['invalid', 'The board must have exactly one owner. Refresh and try again.'],
  image_not_in_board: ['invalid', 'That image does not belong to this board.'],
  tier_not_in_board: ['invalid', 'That tier does not belong to this board.'],
};

export function toAppError(e: unknown): AppError {
  if (e instanceof AppError) return e;
  const err = (e ?? {}) as PgLike;
  const msg = (err.message ?? '').toString();

  for (const key of Object.keys(FRIENDLY)) {
    if (msg.includes(key)) {
      const [code, text] = FRIENDLY[key];
      return new AppError(code, text);
    }
  }
  if (err.code === '42501' || err.status === 403 || /row-level security|permission denied/i.test(msg)) {
    return new AppError('permission', 'You do not have permission to do that.');
  }
  if (err.code === 'PGRST116') return new AppError('notfound', 'That item no longer exists.');
  if (/failed to fetch|networkerror|network request failed|load failed|timeout|offline/i.test(msg) || err.name === 'TypeError') {
    return new AppError('network', 'Network problem. Check your connection and try again.');
  }
  if (err.code === '23514' || err.code === '22001') return new AppError('invalid', 'That value is not allowed.');
  return new AppError('unknown', msg || 'Something went wrong.');
}
