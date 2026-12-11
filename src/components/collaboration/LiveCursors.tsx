import { useEffect, useReducer, type RefObject } from 'react';
import { useBoard } from '@/hooks/BoardContext';
import { useAuth } from '@/hooks/useAuth';
import { useMedia } from '@/hooks/useMedia';
import { inkFor } from '@/lib/colors';
import type { RemoteCursor, ViewMode } from '@/types';

interface Props {
  /** The board surface the overlay covers; also the coordinate-space origin. */
  surfaceRef: RefObject<HTMLElement>;
  mode: ViewMode;
}

/**
 * Resolve a remote cursor to a point inside the surface.
 *
 * Anchors are preferred because they survive responsive reflow. A missing or
 * zero-sized anchor falls back to the sender's normalized board coordinates; if
 * neither can be resolved the cursor is dropped rather than guessed.
 */
function pointFor(cursor: RemoteCursor, surface: HTMLElement, surfaceRect: DOMRect): { x: number; y: number } | null {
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

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

/**
 * Inert layer that draws one colored pointer + name pill per remote member.
 *
 * Only rendered on connected desktop clients; the payload carries no identity,
 * so name and color always come from presence. Cursors in the other view mode
 * are hidden, and the local user never sees their own pointer (including a
 * second tab, which shares the same user id).
 */
export function LiveCursors({ surfaceRef, mode }: Props) {
  const { connection, cursors, presence } = useBoard();
  const { user } = useAuth();
  const desktop = useMedia('(min-width: 768px)');
  const [, bumpLayout] = useReducer((n: number) => n + 1, 0);
  const visible = connection === 'connected' && desktop;

  // Anchor rects are viewport-relative, so scroll, resize and responsive reflow
  // all shift the resolved point. Repaint at most once per frame.
  useEffect(() => {
    if (!visible || !surfaceRef.current) return;
    const surface = surfaceRef.current;
    let frame = 0;
    const bump = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        bumpLayout();
      });
    };
    window.addEventListener('scroll', bump, { capture: true, passive: true });
    window.addEventListener('resize', bump);
    const observer = new ResizeObserver(bump);
    observer.observe(surface);
    bump();
    return () => {
      if (frame) cancelAnimationFrame(frame);
      window.removeEventListener('scroll', bump, { capture: true });
      window.removeEventListener('resize', bump);
      observer.disconnect();
    };
  }, [visible, surfaceRef]);

  if (!visible) return null;

  const surface = surfaceRef.current;
  const surfaceRect = surface?.getBoundingClientRect();
  const selfId = user?.id;
  const presenceById = new Map(presence.map((p) => [p.userId, p]));
  const rendered = surface && surfaceRect
    ? cursors.flatMap((cursor) => {
      if (cursor.uid === selfId || cursor.mode !== mode) return [];
      const viewer = presenceById.get(cursor.uid);
      if (!viewer) return [];
      const point = pointFor(cursor, surface, surfaceRect);
      if (!point) return [];
      return [{
        cursor,
        viewer,
        x: clamp(point.x, 0, surfaceRect.width),
        y: clamp(point.y, 0, surfaceRect.height),
      }];
    })
    : [];

  return (
    <div
      className="pointer-events-none absolute inset-0 z-30 overflow-hidden"
      aria-hidden="true"
      data-export-hide
      data-testid="live-cursors"
    >
      {rendered.map(({ cursor, viewer, x, y }) => (
        <div
          key={cursor.uid}
          data-testid="live-cursor"
          data-uid={cursor.uid}
          className="absolute left-0 top-0 will-change-transform"
          style={{ transform: `translate3d(${x}px, ${y}px, 0)`, transition: 'transform 120ms linear' }}
        >
          <svg width="18" height="22" viewBox="0 0 18 22" fill="none" aria-hidden="true">
            <path
              d="M1.5 1.2 16.4 12.3l-7.1 1.2-3.2 6.3z"
              fill={viewer.color}
              stroke="#fff"
              strokeWidth="1.2"
              strokeLinejoin="round"
            />
          </svg>
          <span
            className="absolute left-3 top-4 max-w-[180px] truncate whitespace-nowrap rounded-md px-1.5 py-0.5 text-[11px] font-semibold leading-none shadow-sm"
            style={{ backgroundColor: viewer.color, color: inkFor(viewer.color) }}
          >
            {viewer.name}
          </span>
        </div>
      ))}
    </div>
  );
}
