import { AlertTriangle, Check, Loader2 } from 'lucide-react';
import { useBoard } from '@/hooks/BoardContext';
import type { ConnectionState } from '@/types';

const conn: Record<ConnectionState, { label: string; dot: string }> = {
  connecting: { label: 'Connecting', dot: 'bg-muted animate-pulseSoft' },
  connected: { label: 'Live', dot: 'bg-[#5BB5A2]' },
  reconnecting: { label: 'Reconnecting', dot: 'bg-[#E2B14B] animate-pulseSoft' },
  offline: { label: 'Offline', dot: 'bg-[#D4707A]' },
};

export function StatusCluster({ showLabels = true }: { showLabels?: boolean }) {
  const { connection, save } = useBoard();
  const c = conn[connection];
  return (
    <div className="flex items-center gap-3 text-xs text-muted" aria-live="polite">
      <span className="inline-flex items-center gap-1.5" title={`Connection: ${c.label}`}>
        <span className={`h-2 w-2 rounded-full ${c.dot}`} />
        <span className={showLabels ? 'hidden lg:inline' : 'sr-only'}>{c.label}</span>
      </span>
      <span
        data-testid="save-state"
        data-state={save}
        className="inline-flex items-center gap-1.5"
        title={save === 'saved' ? 'All changes saved' : save === 'saving' ? 'Saving changes' : 'The last change was not saved'}
      >
        {save === 'saving' ? <Loader2 size={13} className="animate-spin" /> : save === 'error' ? <AlertTriangle size={13} className="text-danger" /> : <Check size={13} />}
        <span className={save === 'error' ? 'text-danger' : ''}>{save === 'saving' ? 'Saving' : save === 'error' ? 'Not saved' : 'Saved'}</span>
      </span>
    </div>
  );
}
