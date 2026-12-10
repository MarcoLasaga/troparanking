import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy, Link2, Share2, ShieldOff } from 'lucide-react';
import * as api from '@/lib/api';
import { useBoard } from '@/hooks/BoardContext';
import { Dialog } from '@/components/ui/Dialog';
import { Button } from '@/components/ui/Button';
import { Field, Select, TextInput } from '@/components/ui/Field';
import { useToast } from '@/components/ui/Toast';
import { toAppError } from '@/lib/errors';
import { newRequestId } from '@/lib/request';
import { formatExpiry, timeAgo } from '@/lib/format';
import type { Invitation, Role } from '@/types';

export function ShareDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { boardId, isOwner, state, role } = useBoard();
  const toast = useToast();
  const [inviteRole, setInviteRole] = useState<Role>('editor');
  const [hours, setHours] = useState(72);
  const [maxUses, setMaxUses] = useState<number | null>(null);
  const [label, setLabel] = useState('');
  const [creating, setCreating] = useState(false);
  const [link, setLink] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [list, setList] = useState<Invitation[]>([]);
  const [revoking, setRevoking] = useState<Invitation | null>(null);
  const [busyRevoke, setBusyRevoke] = useState(false);
  const createRequestId = useRef(newRequestId());

  const refresh = useCallback(async () => {
    if (!isOwner) return;
    try { setList(await api.listInvitations(boardId)); } catch (e) { toast.push(toAppError(e).message, 'error'); }
  }, [boardId, isOwner, toast]);

  useEffect(() => {
    if (open) {
      setLink(null);
      setCopied(false);
      createRequestId.current = newRequestId();
      void refresh();
    }
  }, [open, refresh]);

  const create = async () => {
    setCreating(true);
    try {
      const inv = await api.createInvitation(boardId, inviteRole, hours, maxUses, label.trim() || null, createRequestId.current);
      createRequestId.current = newRequestId();
      setLink(`${window.location.origin}/join/${inv.token}`);
      setLabel('');
      void refresh();
    } catch (e) {
      toast.push(toAppError(e).message, 'error');
    } finally { setCreating(false); }
  };

  const copy = async () => {
    if (!link) return;
    try { await navigator.clipboard.writeText(link); setCopied(true); setTimeout(() => setCopied(false), 2000); }
    catch { toast.push('Copy failed. Select the link and copy it manually.', 'error'); }
  };

  const revoke = async (removeMembers: boolean) => {
    if (!revoking) return;
    setBusyRevoke(true);
    try {
      await api.revokeInvitation(revoking.id, removeMembers);
      toast.push(removeMembers ? 'Link revoked and its members removed.' : 'Link revoked.', 'success');
      setRevoking(null);
      void refresh();
    } catch (e) { toast.push(toAppError(e).message, 'error'); } finally { setBusyRevoke(false); }
  };

  const status = (i: Invitation) => i.revoked_at ? 'Revoked'
    : new Date(i.expires_at) <= new Date() ? 'Expired'
      : i.max_uses != null && i.use_count >= i.max_uses ? 'Full'
        : formatExpiry(i.expires_at);
  const joinedLabel = (i: Invitation) => i.max_uses != null ? `${i.use_count} of ${i.max_uses} joined` : `${i.use_count} joined`;

  return (
    <>
      <Dialog open={open} onClose={onClose} title="Share this board" description={state.board ? `Anyone with a link joins ${state.board.name} as an editor or viewer.` : undefined} size="lg">
        {!isOwner ? (
          <p className="text-sm leading-relaxed text-muted">
            You are {role === 'viewer' ? 'a viewer' : 'an editor'} on this board. Only the owner can create or revoke invitation links.
          </p>
        ) : (
          <div className="space-y-6">
            <div className="space-y-3.5">
              <div className="grid gap-3 sm:grid-cols-3">
                <Field label="Access">
                  <Select value={inviteRole} onChange={(e) => setInviteRole(e.target.value as Role)}>
                    <option value="editor">Editor: can rank and edit</option>
                    <option value="viewer">Viewer: read only</option>
                  </Select>
                </Field>
                <Field label="Link expires after">
                  <Select value={hours} onChange={(e) => setHours(Number(e.target.value))}>
                    <option value={24}>1 day</option>
                    <option value={72}>3 days</option>
                    <option value={168}>7 days</option>
                    <option value={720}>30 days</option>
                    <option value={2160}>90 days</option>
                  </Select>
                </Field>
                <Field label="Max joins">
                  <Select
                    value={maxUses ?? ''}
                    onChange={(e) => setMaxUses(e.target.value ? Number(e.target.value) : null)}
                  >
                    <option value="">No limit</option>
                    <option value={1}>1 person</option>
                    <option value={2}>2 people</option>
                    <option value={5}>5 people</option>
                    <option value={10}>10 people</option>
                    <option value={25}>25 people</option>
                    <option value={50}>50 people</option>
                    <option value={100}>100 people</option>
                  </Select>
                </Field>
              </div>
              <Field label="Note (only you see this)">
                <TextInput value={label} maxLength={60} placeholder="e.g. Group chat link" onChange={(e) => setLabel(e.target.value)} />
              </Field>
              <Button variant="primary" icon={<Link2 size={15} />} loading={creating} onClick={create}>Create invitation link</Button>
            </div>

            {link && (
              <div className="rounded-lg border border-line bg-sunken p-3">
                <p className="mb-2 text-xs text-muted">Copy it now. For security the full link is shown only once.</p>
                <div className="flex gap-2">
                  <input readOnly value={link} onFocus={(e) => e.currentTarget.select()} aria-label="Invitation link" className="h-9 min-w-0 flex-1 rounded-md border border-line bg-surface px-2.5 text-[13px]" />
                  <Button onClick={copy} icon={copied ? <Check size={15} /> : <Copy size={15} />}>{copied ? 'Copied' : 'Copy'}</Button>
                  {typeof navigator.share === 'function' && (
                    <Button aria-label="Share" icon={<Share2 size={15} />} onClick={() => void navigator.share({ title: state.board?.title, url: link }).catch(() => undefined)} />
                  )}
                </div>
              </div>
            )}

            <div>
              <h3 className="mb-2 text-[13px] font-medium">Invitation links</h3>
              {list.length === 0 ? (
                <p className="text-sm text-muted">No links yet.</p>
              ) : (
                <ul className="divide-y divide-line rounded-lg border border-line">
                  {list.map((i) => {
                    const dead = !!i.revoked_at || new Date(i.expires_at) <= new Date()
                      || (i.max_uses != null && i.use_count >= i.max_uses);
                    return (
                      <li key={i.id} className="flex items-center gap-3 px-3 py-2.5">
                        <div className={`min-w-0 flex-1 ${dead ? 'opacity-55' : ''}`}>
                          <p className="truncate text-[13px] font-medium">{i.label || (i.role === 'editor' ? 'Editor link' : 'Viewer link')} <span className="font-normal text-muted">({i.role})</span></p>
                          <p className="text-xs text-muted">{status(i)} - {joinedLabel(i)} - created {timeAgo(i.created_at)}</p>
                        </div>
                        {!i.revoked_at && <Button size="sm" variant="danger" icon={<ShieldOff size={14} />} onClick={() => setRevoking(i)}>Revoke</Button>}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        )}
      </Dialog>

      <Dialog
        open={!!revoking} onClose={() => setRevoking(null)} title="Revoke this link?" size="sm"
        description="Nobody will be able to join with it again."
        footer={
          <>
            <Button variant="ghost" onClick={() => setRevoking(null)}>Cancel</Button>
            <Button variant="secondary" loading={busyRevoke} onClick={() => void revoke(false)}>Revoke link</Button>
            {!!revoking && revoking.use_count > 0 && (
              <Button variant="danger" loading={busyRevoke} onClick={() => void revoke(true)}>Revoke and remove people</Button>
            )}
          </>
        }
      >
        <p className="text-sm text-muted">
          {revoking && revoking.use_count > 0
            ? `${revoking.use_count} ${revoking.use_count === 1 ? 'person has' : 'people have'} joined with this link. They can keep access unless you also remove them.`
            : 'Nobody has used this link yet.'}
        </p>
      </Dialog>
    </>
  );
}
