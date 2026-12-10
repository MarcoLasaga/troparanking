import { useState } from 'react';
import { Link } from 'react-router-dom';
import { LogOut, Mail, MailCheck } from 'lucide-react';
import { supabase } from '@/lib/supabase';
import { useAuth } from '@/hooks/useAuth';
import { SiteHeader } from '@/components/layout/SiteHeader';
import { SetupNotice } from '@/components/layout/SetupNotice';
import { Button } from '@/components/ui/Button';
import { Field, TextInput } from '@/components/ui/Field';
import { emailSchema, firstError } from '@/lib/schemas';
import { isConfigured } from '@/lib/env';

type Sent = null | 'save' | 'signin';

export default function SignInPage() {
  const { user, isAnonymous, loading, error: authError, signOut } = useAuth();
  const [email, setEmail] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<Sent>(null);

  const submit = async () => {
    const bad = firstError(emailSchema.safeParse(email));
    if (bad) return setError(bad);
    const address = email.trim();
    const redirectTo = `${window.location.origin}/boards`;
    setBusy(true);
    setError(null);
    try {
      // 1) A guest with a NEW email: attach the email to this same guest account, so the boards made here are kept.
      if (user && isAnonymous) {
        const { data, error: linkError } = await supabase.auth.updateUser({ email: address }, { emailRedirectTo: redirectTo });
        if (!linkError) {
          // Projects with confirmations disabled apply the change immediately and
          // send no message; do not claim an email is on its way in that case.
          if (data.user && !data.user.is_anonymous && data.user.email_confirmed_at) {
            setSent(null);
            return;
          }
          return setSent('save');
        }
        if (!/already|registered|exists/i.test(linkError.message)) throw linkError;
        // the email already belongs to an account: fall through and sign in to it instead
      }
      // 2) An email that already has an account (or no guest session): send a sign-in link.
      const { error: otpError } = await supabase.auth.signInWithOtp({
        email: address,
        options: { emailRedirectTo: redirectTo, shouldCreateUser: true },
      });
      if (otpError) throw otpError;
      setSent('signin');
    } catch (e) {
      const msg = (e as { message?: string })?.message ?? 'Could not send the email.';
      setError(/rate limit|too many|seconds/i.test(msg) ? 'Too many emails requested. Wait a minute and try again.' : msg);
    } finally {
      setBusy(false);
    }
  };

  const signedIn = !!user && !isAnonymous;

  return (
    <>
      <SiteHeader />
      {!isConfigured ? (
        <SetupNotice />
      ) : (
        <main className="mx-auto flex min-h-[70dvh] max-w-md flex-col justify-center gap-5 px-6 py-10">
          {signedIn ? (
            <>
              <MailCheck size={22} className="text-muted" />
              <div>
                <h1 className="text-3xl font-semibold tracking-[-0.03em]">You are signed in</h1>
                <p className="mt-2 text-sm text-muted">{user?.email}</p>
                <p className="mt-2 text-sm text-muted">Your boards follow this account on every device where you sign in.</p>
              </div>
              <div className="flex gap-2">
                <Link to="/boards"><Button variant="primary" size="lg">Your boards</Button></Link>
                <Button size="lg" icon={<LogOut size={16} />} onClick={() => void signOut()}>Sign out</Button>
              </div>
            </>
          ) : sent ? (
            <>
              <MailCheck size={22} className="text-muted" />
              <div>
                <h1 className="text-3xl font-semibold tracking-[-0.03em]">Check your email</h1>
                <p className="mt-2 text-sm leading-relaxed text-muted">
                  We sent a link to <span className="font-medium text-fg">{email.trim()}</span>.{' '}
                  {sent === 'save'
                    ? 'Open it to confirm. The boards you made in this browser stay yours, and you can sign in with this email anywhere.'
                    : 'Open it to sign in. It also works if you open it on this device.'}
                </p>
                <p className="mt-2 text-xs text-muted">Nothing arrived? Check spam, or wait a minute and try again.</p>
              </div>
              <Button variant="ghost" onClick={() => setSent(null)}>Use a different email</Button>
            </>
          ) : (
            <>
              {authError && <p role="alert" className="text-sm text-danger">{authError}</p>}
              <Mail size={22} className="text-muted" />
              <div>
                <h1 className="text-3xl font-semibold tracking-[-0.03em]">Keep your boards</h1>
                <p className="mt-2 text-sm leading-relaxed text-muted">
                  Enter your email and we will send you a link. No password. Use the same email on any browser or phone to get back to your boards.
                </p>
              </div>
              <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
                <Field label="Email" error={error}>
                  <TextInput
                    type="email" autoComplete="email" inputMode="email" placeholder="you@example.com" autoFocus
                    value={email} onChange={(e) => { setEmail(e.target.value); setError(null); }}
                  />
                </Field>
                <Button type="submit" variant="primary" size="lg" loading={busy || loading} disabled={!user}>Email me a link</Button>
              </form>
              <p className="text-xs leading-relaxed text-muted">
                Already made boards on this browser? Use the same email you want to keep them under. If that email already has an account, you will be signed into that account instead.
              </p>
            </>
          )}
        </main>
      )}
    </>
  );
}