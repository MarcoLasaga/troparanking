import { memo } from 'react';
import { motion } from 'framer-motion';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import type { Friend } from '@/types';
import { useBoard } from '@/hooks/BoardContext';
import { FriendImage } from './FriendImage';
import { dragState } from './dragState';

export type CardSize = 'md' | 'sm' | 'xs';

const widths: Record<CardSize, string> = {
  md: 'w-[76px] sm:w-[92px]',
  sm: 'w-[64px] sm:w-[74px]',
  xs: 'w-9',
};

/** Purely visual card, shared by the sortable card and the drag overlay. */
export function FriendCardFace({ friend, size = 'md', ink }: { friend: Friend; size?: CardSize; ink?: string }) {
  if (size === 'xs') {
    return (
      <div className="h-9 w-9 overflow-hidden rounded-full ring-2 ring-white/70" title={friend.name}>
        <FriendImage friend={friend} />
      </div>
    );
  }
  return (
    <div className={widths[size]}>
      <div className="aspect-[4/5] overflow-hidden rounded-md bg-sunken shadow-card ring-1 ring-black/10">
        <FriendImage friend={friend} />
      </div>
      <p
        className="mt-1.5 truncate text-center text-[11px] font-medium leading-tight sm:text-xs"
        style={ink ? { color: ink } : undefined}
        title={friend.name}
      >
        {friend.name}
      </p>
    </div>
  );
}

interface Props {
  friend: Friend;
  size?: CardSize;
  ink?: string;
  onOpen: (id: string) => void;
}

export const FriendCard = memo(function FriendCard({ friend, size = 'md', ink, onOpen }: Props) {
  const { canEdit } = useBoard();
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: friend.id,
    disabled: !canEdit,
    animateLayoutChanges: () => false,
  });

  // dnd-kit marks a disabled sortable as aria-disabled, but a read-only card
  // is still a working control: it opens the read-only friend dialog.
  return (
    <motion.div layout="position" transition={{ duration: 0.2, ease: 'easeOut' }} className="shrink-0">
      <div
        ref={setNodeRef}
        data-friend-id={friend.id}
        style={{ transform: CSS.Translate.toString(transform), transition }}
        {...attributes}
        {...listeners}
        aria-disabled={undefined}
        aria-label={`${friend.name}. Press E to edit${canEdit ? ', Space to pick up and move' : ''}.`}
        onClick={() => {
          if (Date.now() - dragState.lastEnd < 300) return;
          onOpen(friend.id);
        }}
        onKeyDown={(e) => {
          if (e.key === 'e' || e.key === 'E') { e.preventDefault(); onOpen(friend.id); return; }
          listeners?.onKeyDown?.(e);
        }}
        className={`group relative select-none rounded-md outline-none transition-transform duration-150 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface ${
          canEdit ? 'cursor-grab active:cursor-grabbing' : 'cursor-pointer'
        } ${isDragging ? 'opacity-30' : 'hover:-translate-y-0.5'}`}
      >
        <FriendCardFace friend={friend} size={size} ink={ink} />
      </div>
    </motion.div>
  );
});
