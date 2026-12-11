import { useEffect, type RefObject } from 'react';
import { isLiveCollaborationEnabled } from '@/lib/liveCollaboration';
import { useBoard } from './BoardContext';
import { useMedia } from './useMedia';
import type { CursorAnchor, ViewMode } from '@/types';

/** ≈ 8 Hz, under the client's 10 events/s Realtime budget. */
const MIN_INTERVAL_MS = 120;

interface Options {
  /** Element that defines the shared coordinate space for both view modes. */
  surfaceRef: RefObject<HTMLElement>;
  mode: ViewMode;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

/** Prefer the semantic element under the pointer so the cursor survives reflow. */
function anchorAt(x: number, y: number, surface: HTMLElement): { anchor: CursorAnchor; dx: number; dy: number } | null {
  const hit = document.elementFromPoint(x, y);
  if (!hit || !surface.contains(hit)) return null;
  const friendNode = hit.closest<HTMLElement>('[data-friend-id]');
  const tierNode = friendNode ? null : hit.closest<HTMLElement>('[data-tier-id]');
  const node = friendNode ?? tierNode;
  const id = node?.dataset.friendId ?? node?.dataset.tierId;
  if (!node || !id) return null;
  const rect = node.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  return {
    anchor: { kind: friendNode ? 'friend' : 'tier', id },
    dx: Math.round(x - rect.left),
    dy: Math.round(y - rect.top),
  };
}

/**
 * Sends this client's pointer position to the board channel.
 *
 * Moves are coalesced with `requestAnimationFrame` and sent at most once every
 * 120 ms. A pointer over a card or tier sends an anchor + offset; anywhere else
 * falls back to normalized surface coordinates. Viewers may broadcast: watching
 * is a viewer feature, and only drag broadcasts are editor-only.
 */
export function useCursorBroadcast({ surfaceRef, mode }: Options) {
  const { role, sendCursor } = useBoard();
  // Touch movement is not a cursor: phones neither render nor broadcast pointers.
  const desktop = useMedia('(min-width: 768px)');

  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface || !role || !desktop || !isLiveCollaborationEnabled()) return;

    let frame = 0;
    let timer = 0;
    let lastSent = 0;
    let pending: { x: number; y: number } | null = null;

    const emit = () => {
      frame = 0;
      const point = pending;
      pending = null;
      if (!point) return;
      // The transport also pauses, but do not even build a payload while hidden/offline.
      if (document.hidden || !navigator.onLine) return;
      const rect = surface.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      lastSent = performance.now();
      const anchored = anchorAt(point.x, point.y, surface);
      if (anchored) {
        sendCursor({ mode, ...anchored });
        return;
      }
      sendCursor({
        mode,
        x: clamp01((point.x - rect.left) / rect.width),
        y: clamp01((point.y - rect.top) / rect.height),
      });
    };

    const schedule = () => {
      if (!pending || frame || timer) return;
      const wait = Math.max(0, MIN_INTERVAL_MS - (performance.now() - lastSent));
      timer = window.setTimeout(() => {
        timer = 0;
        frame = requestAnimationFrame(emit);
      }, wait);
    };

    const onPointerMove = (event: PointerEvent) => {
      if (document.hidden || !navigator.onLine) return;
      pending = { x: event.clientX, y: event.clientY };
      schedule();
    };

    surface.addEventListener('pointermove', onPointerMove, { passive: true });
    return () => {
      surface.removeEventListener('pointermove', onPointerMove);
      if (frame) cancelAnimationFrame(frame);
      if (timer) window.clearTimeout(timer);
    };
  }, [desktop, mode, role, sendCursor, surfaceRef]);
}
