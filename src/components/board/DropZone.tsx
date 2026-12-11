import type { CSSProperties, ReactNode } from 'react';
import { useDroppable } from '@dnd-kit/core';
import { SortableContext, rectSortingStrategy } from '@dnd-kit/sortable';
import { useBoard } from '@/hooks/BoardContext';
import { useRemoteDragPreviews } from '@/components/collaboration/useRemoteDragPreviews';
import { useDndUi } from './BoardDnd';

interface Props {
  id: string;
  itemIds: string[];
  className?: string;
  style?: CSSProperties;
  hint?: string;
  children: ReactNode;
}

export function DropZone({ id, itemIds, className = '', style, hint = 'Drop friends here', children }: Props) {
  const { canEdit } = useBoard();
  const { setNodeRef } = useDroppable({ id, disabled: !canEdit });
  const { activeId, overContainer } = useDndUi();
  const remote = useRemoteDragPreviews().find((preview) => preview.container === id);
  const highlight = !!activeId && overContainer === id;

  return (
    <SortableContext id={id} items={itemIds} strategy={rectSortingStrategy}>
      <div
        ref={setNodeRef}
        style={style}
        data-container={id}
        className={`dropzone relative transition-colors ${highlight ? 'outline outline-2 -outline-offset-2 outline-accent/70' : ''} ${className}`}
      >
        {children}
        {itemIds.length === 0 && canEdit && (
          <span data-export-hide className="pointer-events-none m-auto select-none text-xs opacity-60">{hint}</span>
        )}
        {remote && (
          <span
            data-testid="remote-drag-target"
            data-uid={remote.drag.uid}
            data-container={id}
            aria-hidden="true"
            data-export-hide
            className="pointer-events-none absolute inset-0 z-10 rounded-[inherit] border-2 border-dashed"
            style={{ borderColor: remote.viewer.color }}
          />
        )}
      </div>
    </SortableContext>
  );
}
