import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  DndContext, DragOverlay, KeyboardSensor, MouseSensor, TouchSensor, pointerWithin, rectIntersection, closestCenter,
  useSensor, useSensors,
  type CollisionDetection, type DragCancelEvent, type DragEndEvent, type DragOverEvent, type DragStartEvent,
} from '@dnd-kit/core';
import { sortableKeyboardCoordinates } from '@dnd-kit/sortable';
import { useBoard } from '@/hooks/BoardContext';
import { containerId, isContainerId, tierIdFromContainer, type DragInput } from '@/types';
import { FriendCardFace, type CardSize } from './FriendCard';
import { dragState } from './dragState';

interface DndUi { activeId: string | null; overContainer: string | null; }
const UiCtx = createContext<DndUi>({ activeId: null, overContainer: null });
export const useDndUi = () => useContext(UiCtx);

/** Prefer a card under the pointer (precise insertion point); fall back to the container. */
const collision: CollisionDetection = (args) => {
  const within = pointerWithin(args);
  if (within.length) {
    const cards = within.filter((c) => !isContainerId(String(c.id)));
    return cards.length ? [cards[0]] : within;
  }
  const rect = rectIntersection(args);
  return rect.length ? rect : closestCenter(args);
};

export function BoardDnd({ children, overlaySize = 'md' }: { children: ReactNode; overlaySize?: CardSize }) {
  const { canEdit, state, actions, sendDrag } = useBoard();
  const [activeId, setActiveId] = useState<string | null>(null);
  const [overContainer, setOverContainer] = useState<string | null>(null);
  const overFrame = useRef(0);
  const pendingOver = useRef<DragInput | null>(null);

  const cancelQueuedOver = useCallback(() => {
    if (overFrame.current) cancelAnimationFrame(overFrame.current);
    overFrame.current = 0;
    pendingOver.current = null;
  }, []);

  useEffect(() => cancelQueuedOver, [cancelQueuedOver]);

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const containerOf = useCallback((overId: string): string => {
    if (isContainerId(overId)) return overId;
    const f = state.friends[overId];
    return containerId(f ? f.tier_id : null);
  }, [state.friends]);

  /** Keep only the latest target and publish at most once per animation frame. */
  const queueOver = useCallback((friendId: string, container: string | null) => {
    pendingOver.current = { phase: 'over', friendId, container: container ?? undefined };
    if (overFrame.current) return;
    overFrame.current = requestAnimationFrame(() => {
      overFrame.current = 0;
      const message = pendingOver.current;
      pendingOver.current = null;
      if (message) sendDrag(message);
    });
  }, [sendDrag]);

  const onDragStart = (e: DragStartEvent) => {
    const friendId = String(e.active.id);
    setActiveId(friendId);
    setOverContainer(null);
    cancelQueuedOver();
    if (!canEdit) return;
    const friend = state.friends[friendId];
    sendDrag({
      phase: 'start',
      friendId,
      container: friend ? containerId(friend.tier_id) : undefined,
    });
  };

  const onDragOver = (e: DragOverEvent) => {
    const container = e.over ? containerOf(String(e.over.id)) : null;
    setOverContainer(container);
    if (canEdit) queueOver(String(e.active.id), container);
  };

  const onDragCancel = (e: DragCancelEvent) => {
    const friendId = String(e.active.id);
    setActiveId(null);
    setOverContainer(null);
    dragState.lastEnd = Date.now();
    cancelQueuedOver();
    if (canEdit) sendDrag({ phase: 'cancel', friendId });
  };

  const onDragEnd = (e: DragEndEvent) => {
    const friendId = String(e.active.id);
    setActiveId(null);
    setOverContainer(null);
    dragState.lastEnd = Date.now();
    cancelQueuedOver();
    if (canEdit) sendDrag({ phase: 'end', friendId });
    const { active, over } = e;
    if (!over || !canEdit) return;
    const overId = String(over.id);
    if (overId === friendId) return;

    if (isContainerId(overId)) {
      void actions.placeFriend(friendId, tierIdFromContainer(overId), Number.MAX_SAFE_INTEGER);
      return;
    }
    const target = state.friends[overId];
    if (!target) return;
    const tierId = target.tier_id;
    const siblings = Object.values(state.friends)
      .filter((f) => f.tier_id === tierId && f.id !== friendId)
      .sort((a, b) => a.position - b.position || a.created_at.localeCompare(b.created_at));
    const overIndex = siblings.findIndex((f) => f.id === overId);
    const moved = active.rect.current.translated;
    const after = !!moved && moved.left + moved.width / 2 > over.rect.left + over.rect.width / 2;
    void actions.placeFriend(friendId, tierId, overIndex + (after ? 1 : 0));
  };

  const activeFriend = activeId ? state.friends[activeId] : null;
  const ui = useMemo(() => ({ activeId, overContainer }), [activeId, overContainer]);

  return (
    <UiCtx.Provider value={ui}>
      <DndContext
        sensors={sensors}
        collisionDetection={collision}
        onDragStart={onDragStart}
        onDragOver={onDragOver}
        onDragEnd={onDragEnd}
        onDragCancel={onDragCancel}
      >
        {children}
        <DragOverlay dropAnimation={null} zIndex={60}>
          {activeFriend ? (
            <div className="rotate-2 scale-105 cursor-grabbing drop-shadow-xl">
              <FriendCardFace friend={activeFriend} size={overlaySize} ink="#171717" />
            </div>
          ) : null}
        </DragOverlay>
      </DndContext>
    </UiCtx.Provider>
  );
}
