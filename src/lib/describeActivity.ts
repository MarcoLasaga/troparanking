import type { Activity } from '@/types';

const s = (v: unknown, fallback = 'someone'): string => (typeof v === 'string' && v ? v : fallback);

export function describeActivity(a: Activity): { actor: string; text: string } {
  const m = a.metadata ?? {};
  const actor = a.actor_name ?? 'Someone';
  switch (a.action) {
    case 'board_created':
      return { actor, text: m.duplicated ? 'created this board from a copy' : 'created this board' };
    case 'friend_added':
      return { actor, text: `added ${s(m.name)}` };
    case 'friends_added': {
      const names = Array.isArray(m.names) ? (m.names as unknown[]).filter((n): n is string => typeof n === 'string') : [];
      const count = typeof m.count === 'number' ? m.count : names.length;
      const more = count - names.length;
      return { actor, text: `added ${count} friends${names.length ? ` (${names.join(', ')}${more > 0 ? ` and ${more} more` : ''})` : ''}` };
    }
    case 'friend_removed':
      return { actor, text: `removed ${s(m.name)}` };
    case 'friend_renamed':
      return { actor, text: `renamed ${s(m.from)} to ${s(m.to)}` };
    case 'friend_moved': {
      const to = s(m.to_tier, '');
      return { actor, text: to ? `moved ${s(m.name)} into ${to} tier` : `moved ${s(m.name)} back to Not ranked` };
    }
    case 'picture_replaced':
      return { actor, text: `replaced the picture of ${s(m.name)}` };
    case 'tier_added':
      return { actor, text: `added the ${s(m.name)} tier` };
    case 'tier_renamed':
      return { actor, text: `renamed tier ${s(m.from)} to ${s(m.to)}` };
    case 'tier_recolored':
      return { actor, text: `changed the colour of the ${s(m.name)} tier` };
    case 'tier_deleted':
      return { actor, text: `deleted the ${s(m.name)} tier` };
    case 'tiers_reordered':
      return { actor, text: 'reordered the tiers' };
    case 'title_changed':
      return { actor, text: `changed the title to "${s(m.to)}"` };
    case 'board_renamed':
      return { actor, text: `renamed the board to "${s(m.to)}"` };
    case 'rankings_randomized':
      return { actor, text: 'randomized the unranked friends' };
    case 'rankings_cleared':
      return { actor, text: 'cleared all rankings' };
    case 'rankings_restored':
      return { actor, text: 'restored an earlier arrangement' };
    case 'member_joined':
      return { actor: s(m.name, actor), text: `joined as ${s(m.role, 'member')}` };
    case 'member_role_changed':
      return { actor, text: `made ${s(m.name)} a ${s(m.role, 'member')}` };
    case 'member_removed':
      return { actor, text: m.self ? 'left the board' : `removed ${s(m.name)} from the board` };
    case 'invitation_revoked':
      return { actor, text: 'revoked an invitation link' };
    default:
      return { actor, text: a.action.replace(/_/g, ' ') };
  }
}
