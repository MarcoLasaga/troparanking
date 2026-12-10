import { useBoard } from '@/hooks/BoardContext';
import { useAuth } from '@/hooks/useAuth';
import { Avatar } from '@/components/ui/Portrait';

export function PresenceStack({ max = 4 }: { max?: number }) {
  const { presence, connection } = useBoard();
  const { user } = useAuth();
  if (connection !== 'connected' && !presence.length) return null;
  const shown = presence.slice(0, max);
  const extra = presence.length - shown.length;
  return (
    <div
      className="flex items-center gap-2"
      title={presence.map((p) => p.name + (p.userId === user?.id ? ' (you)' : '')).join(', ')}
      aria-label={`${presence.length} ${presence.length === 1 ? 'person' : 'people'} viewing`}
    >
      <div className="flex -space-x-1.5">
        {shown.map((p) => <Avatar key={p.userId} name={p.name} userId={p.userId} size={26} />)}
        {extra > 0 && <span className="inline-flex h-[26px] min-w-[26px] items-center justify-center rounded-full bg-sunken px-1 text-[10px] font-semibold ring-2 ring-bg">+{extra}</span>}
      </div>
      <span className="hidden text-xs text-muted xl:inline">{presence.length} online</span>
    </div>
  );
}
