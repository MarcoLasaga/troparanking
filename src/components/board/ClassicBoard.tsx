import type { RefObject } from 'react';
import { Inbox, Plus } from 'lucide-react';
import { useBoard } from '@/hooks/BoardContext';
import { UNRANKED_CONTAINER } from '@/types';
import { BoardDnd } from './BoardDnd';
import { DropZone } from './DropZone';
import { FriendCard } from './FriendCard';
import { TierRow } from './TierRow';
import { ExportTitle } from './BoardHeader';

interface Props {
  exportRef: RefObject<HTMLDivElement>;
  onEditTier: (tierId: string) => void;
  onAddTier: () => void;
  onOpenFriend: (id: string) => void;
}

export function ClassicBoard({ exportRef, onEditTier, onAddTier, onOpenFriend }: Props) {
  const { tiers, friendsByTier, canEdit } = useBoard();
  const unranked = friendsByTier.get(null) ?? [];

  return (
    <BoardDnd overlaySize="md">
      <div className="space-y-2.5">
        <div ref={exportRef} className="space-y-2.5 bg-bg">
          <ExportTitle />
          {tiers.map((t) => (
            <TierRow key={t.id} tier={t} onEdit={onEditTier} onOpenFriend={onOpenFriend} />
          ))}
        </div>

        {canEdit && (
          <button
            type="button"
            onClick={onAddTier}
            className="flex h-11 w-full items-center justify-center gap-2 rounded-lg border border-dashed border-line text-[13px] text-muted transition-colors hover:border-muted hover:text-fg"
          >
            <Plus size={15} /> Add a tier
          </button>
        )}

        <section
          aria-label="Not ranked"
          className="flex flex-col overflow-hidden rounded-lg border border-line bg-sunken md:min-h-[120px] md:flex-row"
        >
          <div className="flex items-center gap-3 border-b border-line px-3.5 py-2.5 text-muted md:w-36 md:shrink-0 md:flex-col md:justify-center md:gap-1.5 md:border-b-0 md:border-r md:px-3 md:py-3 md:text-center">
            <Inbox size={22} />
            <span className="text-xs font-semibold leading-tight">NOT RANKED</span>
            <span className="text-[11px] md:mt-0.5">{unranked.length}</span>
          </div>
          <DropZone
            id={UNRANKED_CONTAINER}
            itemIds={unranked.map((f) => f.id)}
            hint="Everyone is ranked"
            className="flex min-h-[112px] flex-1 flex-wrap items-start gap-2.5 p-3 text-muted"
          >
            {unranked.map((f) => (
              <FriendCard key={f.id} friend={f} size="md" ink="rgb(var(--fg))" onOpen={onOpenFriend} />
            ))}
          </DropZone>
        </section>
      </div>
    </BoardDnd>
  );
}
