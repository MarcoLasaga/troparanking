import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Users } from 'lucide-react';
import * as api from '@/lib/api';
import { useAuth } from '@/hooks/useAuth';
import { SiteHeader } from '@/components/layout/SiteHeader';
import { SetupNotice } from '@/components/layout/SetupNotice';
import { Button } from '@/components/ui/Button';
import { Field, TextInput } from '@/components/ui/Field';
import { toAppError } from '@/lib/errors';
import { displayNameSchema, firstError } from '@/lib/schemas';
import { isConfigured } from '@/lib/env';

export default function JoinPage() {
  const { token = '' } = useParams();
  const { user, loading, error: authError, displayName, setDisplayName, retry } = useAuth();
  const navigate = useNavigate();
  const [name, setName] = useState(displayName);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const join = async () => {
    const err = firstError(displayNameSchema.safeParse(name));
    if (err) return setError(err);
    setBusy(true);
    setError(null);
    try {
      const boardId = await api.redeemInvitation(token, name.trim());
      setDisplayName(name.trim());
      navigate(`/b/${boardId}`, { replace: true });
    } catch (e) {
      setError(toAppError(e).message);
    } finally { setBusy(false); }
  };

  return (
    <>
      <SiteHeader />
      {!isConfigured ? <SetupNotice /> : (
        <main className="mx-auto flex min-h-[70dvh] max-w-md flex-col justify-center gap-5 px-6">
          <Users size={22} className="text-muted" />
          <div>
            <h1 className="text-3xl font-semibold tracking-[-0.03em]">You have been invited to a board</h1>
            <p className="mt-2 text-sm text-muted">Pick the name your friends will see, then join. No account needed.</p>
          </div>
          <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void join(); }}>
            <Field label="Your name" error={error}>
              <TextInput value={name} maxLength={40} placeholder="e.g. Jess" autoFocus onChange={(e) => { setName(e.target.value); setError(null); }} />
            </Field>
            {authError && <p className="text-[13px] text-danger">{authError} <button type="button" className="underline" onClick={retry}>Try again</button></p>}
            <div className="flex gap-2">
              <Button type="submit" variant="primary" size="lg" loading={busy || loading} disabled={!user}>Join board</Button>
              <Link to="/"><Button size="lg" variant="ghost">Cancel</Button></Link>
            </div>
          </form>
        </main>
      )}
    </>
  );
}
