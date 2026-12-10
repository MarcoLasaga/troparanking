import { Lightbulb, Users } from 'lucide-react';
import { useBoard } from '@/hooks/BoardContext';
import { InlineEdit } from '@/components/ui/Field';
import { Menu, MenuItem } from '@/components/ui/Menu';
import { Button } from '@/components/ui/Button';
import { useToast } from '@/components/ui/Toast';
import { subtitleSchema, titleSchema, firstError } from '@/lib/schemas';

export const TITLE_IDEAS = [
  'Ranking Our Friend Group',
  'Who Has the Best Aura?',
  'Who Would Survive a Zombie Apocalypse?',
  'Most Likely to Become Famous',
  'Who Would Get Cancelled First?',
  'Who Is Actually the Main Character?',
];

export function BoardHeader() {
  const { state, canEdit, actions, friendCount, tiers } = useBoard();
  const toast = useToast();
  const board = state.board;
  if (!board) return null;

  const commitTitle = (value: string) => {
    const err = firstError(titleSchema.safeParse(value));
    if (err) return toast.push(err, 'error');
    void actions.updateBoard({ title: value }).catch(() => undefined);
  };
  const commitSubtitle = (value: string) => {
    const err = firstError(subtitleSchema.safeParse(value));
    if (err) return toast.push(err, 'error');
    void actions.updateBoard({ description: value }).catch(() => undefined);
  };

  return (
    <div className="mb-5 flex flex-col gap-2 md:mb-7">
      <div className="flex items-start justify-between gap-3">
        <h1 className="min-w-0 flex-1 text-[26px] font-semibold leading-[1.1] tracking-[-0.03em] sm:text-4xl md:text-[44px]">
          <InlineEdit
            label="comparison title"
            value={board.title}
            editable={canEdit}
            maxLength={140}
            onCommit={commitTitle}
            className="block w-full"
          />
        </h1>
        {canEdit && (
          <Menu
            align="right"
            width="w-72"
            trigger={({ toggle }) => (
              <Button size="sm" variant="secondary" icon={<Lightbulb size={14} />} onClick={toggle} className="mt-1 shrink-0">
                <span className="hidden sm:inline">Title ideas</span>
              </Button>
            )}
          >
            {(close) => TITLE_IDEAS.map((t) => (
              <MenuItem key={t} onClick={() => { close(); if (t !== board.title) void actions.updateBoard({ title: t }).catch(() => undefined); }}>
                {t}
              </MenuItem>
            ))}
          </Menu>
        )}
      </div>
      <div className="text-sm text-muted">
        <InlineEdit
          label="subtitle"
          value={board.description}
          editable={canEdit}
          maxLength={280}
          placeholder={canEdit ? 'Add a subtitle' : ''}
          onCommit={commitSubtitle}
          className="block w-full"
        />
      </div>
      <p className="flex items-center gap-1.5 text-xs text-muted">
        <Users size={13} />
        {friendCount} {friendCount === 1 ? 'friend' : 'friends'} across {tiers.length} tiers
      </p>
    </div>
  );
}

/** Shown only inside exported images (see .export-only in index.css). */
export function ExportTitle() {
  const { state } = useBoard();
  if (!state.board) return null;
  return (
    <div className="export-only pb-2 pt-1">
      <p className="text-3xl font-semibold tracking-[-0.03em]">{state.board.title}</p>
      <p className="mt-1 text-sm text-muted">
        {state.board.name}{state.board.description ? ` - ${state.board.description}` : ''}
      </p>
    </div>
  );
}
