import {
  Download, History, Layers, Mountain, MoreHorizontal, Plus, Redo2, Settings, Share2, Shuffle, Undo2, UserPlus,
} from 'lucide-react';
import { Link } from 'react-router-dom';
import { useBoard } from '@/hooks/BoardContext';
import { Button, IconButton } from '@/components/ui/Button';
import { Logo } from '@/components/ui/Logo';
import { Menu, MenuDivider, MenuItem } from '@/components/ui/Menu';
import { ThemeToggle } from './ThemeToggle';
import { StatusCluster } from '@/components/collaboration/StatusCluster';
import { PresenceStack } from '@/components/collaboration/PresenceStack';
import type { ViewMode } from '@/types';

export interface ToolbarHandlers {
  mode: ViewMode;
  setMode: (m: ViewMode) => void;
  onAddFriend: () => void;
  onAddTier: () => void;
  onShare: () => void;
  onSettings: () => void;
  onToggleActivity: () => void;
  activityOpen: boolean;
  onExport: () => void;
  exporting: boolean;
}

export function ModeSwitch({
  mode, setMode, fill = false, compact = false,
}: { mode: ViewMode; setMode: (m: ViewMode) => void; fill?: boolean; compact?: boolean }) {
  const item = (m: ViewMode, label: string, icon: React.ReactNode) => (
    <button
      type="button" role="tab" aria-selected={mode === m} onClick={() => setMode(m)}
      className={`inline-flex h-8 items-center justify-center gap-1.5 rounded text-[13px] font-medium transition-colors ${
        fill ? 'flex-1' : ''
      } ${compact ? 'w-9 px-0 sm:w-auto sm:px-3' : 'px-3'} ${
        mode === m ? 'bg-surface text-fg shadow-card' : 'text-muted hover:text-fg'
      }`}
    >
      {icon}
      {compact ? <span className="sr-only sm:not-sr-only">{label}</span> : label}
    </button>
  );
  return (
    <div role="tablist" aria-label="Board view" className="inline-flex rounded-md border border-line bg-sunken p-0.5">
      {item('classic', 'Classic', <Layers size={14} />)}
      {item('iceberg', 'Iceberg', <Mountain size={14} />)}
    </div>
  );
}

export function BoardMenu({ onExport, exporting, direction = 'down' }: { onExport: () => void; exporting: boolean; direction?: 'up' | 'down' }) {
  const { canEdit, actions, friendsByTier } = useBoard();
  const unranked = (friendsByTier.get(null) ?? []).length;
  return (
    <Menu
      direction={direction}
      trigger={({ toggle }) => <IconButton label="More actions" onClick={toggle}><MoreHorizontal size={18} /></IconButton>}
    >
      {(close) => (
        <>
          <MenuItem icon={<Download size={15} />} disabled={exporting} onClick={() => { close(); onExport(); }}>
            {exporting ? 'Exporting...' : 'Export current view as PNG'}
          </MenuItem>
          {canEdit && (
            <>
              <MenuDivider />
              <MenuItem icon={<Shuffle size={15} />} disabled={!unranked} onClick={() => { close(); void actions.randomizeUnranked(); }}>
                Randomize unranked friends
              </MenuItem>
            </>
          )}
        </>
      )}
    </Menu>
  );
}

export function Toolbar(h: ToolbarHandlers) {
  const { state, canEdit, actions, canUndo, canRedo } = useBoard();
  return (
    <header className="sticky top-0 z-40 h-14 border-b border-line bg-bg/90 backdrop-blur">
      <div className="flex h-full items-center gap-2 px-3 sm:px-4">
        <Link to="/boards" aria-label="Your boards" className="shrink-0"><Logo compact /></Link>
        <div className="hidden min-w-0 max-w-[34%] items-baseline gap-2 md:flex">
          <span className="truncate text-sm font-semibold tracking-tight">{state.board?.name}</span>
          <span className="hidden truncate text-[13px] text-muted xl:inline">{state.board?.title}</span>
        </div>
        <span className="min-w-0 truncate text-sm font-semibold tracking-tight md:hidden">{state.board?.name}</span>

        <div className="ml-auto flex items-center gap-1.5">
          <div className="mr-1 hidden sm:block"><StatusCluster /></div>
          <div className="sm:hidden"><StatusCluster showLabels={false} /></div>
          <PresenceStack />
          <div className="mx-1 hidden h-5 w-px bg-line md:block" />

          <div className="hidden items-center gap-1.5 md:flex">
            {canEdit && (
              <>
                <Button size="sm" variant="primary" icon={<UserPlus size={14} />} onClick={h.onAddFriend}>Add friend</Button>
                <Button size="sm" icon={<Plus size={14} />} onClick={h.onAddTier}>Add tier</Button>
                <IconButton label="Undo (Ctrl+Z)" disabled={!canUndo} onClick={() => void actions.undo()}><Undo2 size={16} /></IconButton>
                <IconButton label="Redo (Ctrl+Shift+Z)" disabled={!canRedo} onClick={() => void actions.redo()}><Redo2 size={16} /></IconButton>
              </>
            )}
            <Button size="sm" icon={<Share2 size={14} />} onClick={h.onShare}>Share</Button>
            <ModeSwitch mode={h.mode} setMode={h.setMode} />
            <IconButton label="Activity" active={h.activityOpen} onClick={h.onToggleActivity}><History size={17} /></IconButton>
            <IconButton label="Board settings" onClick={h.onSettings}><Settings size={17} /></IconButton>
            <BoardMenu onExport={h.onExport} exporting={h.exporting} />
          </div>

          <div className="flex items-center gap-1 md:hidden">
            <IconButton label="Share" onClick={h.onShare}><Share2 size={17} /></IconButton>
          </div>
          <ThemeToggle />
        </div>
      </div>
    </header>
  );
}

/** Mobile gets its own bottom dock instead of a squeezed desktop toolbar. */
export function MobileDock(h: ToolbarHandlers) {
  const { canEdit, canUndo, actions } = useBoard();
  return (
    <nav
      aria-label="Board actions"
      className="fixed inset-x-0 bottom-0 z-40 border-t border-line bg-bg/95 pb-[env(safe-area-inset-bottom)] backdrop-blur md:hidden"
    >
      <div className="flex h-14 items-center gap-1 px-2 sm:gap-1.5 sm:px-3">
        {canEdit && (
          <Button size="sm" variant="primary" icon={<UserPlus size={15} />} onClick={h.onAddFriend}>
            <span className="sr-only min-[360px]:not-sr-only">Add</span>
          </Button>
        )}
        {canEdit && <IconButton label="Add tier" onClick={h.onAddTier}><Plus size={18} /></IconButton>}
        <div className="mx-auto"><ModeSwitch mode={h.mode} setMode={h.setMode} compact /></div>
        {canEdit && <IconButton label="Undo" disabled={!canUndo} onClick={() => void actions.undo()}><Undo2 size={17} /></IconButton>}
        <IconButton label="Activity" active={h.activityOpen} onClick={h.onToggleActivity}><History size={18} /></IconButton>
        <Menu
          direction="up"
          trigger={({ toggle }) => <IconButton label="More" onClick={toggle}><MoreHorizontal size={19} /></IconButton>}
        >
          {(close) => (
            <>
              <MenuItem icon={<Settings size={15} />} onClick={() => { close(); h.onSettings(); }}>Board settings</MenuItem>
              <MenuItem icon={<Download size={15} />} disabled={h.exporting} onClick={() => { close(); h.onExport(); }}>Export as PNG</MenuItem>
              {canEdit && <MenuItem icon={<Shuffle size={15} />} onClick={() => { close(); void actions.randomizeUnranked(); }}>Randomize unranked</MenuItem>}
              {canEdit && <MenuItem icon={<Redo2 size={15} />} onClick={() => { close(); void actions.redo(); }}>Redo</MenuItem>}
            </>
          )}
        </Menu>
      </div>
    </nav>
  );
}
