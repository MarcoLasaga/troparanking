import { useEffect, useReducer, type RefObject } from 'react';
import { FriendCardFace } from '@/components/board/FriendCard';
import { useBoard } from '@/hooks/BoardContext';
import { useEphemeral } from '@/hooks/ephemeralStore';
import { useMedia } from '@/hooks/useMedia';
import { inkFor } from '@/lib/colors';
import { clamp, cursorPoint } from './cursorPosition';
import { useRemoteDragPreviews } from './useRemoteDragPreviews';

interface Props {
  /** The board surface the overlay covers; also the coordinate-space origin. */
  surfaceRef: RefObject<HTMLElement>;
}

/** The ghost sits just down/right of the pointer so it does not cover it. */
const GHOST_GAP = 14;
const EDGE = 8;
/** `FriendCardFace size="sm"` is 74 px wide from the sm breakpoint up. */
const GHOST_WIDTH = 74;
/** Name pill + 4:5 portrait + card label, with a little headroom. */
const GHOST_HEIGHT = 140;

/** Place the ghost beside the pointer, flipping to the other side near an edge. */
function ghostPoint(px: number, py: number, surfaceWidth: number, surfaceHeight: number): { x: number; y: number } {
  const maxX = Math.max(EDGE, surfaceWidth - GHOST_WIDTH - EDGE);
  const maxY = Math.max(EDGE, surfaceHeight - GHOST_HEIGHT - EDGE);
  let x = px + GHOST_GAP;
  if (x > maxX) x = px - GHOST_GAP - GHOST_WIDTH;
  let y = py + GHOST_GAP;
  if (y > maxY) y = py - GHOST_GAP - GHOST_HEIGHT;
  return { x: clamp(x, EDGE, maxX), y: clamp(y, EDGE, maxY) };
}

/**
 * Read-only preview of cards other editors are dragging.
 *
 * The moved card gets an actor-colored ring and name chip, the target container
 * is highlighted by `DropZone`, and a ghost card follows the sender's latest
 * cursor (or the original card rect until the first cursor frame arrives). The
 * real move still arrives exclusively through the Postgres change path, so this
 * layer never touches local state, optimistic updates, or undo/redo.
 */
export function RemoteDragLayer({ surfaceRef }: Props) {
  const { connection } = useBoard();
  const { cursors } = useEphemeral();
  const previews = useRemoteDragPreviews();
  const desktop = useMedia('(min-width: 768px)');
  const [, bumpLayout] = useReducer((n: number) => n + 1, 0);
  const visible = connection === 'connected' && previews.length > 0;

  // Cursor anchors and card rects are viewport-relative; scrolling, resizing or
  // responsive reflow all move them. Repaint at most once per frame.
  useEffect(() => {
    if (!visible || !desktop || !surfaceRef.current) return;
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
  }, [visible, desktop, surfaceRef]);

  if (!visible) return null;

  // Phones have no pointer to follow and the cards scroll horizontally, so the
  // ghost/ring geometry would be meaningless. Keep a single, cheap status chip.
  if (!desktop) {
    const first = previews[0];
    if (!first) return null;
    return (
      <div
        className="pointer-events-none absolute inset-x-3 top-3 z-40 flex justify-center"
        aria-hidden="true"
        data-export-hide
        data-testid="remote-drag-mobile"
      >
        <span
          data-testid="remote-drag-mobile-chip"
          data-uid={first.drag.uid}
          className="max-w-full truncate whitespace-nowrap rounded-md px-2 py-1 text-[11px] font-semibold leading-none shadow-md"
          style={{ backgroundColor: first.viewer.color, color: inkFor(first.viewer.color) }}
        >
          {first.viewer.name} is moving {first.friend.name}
        </span>
      </div>
    );
  }

  const surface = surfaceRef.current;
  const surfaceRect = surface?.getBoundingClientRect();
  if (!surface || !surfaceRect) return null;
  const cursorByUid = new Map(cursors.map((c) => [c.uid, c]));

  return (
    <div
      className="pointer-events-none absolute inset-0 z-40 overflow-hidden"
      aria-hidden="true"
      data-export-hide
      data-testid="remote-drag-layer"
    >
      {previews.map(({ drag, friend, viewer }) => {
        const cursor = cursorByUid.get(drag.uid);
        const card = surface.querySelector<HTMLElement>(`[data-friend-id="${CSS.escape(friend.id)}"]`);
        const cardRect = card?.getBoundingClientRect();
        const hasCard = !!cardRect && cardRect.width > 0 && cardRect.height > 0;
        const cardX = cardRect ? cardRect.left - surfaceRect.left : 0;
        const cardY = cardRect ? cardRect.top - surfaceRect.top : 0;

        const point = cursor ? cursorPoint(cursor, surface, surfaceRect) : null;
        const origin = point ?? (hasCard ? { x: cardX, y: cardY } : null);
        const ghost = origin ? ghostPoint(origin.x, origin.y, surfaceRect.width, surfaceRect.height) : null;
        const chipTop = cardY >= 26 ? cardY - 24 : cardY + 4;

        return (
          <div key={drag.uid}>
            {hasCard && (
              <div
                className="absolute rounded-lg"
                data-testid="remote-drag"
                data-uid={drag.uid}
                data-friend-id={friend.id}
                style={{
                  left: cardX - 3,
                  top: cardY - 3,
                  width: cardRect.width + 6,
                  height: cardRect.height + 6,
                  boxShadow: `0 0 0 2px ${viewer.color}`,
                }}
              />
            )}
            {hasCard && (
              <span
                data-testid="remote-drag-chip"
                data-uid={drag.uid}
                className="absolute max-w-[180px] truncate whitespace-nowrap rounded-md px-1.5 py-0.5 text-[11px] font-semibold leading-none shadow-sm"
                style={{
                  left: clamp(cardX - 3, 0, Math.max(0, surfaceRect.width - 180)),
                  top: clamp(chipTop, 0, Math.max(0, surfaceRect.height - 18)),
                  backgroundColor: viewer.color,
                  color: inkFor(viewer.color),
                }}
              >
                {viewer.name} is moving this
              </span>
            )}
            {ghost && (
              <div
                data-testid="remote-drag-ghost"
                data-uid={drag.uid}
                className="absolute left-0 top-0 opacity-90 will-change-transform"
                style={{
                  width: GHOST_WIDTH,
                  transform: `translate3d(${ghost.x}px, ${ghost.y}px, 0)`,
                  transition: 'transform 120ms linear',
                }}
              >
                <div className="rotate-2 drop-shadow-xl">
                  <span
                    className="mb-1 flex max-w-full items-center truncate whitespace-nowrap rounded-md px-1.5 py-0.5 text-[11px] font-semibold leading-none shadow-sm"
                    style={{ backgroundColor: viewer.color, color: inkFor(viewer.color) }}
                  >
                    {viewer.name}
                  </span>
                  <div className="rounded-md outline outline-2 outline-offset-2" style={{ outlineColor: viewer.color }}>
                    <FriendCardFace friend={friend} size="sm" ink="rgb(var(--fg))" />
                  </div>
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
