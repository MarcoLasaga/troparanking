import { useMemo } from 'react';
import { useBoard } from '@/hooks/BoardContext';
import { useEphemeral } from '@/hooks/ephemeralStore';
import { useAuth } from '@/hooks/useAuth';
import { UNRANKED_CONTAINER, type Friend, type PresenceUser, type RemoteDrag } from '@/types';

export interface RemoteDragPreview {
  drag: RemoteDrag;
  friend: Friend;
  /** Name and color always come from presence, never from the payload. */
  viewer: PresenceUser;
  /** A container that exists locally, or null when the sender has no valid target. */
  container: string | null;
}

/**
 * Resolve untrusted remote drag messages against the local board.
 *
 * A drag only renders when its `uid` belongs to an editor (or owner) in local
 * membership state and that same user is present. Unknown users, viewers,
 * deleted friends and containers that do not exist locally are dropped.
 */
export function useRemoteDragPreviews(): RemoteDragPreview[] {
  const { presence, state } = useBoard();
  const { remoteDrags } = useEphemeral();
  const { user } = useAuth();

  return useMemo(() => {
    const selfId = user?.id;
    const presenceById = new Map(presence.map((p) => [p.userId, p]));
    const editors = new Set(
      state.members.filter((m) => m.role === 'owner' || m.role === 'editor').map((m) => m.user_id),
    );

    return remoteDrags.flatMap((drag) => {
      if (drag.phase === 'end' || drag.phase === 'cancel') return [];
      if (drag.uid === selfId || !editors.has(drag.uid)) return [];
      const viewer = presenceById.get(drag.uid);
      if (!viewer) return [];
      const friend = state.friends[drag.friendId];
      if (!friend) return [];

      const container = drag.container
        && (drag.container === UNRANKED_CONTAINER || state.tiers.some((t) => `c:${t.id}` === drag.container))
        ? drag.container
        : null;

      return [{ drag, friend, viewer, container }];
    });
  }, [remoteDrags, presence, state.members, state.friends, state.tiers, user?.id]);
}
