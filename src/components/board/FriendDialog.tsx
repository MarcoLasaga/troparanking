import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, ImagePlus, Trash2 } from 'lucide-react';
import { useBoard } from '@/hooks/BoardContext';
import { Dialog } from '@/components/ui/Dialog';
import { Button } from '@/components/ui/Button';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { Field, TextArea, TextInput } from '@/components/ui/Field';
import { useToast } from '@/components/ui/Toast';
import { friendDescriptionSchema, friendNameSchema, firstError } from '@/lib/schemas';
import { toAppError } from '@/lib/errors';
import { FriendImage } from './FriendImage';

export function FriendDialog({ friendId, onClose }: { friendId: string | null; onClose: () => void }) {
  const { state, canEdit, actions } = useBoard();
  const toast = useToast();
  const friend = friendId ? state.friends[friendId] : undefined;
  const [name, setName] = useState('');
  const [desc, setDesc] = useState('');
  const [baseVersion, setBaseVersion] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const loadedFor = useRef<string | null>(null);

  // load the form once per opened friend
  useEffect(() => {
    if (friendId && friend && loadedFor.current !== friendId) {
      loadedFor.current = friendId;
      setName(friend.name);
      setDesc(friend.description);
      setBaseVersion(friend.version);
      setError(null);
      setProgress(null);
    }
    if (!friendId) loadedFor.current = null;
  }, [friendId, friend]);

  // removed by someone else while open
  useEffect(() => {
    if (friendId && !friend && loadedFor.current === friendId) {
      toast.push('This friend was removed by someone else.', 'info');
      onClose();
    }
  }, [friendId, friend, onClose, toast]);

  const staleRemote = !!friend && friend.version !== baseVersion;
  const dirty = !!friend && (name.trim() !== friend.name || desc.trim() !== friend.description);

  const reloadLatest = () => {
    if (!friend) return;
    setName(friend.name);
    setDesc(friend.description);
    setBaseVersion(friend.version);
    setError(null);
  };

  const save = async () => {
    if (!friend) return;
    const e = firstError(friendNameSchema.safeParse(name)) ?? firstError(friendDescriptionSchema.safeParse(desc));
    if (e) return setError(e);
    setSaving(true);
    try {
      await actions.updateFriend(friend.id, { name: name.trim(), description: desc.trim() }, baseVersion);
      onClose();
    } catch {
      /* the failure toast was already shown; keep the dialog open */
    } finally {
      setSaving(false);
    }
  };

  const onPickImage = async (file: File | undefined) => {
    if (!file || !friend) return;
    setProgress(0);
    try {
      const row = await actions.replaceFriendImage(friend.id, file, setProgress);
      if (row && row.version === baseVersion + 1) setBaseVersion(row.version);
      toast.push('Picture replaced.', 'success');
    } catch (err) {
      toast.push(toAppError(err).message, 'error');
    } finally {
      setProgress(null);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  return (
    <>
      <Dialog
        open={!!friendId && !!friend}
        onClose={onClose}
        title={canEdit ? 'Edit friend' : friend?.name ?? 'Friend'}
        footer={
          canEdit ? (
            <>
              <Button variant="danger" icon={<Trash2 size={15} />} onClick={() => setConfirmRemove(true)} className="mr-auto">
                Remove
              </Button>
              <Button variant="ghost" onClick={onClose}>Cancel</Button>
              <Button variant="primary" loading={saving} disabled={!dirty || progress !== null} onClick={save}>Save changes</Button>
            </>
          ) : (
            <Button variant="primary" onClick={onClose}>Close</Button>
          )
        }
      >
        {friend && (
          <div className="space-y-4">
            {staleRemote && (
              <div className="flex items-start gap-2.5 rounded-md border border-line bg-sunken p-3 text-[13px]" role="alert">
                <AlertTriangle size={16} className="mt-0.5 shrink-0 text-danger" />
                <div className="flex-1">
                  Someone else edited this friend while you had it open. Saving now will be rejected.
                  <button type="button" onClick={reloadLatest} className="ml-1 font-medium underline underline-offset-2">Load their version</button>
                </div>
              </div>
            )}
            <div className="flex gap-4">
              <div className="w-28 shrink-0">
                <div className="relative aspect-[4/5] overflow-hidden rounded-md bg-sunken ring-1 ring-black/10">
                  <FriendImage friend={friend} />
                  {progress !== null && (
                    <div className="absolute inset-x-0 bottom-0 h-1.5 bg-black/30">
                      <div className="h-full bg-accent transition-all" style={{ width: `${Math.round(progress * 100)}%` }} />
                    </div>
                  )}
                </div>
                {canEdit && (
                  <>
                    <input
                      ref={fileRef} type="file" accept="image/jpeg,image/png,image/webp" className="hidden"
                      onChange={(e) => void onPickImage(e.target.files?.[0])}
                    />
                    <Button size="sm" className="mt-2 w-full" icon={<ImagePlus size={14} />} disabled={progress !== null} onClick={() => fileRef.current?.click()}>
                      Replace
                    </Button>
                  </>
                )}
              </div>
              <div className="min-w-0 flex-1 space-y-3.5">
                {canEdit ? (
                  <>
                    <Field label="Name" error={error}>
                      <TextInput value={name} maxLength={60} onChange={(e) => { setName(e.target.value); setError(null); }} onKeyDown={(e) => e.key === 'Enter' && dirty && void save()} />
                    </Field>
                    <Field label="Description" hint={`${desc.length}/280`}>
                      <TextArea value={desc} maxLength={280} onChange={(e) => setDesc(e.target.value)} placeholder="Why do they belong here?" />
                    </Field>
                  </>
                ) : (
                  <div>
                    <p className="text-lg font-semibold tracking-tight">{friend.name}</p>
                    <p className="mt-1.5 text-sm leading-relaxed text-muted">{friend.description || 'No description.'}</p>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </Dialog>
      <ConfirmDialog
        open={confirmRemove}
        danger
        title="Remove this friend?"
        message={`${friend?.name ?? 'This friend'} and their picture will be removed from the board for everyone.`}
        confirmLabel="Remove friend"
        onClose={() => setConfirmRemove(false)}
        onConfirm={async () => {
          if (!friend) return;
          try { await actions.removeFriend(friend.id); onClose(); } catch { /* toast shown */ }
        }}
      />
    </>
  );
}
