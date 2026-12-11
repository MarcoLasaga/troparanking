import { SlidersHorizontal } from 'lucide-react';
import { useBoard } from '@/hooks/BoardContext';
import { inkFor } from '@/lib/colors';
import { containerId, type Tier } from '@/types';
import { DropZone } from './DropZone';
import { FriendCard } from './FriendCard';

interface Props {
  tier: Tier;
  onEdit: (tierId: string) => void;
  onOpenFriend: (id: string) => void;
}

export function TierRow({ tier, onEdit, onOpenFriend }: Props) {
  const { friendsByTier, canEdit } = useBoard();
  const friends = friendsByTier.get(tier.id) ?? [];
  const ink = inkFor(tier.color);

  return (
    <section
      data-tier-id={tier.id}
      aria-label={`${tier.name} tier ${tier.label}`}
      className="flex flex-col overflow-hidden rounded-lg border border-line bg-surface md:min-h-[120px] md:flex-row"
    >
      <div
        className="relative flex items-center gap-3 px-3.5 py-2.5 md:w-36 md:shrink-0 md:flex-col md:justify-center md:gap-1.5 md:px-3 md:py-3 md:text-center"
        style={{ background: tier.color, color: ink }}
      >
        <span className="text-2xl font-bold leading-none tracking-tight md:text-[40px]">{tier.name}</span>
        <span className="min-w-0 flex-1 truncate text-xs font-semibold leading-tight md:flex-none md:whitespace-normal md:break-words">
          {tier.label}
        </span>
        {canEdit && (
          <button
            type="button"
            data-export-hide
            onClick={() => onEdit(tier.id)}
            aria-label={`Edit ${tier.name} tier`}
            title="Edit tier"
            className="rounded-md p-1.5 opacity-80 transition-opacity hover:bg-black/10 hover:opacity-100 md:absolute md:right-1.5 md:top-1.5 md:p-1"
          >
            <SlidersHorizontal size={15} />
          </button>
        )}
      </div>
      <DropZone
        id={containerId(tier.id)}
        itemIds={friends.map((f) => f.id)}
        className="flex min-h-[112px] flex-1 flex-nowrap items-start gap-2.5 overflow-x-auto p-3 text-muted md:flex-wrap md:overflow-visible"
      >
        {friends.map((f) => (
          <FriendCard key={f.id} friend={f} size="md" ink="rgb(var(--fg))" onOpen={onOpenFriend} />
        ))}
      </DropZone>
    </section>
  );
}
