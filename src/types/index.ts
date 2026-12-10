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
