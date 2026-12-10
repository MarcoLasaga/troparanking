import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import {
  DndContext, DragOverlay, KeyboardSensor, MouseSensor, TouchSensor, pointerWithin, rectIntersection, closestCenter,
  useSensor, useSensors,
  type CollisionDetection, type DragEndEvent, type DragOverEvent, type DragStartEvent,
} from '@dnd-kit/core';
import { sortableKeyboardCoordinates } from '@dnd-kit/sortable';
import { useBoard } from '@/hooks/BoardContext';
import { containerId, isContainerId, tierIdFromContainer } from '@/types';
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
  const { canEdit, state, actions } = useBoard();
  const [activeId, setActiveId] = useState<string | null>(null);
  const [overContainer, setOverContainer] = useState<string | null>(null);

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

  const onDragStart = (e: DragStartEvent) => setActiveId(String(e.active.id));
  const onDragOver = (e: DragOverEvent) => setOverContainer(e.over ? containerOf(String(e.over.id)) : null);
  const onDragCancel = () => { setActiveId(null); setOverContainer(null); dragState.lastEnd = Date.now(); };

  const onDragEnd = (e: DragEndEvent) => {
    setActiveId(null);
    setOverContainer(null);
    dragState.lastEnd = Date.now();
    const { active, over } = e;
    if (!over || !canEdit) return;
    const friendId = String(active.id);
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
