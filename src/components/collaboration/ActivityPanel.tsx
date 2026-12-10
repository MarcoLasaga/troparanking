import { X } from 'lucide-react';
import { useBoard } from '@/hooks/BoardContext';
import { IconButton } from '@/components/ui/Button';
import { describeActivity } from '@/lib/describeActivity';
import { timeAgo } from '@/lib/format';

export function ActivityPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { state } = useBoard();
  if (!open) return null;
  return (
    <>
      <div className="fixed inset-0 z-40 bg-black/40 lg:hidden" onClick={onClose} />
      <aside
        aria-label="Activity"
        className="fixed inset-y-0 right-0 z-50 flex w-[min(92vw,360px)] flex-col border-l border-line bg-surface pb-[env(safe-area-inset-bottom)] lg:sticky lg:top-14 lg:z-10 lg:h-[calc(100dvh-56px)] lg:w-80 lg:shrink-0"
      >
        <header className="flex h-14 shrink-0 items-center justify-between border-b border-line px-4 lg:h-12">
          <h2 className="text-sm font-semibold">Activity</h2>
          <IconButton label="Close activity" size="sm" onClick={onClose}><X size={16} /></IconButton>
        </header>
        {state.activity.length === 0 ? (
          <p className="p-4 text-sm text-muted">Nothing yet. Moves, edits and new friends will show up here.</p>
        ) : (
          <ol className="flex-1 divide-y divide-line overflow-y-auto">
            {state.activity.map((a) => {
              const d = describeActivity(a);
              return (
                <li key={a.id} className="px-4 py-3">
                  <p className="text-[13px] leading-snug"><span className="font-semibold">{d.actor}</span> {d.text}</p>
                  <p className="mt-0.5 text-[11px] text-muted">{timeAgo(a.created_at)}</p>
                </li>
              );
            })}
          </ol>
        )}
      </aside>
    </>
  );
}
