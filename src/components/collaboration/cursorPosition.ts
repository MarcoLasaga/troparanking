import type { RemoteCursor } from '@/types';

export const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

/**
 * Resolve a remote cursor to a point inside the surface.
 *
 * Anchors are preferred because they survive responsive reflow. A missing or
 * zero-sized anchor falls back to the sender's normalized board coordinates; if
 * neither can be resolved the cursor is dropped rather than guessed.
 */
export function cursorPoint(
  cursor: RemoteCursor,
  surface: HTMLElement,
  surfaceRect: DOMRect,
): { x: number; y: number } | null {
  if (cursor.anchor) {
    const attribute = cursor.anchor.kind === 'friend' ? 'data-friend-id' : 'data-tier-id';
    const node = surface.querySelector<HTMLElement>(`[${attribute}="${CSS.escape(cursor.anchor.id)}"]`);
    if (node) {
      const rect = node.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        return {
          x: rect.left - surfaceRect.left + (cursor.dx ?? 0),
          y: rect.top - surfaceRect.top + (cursor.dy ?? 0),
        };
      }
    }
  }
  if (typeof cursor.x === 'number' && typeof cursor.y === 'number') {
    return { x: cursor.x * surfaceRect.width, y: cursor.y * surfaceRect.height };
  }
  return null;
}
