import type { Activity, Board, BoardBundle, Friend, Member, Tier } from '@/types';

export interface BoardState {
  status: 'loading' | 'ready' | 'error';
  error: string | null;
  errorKind: 'notfound' | 'other' | null;
  board: Board | null;
  tiers: Tier[];
  friends: Record<string, Friend>;
  members: Member[];
  activity: Activity[];
}

export const initialBoardState: BoardState = {
  status: 'loading', error: null, errorKind: null, board: null, tiers: [], friends: {}, members: [], activity: [],
};

export type BoardAction =
  | { type: 'reset' }
  | { type: 'loaded'; bundle: BoardBundle }
  | { type: 'failed'; message: string; kind: 'notfound' | 'other' }
  | { type: 'board'; board: Board }
  | { type: 'tier'; tier: Tier; force?: boolean }
  | { type: 'tierRemoved'; id: string }
  | { type: 'friend'; friend: Friend; force?: boolean }
  | { type: 'friends'; friends: Friend[]; force?: boolean }
  | { type: 'friendRemoved'; id: string }
  | { type: 'member'; member: Member }
  | { type: 'memberRemoved'; id: string }
  | { type: 'activity'; item: Activity }
  | { type: 'activityPage'; items: Activity[] };

const ts = (iso: string | undefined) => (iso ? Date.parse(iso) : 0);
const byPosition = (a: Tier, b: Tier) => a.position - b.position || a.created_at.localeCompare(b.created_at);

/**
 * Server rows only replace local rows when they are not older (last-writer-wins by
 * server timestamp). Optimistic local changes are applied with force=true.
 */
function acceptRow(incoming: { updated_at: string }, existing: { updated_at: string } | undefined, force?: boolean) {
  return force || !existing || ts(incoming.updated_at) >= ts(existing.updated_at);
}

export function boardReducer(state: BoardState, a: BoardAction): BoardState {
  switch (a.type) {
    case 'reset':
      return initialBoardState;
    case 'loaded': {
      const friends: Record<string, Friend> = {};
      a.bundle.friends.forEach((f) => (friends[f.id] = f));
      return {
        status: 'ready', error: null, errorKind: null,
        board: a.bundle.board,
        tiers: [...a.bundle.tiers].sort(byPosition),
        friends,
        members: a.bundle.members,
        activity: a.bundle.activity,
      };
    }
    case 'failed':
      return { ...state, status: 'error', error: a.message, errorKind: a.kind };
    case 'board':
      return state.board && ts(a.board.updated_at) < ts(state.board.updated_at) ? state : { ...state, board: a.board };
    case 'tier': {
      const existing = state.tiers.find((t) => t.id === a.tier.id);
      if (!acceptRow(a.tier, existing, a.force)) return state;
      const next = existing ? state.tiers.map((t) => (t.id === a.tier.id ? a.tier : t)) : [...state.tiers, a.tier];
      return { ...state, tiers: next.sort(byPosition) };
    }
    case 'tierRemoved':
      return state.tiers.some((t) => t.id === a.id) ? { ...state, tiers: state.tiers.filter((t) => t.id !== a.id) } : state;
    case 'friend': {
      if (!acceptRow(a.friend, state.friends[a.friend.id], a.force)) return state;
      return { ...state, friends: { ...state.friends, [a.friend.id]: a.friend } };
    }
    case 'friends': {
      const next = { ...state.friends };
      for (const f of a.friends) if (acceptRow(f, next[f.id], a.force)) next[f.id] = f;
      return { ...state, friends: next };
    }
    case 'friendRemoved': {
      if (!state.friends[a.id]) return state;
      const next = { ...state.friends };
      delete next[a.id];
      return { ...state, friends: next };
    }
    case 'member': {
      const exists = state.members.some((m) => m.id === a.member.id);
      return {
        ...state,
        members: exists ? state.members.map((m) => (m.id === a.member.id ? a.member : m)) : [...state.members, a.member],
      };
    }
    case 'memberRemoved':
      return { ...state, members: state.members.filter((m) => m.id !== a.id) };
    case 'activity': {
      if (state.activity.some((x) => x.id === a.item.id)) return state;
      return { ...state, activity: [a.item, ...state.activity].sort((x, y) => y.id - x.id) };
    }
    case 'activityPage': {
      const seen = new Set(state.activity.map((x) => x.id));
      const fresh = a.items.filter((x) => !seen.has(x.id));
      if (!fresh.length) return state;
      return { ...state, activity: [...state.activity, ...fresh].sort((x, y) => y.id - x.id) };
    }
    default:
      return state;
  }
}
