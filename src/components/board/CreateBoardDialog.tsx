import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import * as api from '@/lib/api';
import { useAuth } from '@/hooks/useAuth';
import { Dialog } from '@/components/ui/Dialog';
import { Button } from '@/components/ui/Button';
import { Field, TextInput } from '@/components/ui/Field';
import { toAppError } from '@/lib/errors';
import { newRequestId } from '@/lib/request';
import { boardNameSchema, displayNameSchema, titleSchema, firstError } from '@/lib/schemas';
import { isConfigured } from '@/lib/env';

export function CreateBoardDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { user, loading, error: authError, displayName, setDisplayName } = useAuth();
  const navigate = useNavigate();
  const [name, setName] = useState('My friend group');
  const [title, setTitle] = useState('Ranking Our Friend Group');
  const [me, setMe] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const requestId = useRef(newRequestId());

  useEffect(() => {
    if (open) {
      setMe(displayName);
      setError(null);
      requestId.current = newRequestId();
    }
  }, [open, displayName]);

  const submit = async () => {
    const err = firstError(boardNameSchema.safeParse(name)) ?? firstError(titleSchema.safeParse(title)) ?? firstError(displayNameSchema.safeParse(me));
    if (err) return setError(err);
    setBusy(true);
    setError(null);
    try {
      const id = await api.createBoard(name.trim(), title.trim(), me.trim(), requestId.current);
      setDisplayName(me.trim());
      onClose();
      navigate(`/b/${id}`);
    } catch (e) { setError(toAppError(e).message); } finally { setBusy(false); }
  };

  const blocked = !isConfigured ? 'Supabase is not configured yet. Follow the README setup, then restart the dev server.' : authError;

  return (
    <Dialog
      open={open} onClose={onClose} title="Create a board" description="You can change everything later."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={busy || loading} disabled={!!blocked || !user} onClick={() => void submit()}>Create board</Button>
        </>
      }
    >
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <Field label="Board name"><TextInput value={name} maxLength={80} onChange={(e) => setName(e.target.value)} data-autofocus /></Field>
        <Field label="What are you ranking?"><TextInput value={title} maxLength={140} onChange={(e) => setTitle(e.target.value)} /></Field>
        <Field label="Your name" hint="Friends see this in the activity feed and the viewer list."><TextInput value={me} maxLength={40} placeholder="e.g. Marco" onChange={(e) => setMe(e.target.value)} /></Field>
        {(error || blocked) && <p className="text-[13px] text-danger" role="alert">{error ?? blocked}</p>}
        <button type="submit" className="hidden" />
      </form>
    </Dialog>
  );
}
