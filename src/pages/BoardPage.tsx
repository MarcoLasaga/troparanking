import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { LockKeyhole } from 'lucide-react';
import { useAuth } from '@/hooks/useAuth';
import { BoardProvider, useBoard } from '@/hooks/BoardContext';
import { useCursorBroadcast } from '@/hooks/useCursorBroadcast';
import { Toolbar, MobileDock, type ToolbarHandlers } from '@/components/layout/Toolbar';
import { SetupNotice } from '@/components/layout/SetupNotice';
import { ActivityPanel } from '@/components/collaboration/ActivityPanel';
import { LiveCursors } from '@/components/collaboration/LiveCursors';
import { RemoteDragLayer } from '@/components/collaboration/RemoteDragLayer';
import { ClassicBoard } from '@/components/board/ClassicBoard';
import { IcebergBoard } from '@/components/board/IcebergBoard';
import { BoardHeader } from '@/components/board/BoardHeader';
import { FriendDialog } from '@/components/board/FriendDialog';
import { AddFriendsDialog } from '@/components/board/AddFriendsDialog';
import { TierDialog } from '@/components/board/TierDialog';
import { ShareDialog } from '@/components/board/ShareDialog';
import { SettingsDialog } from '@/components/board/SettingsDialog';
import { Button } from '@/components/ui/Button';
import { Spinner } from '@/components/ui/Spinner';
import { useToast } from '@/components/ui/Toast';
import { exportNodeAsPng } from '@/lib/exportPng';
import { isConfigured } from '@/lib/env';
import type { ViewMode } from '@/types';

const MODE_KEY = 'ranked.mode';

export default function BoardPage() {
  const { boardId = '' } = useParams();
  const { loading, error, retry, user } = useAuth();
  if (!isConfigured) return <SetupNotice />;
  if (loading || (!user && !error)) return <div className="flex h-dvh items-center justify-center"><Spinner /></div>;
  if (error || !user) {
    return (
      <div className="mx-auto flex min-h-dvh max-w-md flex-col items-start justify-center gap-3 px-6">
        <h1 className="text-2xl font-semibold tracking-tight">Could not start a session</h1>
        <p className="text-sm text-muted">{error}</p>
        <Button onClick={retry}>Try again</Button>
      </div>
    );
  }
  return (
    <BoardProvider boardId={boardId} key={boardId}>
      <BoardView />
    </BoardProvider>
  );
}

function Blocked({ title, body }: { title: string; body: string }) {
  return (
    <div className="mx-auto flex min-h-dvh max-w-md flex-col items-start justify-center gap-3 px-6">
      <LockKeyhole size={22} className="text-muted" />
      <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
      <p className="text-sm leading-relaxed text-muted">{body}</p>
      <Link to="/boards"><Button variant="primary">Your boards</Button></Link>
    </div>
  );
}

function BoardView() {
  const { state, role, canEdit, actions } = useBoard();
  const toast = useToast();
  const [mode, setModeState] = useState<ViewMode>(() => (localStorage.getItem(MODE_KEY) === 'iceberg' ? 'iceberg' : 'classic'));
  const [activityOpen, setActivityOpen] = useState(() => window.matchMedia('(min-width: 1280px)').matches);
  const [openFriend, setOpenFriend] = useState<string | null>(null);
  const [tierDialog, setTierDialog] = useState<{ open: boolean; tierId?: string }>({ open: false });
  const [addOpen, setAddOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const exportRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  useCursorBroadcast({ surfaceRef, mode });

  const setMode = useCallback((m: ViewMode) => {
    setModeState(m);
    try { localStorage.setItem(MODE_KEY, m); } catch { /* preference only */ }
  }, []);

  // Ctrl/Cmd+Z and Ctrl/Cmd+Shift+Z
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'z' || !canEdit) return;
      e.preventDefault();
      void (e.shiftKey ? actions.redo() : actions.undo());
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [actions, canEdit]);

  useEffect(() => { if (state.board) document.title = `${state.board.title} - RANKED`; return () => { document.title = 'RANKED'; }; }, [state.board]);

  const doExport = useCallback(async () => {
    if (!exportRef.current || !state.board) return;
    setExporting(true);
    // let the export title appear and card layout animations settle before capturing
    await new Promise<void>((r) => setTimeout(r, 600));
    try {
      const bg = getComputedStyle(document.body).backgroundColor;
      await exportNodeAsPng(exportRef.current, `${state.board.name}-${mode}`, bg);
      toast.push('Image exported.', 'success');
    } catch {
      toast.push('Export failed. Pictures may still be loading, try again in a moment.', 'error');
    } finally { setExporting(false); }
  }, [mode, state.board, toast]);

  if (state.status === 'loading') return <div className="flex h-dvh items-center justify-center"><Spinner /></div>;
  if (state.status === 'error' && !state.board) {
    return <Blocked
      title={state.errorKind === 'notfound' ? 'No access to this board' : 'Could not load the board'}
      body={state.errorKind === 'notfound'
        ? 'This board does not exist, or you have not joined it. Ask the owner for an invitation link.'
        : (state.error ?? 'Check your connection and try again.')}
    />;
  }
  if (state.status === 'error') return <Blocked title="This board is no longer available" body={state.error ?? ''} />;
  if (!role) return <Blocked title="You no longer have access" body="The owner removed you from this board. Ask for a new invitation link to rejoin." />;

  const handlers: ToolbarHandlers = {
    mode, setMode, exporting, activityOpen, onExport: () => void doExport(),
    onAddFriend: () => setAddOpen(true),
    onAddTier: () => setTierDialog({ open: true }),
    onShare: () => setShareOpen(true),
    onSettings: () => setSettingsOpen(true),
    onToggleActivity: () => setActivityOpen((o) => !o),
  };

  return (
    <div className={exporting ? 'exporting' : ''}>
      <Toolbar {...handlers} />
      <div className="flex">
        <main className="min-w-0 flex-1 px-3 pb-28 pt-5 sm:px-5 md:pb-12 md:pt-8 lg:px-8">
          <div className="mx-auto max-w-[1180px]">
            <BoardHeader />
            {role === 'viewer' && (
              <p className="mb-4 rounded-md border border-line bg-sunken px-3 py-2 text-[13px] text-muted">
                You are viewing this board. Only editors can make changes.
              </p>
            )}
            <div ref={surfaceRef} className="relative">
              {mode === 'classic' ? (
                <ClassicBoard
                  exportRef={exportRef}
                  onEditTier={(id) => setTierDialog({ open: true, tierId: id })}
                  onAddTier={() => setTierDialog({ open: true })}
                  onOpenFriend={setOpenFriend}
                />
              ) : (
                <IcebergBoard exportRef={exportRef} onOpenFriend={setOpenFriend} />
              )}
              <LiveCursors surfaceRef={surfaceRef} mode={mode} />
              <RemoteDragLayer surfaceRef={surfaceRef} />
            </div>
          </div>
        </main>
        <ActivityPanel open={activityOpen} onClose={() => setActivityOpen(false)} />
      </div>
      <MobileDock {...handlers} />

      <FriendDialog friendId={openFriend} onClose={() => setOpenFriend(null)} />
      <AddFriendsDialog open={addOpen} onClose={() => setAddOpen(false)} />
      <TierDialog open={tierDialog.open} tierId={tierDialog.tierId} onClose={() => setTierDialog({ open: false })} />
      <ShareDialog open={shareOpen} onClose={() => setShareOpen(false)} />
      <SettingsDialog open={settingsOpen} onClose={() => setSettingsOpen(false)} />
    </div>
  );
}
