import { useEffect, useRef, useState } from 'react';
import { Copy, Crown, LogOut, RotateCcw, Trash2, UserMinus } from 'lucide-react';
import { Link, useNavigate } from 'react-router-dom';
import * as api from '@/lib/api';
import { useAuth } from '@/hooks/useAuth';
import { useBoard } from '@/hooks/BoardContext';
import { Dialog } from '@/components/ui/Dialog';
import { Button } from '@/components/ui/Button';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { Field, Select, TextInput } from '@/components/ui/Field';
import { Avatar } from '@/components/ui/Portrait';
import { useToast } from '@/components/ui/Toast';
import { toAppError } from '@/lib/errors';
import { duplicateBoardWithImages } from '@/lib/duplicate';
import { newRequestId } from '@/lib/request';
import { boardNameSchema, displayNameSchema, firstError } from '@/lib/schemas';
import type { Role } from '@/types';

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="border-b border-line pb-5 last:border-b-0 last:pb-0">
      <h3 className="mb-3 text-[13px] font-semibold">{title}</h3>
      {children}
    </section>
  );
}

export function SettingsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { boardId, state, role, isOwner, canEdit, actions } = useBoard();
  const { user, displayName, setDisplayName } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [me, setMe] = useState('');
  const [dupBusy, setDupBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<null | 'clear' | 'delete' | 'leave' | { transfer: string; name: string }>(null);
  const dupRequestId = useRef(newRequestId());

  useEffect(() => {
    if (open) {
      setName(state.board?.name ?? '');
      setMe(displayName);
      dupRequestId.current = newRequestId();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Follow the server value when it changes under us (another client renamed
  // the board, or a conflict made us reload).
  useEffect(() => {
    if (open) setName(state.board?.name ?? '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, state.board?.name]);

  const board = state.board;
  if (!board) return null;

  const saveName = async () => {
    const err = firstError(boardNameSchema.safeParse(name));
    if (err) return toast.push(err, 'error');
    if (name.trim() === board.name) return;
    // A conflict toast + reload is shown by BoardContext; keep the dialog open
    // and let the effect above put the latest name back in the field.
    await actions.updateBoard({ name: name.trim() }).catch(() => undefined);
  };

  const saveMe = async () => {
    const err = firstError(displayNameSchema.safeParse(me));
    if (err) return toast.push(err, 'error');
    try { await api.setMyDisplayName(boardId, me.trim()); setDisplayName(me.trim()); toast.push('Name updated.', 'success'); }
    catch (e) { toast.push(toAppError(e).message, 'error'); }
  };

  const duplicate = async () => {
    setDupBusy('Copying board...');
    try {
      const { boardId: id, failed } = await duplicateBoardWithImages(boardId, `${board.name} copy`.slice(0, 80), dupRequestId.current, (d, t) => setDupBusy(t ? `Copying pictures ${d}/${t}...` : 'Copying board...'));
      dupRequestId.current = newRequestId();
      if (failed) toast.push(`${failed} picture(s) could not be copied.`, 'info');
      onClose();
      navigate(`/b/${id}`);
    } catch (e) { toast.push(toAppError(e).message, 'error'); } finally { setDupBusy(null); }
  };

  const setRole = async (userId: string, r: Role) => {
    try { await api.setMemberRole(boardId, userId, r); } catch (e) { toast.push(toAppError(e).message, 'error'); }
  };
  const removeMember = async (userId: string) => {
    try { await api.removeMember(boardId, userId); } catch (e) { toast.push(toAppError(e).message, 'error'); }
  };
  const transferOwnership = async (userId: string) => {
    try {
      await api.transferOwnership(boardId, userId);
      await actions.resync();
      toast.push('Ownership transferred.', 'success');
    } catch (e) { toast.push(toAppError(e).message, 'error'); }
  };

  const members = [...state.members].sort((a, b) => (a.role === 'owner' ? -1 : b.role === 'owner' ? 1 : a.display_name.localeCompare(b.display_name)));
  const transferTarget = confirm !== null && typeof confirm === 'object' ? confirm : null;

  return (
    <>
      <Dialog open={open} onClose={onClose} title="Board settings" size="lg">
        <div className="space-y-5">
          <Section title="Board">
            <Field label="Board name">
              <div className="flex gap-2">
                <TextInput value={name} maxLength={80} disabled={!canEdit} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && saveName()} />
                {canEdit && <Button onClick={saveName} disabled={name.trim() === board.name}>Save</Button>}
              </div>
            </Field>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button icon={<Copy size={15} />} loading={!!dupBusy} onClick={() => void duplicate()}>{dupBusy ?? 'Duplicate board'}</Button>
              {canEdit && <Button icon={<RotateCcw size={15} />} onClick={() => setConfirm('clear')}>Clear rankings</Button>}
            </div>
          </Section>

          <Section title="Your name on this board">
            <div className="flex gap-2">
              <TextInput value={me} maxLength={40} aria-label="Your name" onChange={(e) => setMe(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void saveMe()} />
              <Button onClick={() => void saveMe()} disabled={!me.trim() || me.trim() === displayName}>Save</Button>
            </div>
          </Section>

          <Section title={`People (${members.length})`}>
            <ul className="divide-y divide-line rounded-lg border border-line">
              {members.map((m) => {
                const self = m.user_id === user?.id;
                return (
                  <li key={m.id} className="flex items-center gap-3 px-3 py-2.5">
                    <Avatar name={m.display_name} userId={m.user_id} ring={false} />
                    <p className="min-w-0 flex-1 truncate text-[13px] font-medium">{m.display_name}{self && <span className="font-normal text-muted"> (you)</span>}</p>
                    {isOwner && m.role !== 'owner' ? (
                      <>
                        <Select aria-label={`Role for ${m.display_name}`} className="!h-8 !w-28 !text-[13px]" value={m.role} onChange={(e) => void setRole(m.user_id, e.target.value as Role)}>
                          <option value="editor">Editor</option>
                          <option value="viewer">Viewer</option>
                        </Select>
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={`Transfer ownership to ${m.display_name}`}
                          title={`Transfer ownership to ${m.display_name}`}
                          icon={<Crown size={15} />}
                          onClick={() => setConfirm({ transfer: m.user_id, name: m.display_name })}
                        />
                        <Button size="sm" variant="ghost" aria-label={`Remove ${m.display_name}`} icon={<UserMinus size={15} />} onClick={() => void removeMember(m.user_id)} />
                      </>
                    ) : (
                      <span className="text-xs capitalize text-muted">{m.role}</span>
                    )}
                  </li>
                );
              })}
            </ul>
            {!isOwner && role && (
              <Button className="mt-3" icon={<LogOut size={15} />} onClick={() => setConfirm('leave')}>Leave board</Button>
            )}
          </Section>

          {user?.is_anonymous && (
            <Section title="Keep your boards on every device">
              <p className="mb-3 text-[13px] leading-relaxed text-muted">
                You are using a guest session tied to this browser. Clearing site data would lock you out of boards you own. Save your account with an email to keep them.
              </p>
              <Link to="/signin" onClick={onClose}><Button variant="primary">Save my account</Button></Link>
            </Section>
          )}

          {isOwner && (
            <Section title="Danger zone">
              <Button variant="danger" icon={<Trash2 size={15} />} onClick={() => setConfirm('delete')}>Delete this board</Button>
            </Section>
          )}
        </div>
      </Dialog>

      <ConfirmDialog
        open={confirm === 'clear'} danger title="Clear all rankings?"
        message="Everyone moves back to Not ranked. Tiers and pictures stay. You can undo this right after."
        confirmLabel="Clear rankings" onClose={() => setConfirm(null)}
        onConfirm={async () => { await actions.clearRankings(); onClose(); }}
      />
      <ConfirmDialog
        open={confirm === 'delete'} danger title="Delete this board?"
        message="The board, every friend, all pictures and the activity history are deleted for everyone. Picture files are removed by the storage cleanup worker. This cannot be undone."
        confirmLabel="Delete board" onClose={() => setConfirm(null)}
        onConfirm={async () => {
          try {
            // The database trigger queues every friend image before the cascade.
            await api.deleteBoard(boardId);
            navigate('/boards');
          } catch (e) { toast.push(toAppError(e).message, 'error'); }
        }}
      />
      <ConfirmDialog
        open={confirm === 'leave'} danger title="Leave this board?"
        message="You will need a new invitation link to come back."
        confirmLabel="Leave board" onClose={() => setConfirm(null)}
        onConfirm={async () => {
          try { if (user) await api.removeMember(boardId, user.id); navigate('/boards'); }
          catch (e) { toast.push(toAppError(e).message, 'error'); }
        }}
      />
      <ConfirmDialog
        open={!!transferTarget} danger
        title={`Make ${transferTarget?.name ?? 'this member'} the owner?`}
        message={transferTarget
          ? `${transferTarget.name} becomes the board owner and can manage people, delete the board, and transfer ownership again. You stay on the board as an editor.`
          : ''}
        confirmLabel="Transfer ownership" onClose={() => setConfirm(null)}
        onConfirm={async () => { if (transferTarget) await transferOwnership(transferTarget.transfer); }}
      />
    </>
  );
}
