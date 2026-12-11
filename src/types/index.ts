export type Role = 'owner' | 'editor' | 'viewer';

export interface Board {
  id: string;
  name: string;
  title: string;
  description: string;
  owner_id: string;
  settings: Record<string, unknown>;
  /** Optimistic-concurrency token; bumped only when visible board content changes. */
  version: number;
  created_at: string;
  updated_at: string;
}

export interface Tier {
  id: string;
  board_id: string;
  name: string;
  label: string;
  color: string;
  position: number;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface Friend {
  id: string;
  board_id: string;
  name: string;
  description: string;
  image_path: string | null;
  /** null = Unranked */
  tier_id: string | null;
  position: number;
  version: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface Member {
  id: string;
  board_id: string;
  user_id: string;
  role: Role;
  display_name: string;
  invitation_id: string | null;
  joined_at: string;
}

export interface Invitation {
  id: string;
  board_id: string;
  role: Role;
  label: string | null;
  expires_at: string;
  revoked_at: string | null;
  use_count: number;
  max_uses: number | null;
  created_at: string;
}

export interface Activity {
  id: number;
  board_id: string;
  actor_id: string | null;
  actor_name: string | null;
  action: string;
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface BoardBundle {
  board: Board;
  tiers: Tier[];
  friends: Friend[];
  members: Member[];
  activity: Activity[];
}

export type ConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'offline';
export type SaveState = 'saved' | 'saving' | 'error';
export type ViewMode = 'classic' | 'iceberg';

export interface PresenceUser {
  userId: string;
  name: string;
  color: string;
}

/** A position target that survives responsive reflow: an element plus a pixel offset. */
export type CursorAnchor =
  | { kind: 'friend'; id: string }
  | { kind: 'tier'; id: string };

/**
 * Broadcast payload for `event: 'cursor'`. Cosmetic and untrusted: display name and
 * color always come from `PresenceUser`, and `uid` is only an identity hint.
 */
export interface CursorMsg {
  v: 1;
  /** Per-tab session id. */
  sid: string;
  /** Auth user id; must match a current presence user before rendering. */
  uid: string;
  mode: ViewMode;
  /** Sender `Date.now()`, used to keep the latest cursor for a user. */
  ts: number;
  anchor?: CursorAnchor;
  /** Pixels from the anchor's top-left. */
  dx?: number;
  dy?: number;
  /** Normalized board-box fallback, 0..1. */
  x?: number;
  y?: number;
}

/** Position + mode sent by local pointer tracking; identity/timestamp are added by the transport. */
export type CursorInput = Pick<CursorMsg, 'mode' | 'anchor' | 'dx' | 'dy' | 'x' | 'y'>;

/** Broadcast payload for `event: 'drag'`. Cosmetic preview only; the move arrives via Postgres changes. */
export interface DragMsg {
  v: 1;
  sid: string;
  uid: string;
  phase: 'start' | 'over' | 'end' | 'cancel';
  friendId: string;
  /** 'c:<tierId>' | 'c:unranked' */
  container?: string;
}

/** Drag lifecycle sent locally; identity is added by the transport. */
export type DragInput = Pick<DragMsg, 'phase' | 'friendId' | 'container'>;

/** A cursor received from a peer, with the local receipt time used for expiry. */
export interface RemoteCursor extends CursorMsg {
  receivedAt: number;
}

/** A remote drag preview received from a peer, with the local receipt time used for expiry. */
export interface RemoteDrag extends DragMsg {
  receivedAt: number;
}

export interface LayoutMove {
  id: string;
  tier_id: string | null;
  position: number;
}

/** Container id used for the "Unranked" drop zone. Tier containers use `c:<tierId>`. */
export const UNRANKED_CONTAINER = 'c:unranked';
export const containerId = (tierId: string | null) => (tierId ? `c:${tierId}` : UNRANKED_CONTAINER);
export const isContainerId = (id: string) => id.startsWith('c:');
export const tierIdFromContainer = (id: string): string | null => (id === UNRANKED_CONTAINER ? null : id.slice(2));
