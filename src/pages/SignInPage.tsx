import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { LogIn, LogOut, UserCheck } from 'lucide-react';
import { useAuth } from '@/hooks/useAuth';
import { SiteHeader } from '@/components/layout/SiteHeader';
import { SetupNotice } from '@/components/layout/SetupNotice';
import { Button } from '@/components/ui/Button';
import { GoogleIcon } from '@/components/ui/GoogleIcon';
import { isConfigured } from '@/lib/env';
import {
  clearOAuthIntent,
  describeAuthError,
  isIdentityConflict,
  readOAuthIntent,
  startGoogleAuth,
} from '@/lib/auth';

export default function SignInPage() {
  const { user, isAnonymous, loading, error: authError, clearError, signOut } = useAuth();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const signedIn = !!user && !isAnonymous;

  // A successful Google round trip lands back here; send the visitor on to their boards.
  useEffect(() => {
    if (!signedIn || !readOAuthIntent()) return;
    clearOAuthIntent();
    navigate('/boards', { replace: true });
  }, [signedIn, navigate]);

  const start = async ({ link }: { link: boolean }) => {
    setBusy(true);
    setError(null);
    clearError();
    try {
      const { error: startError } = await startGoogleAuth({ link });
      if (startError) {
        clearOAuthIntent();
        setError(describeAuthError(startError.message));
        setBusy(false);
      }
      // Success redirects the browser to Google, so there is nothing else to do.
    } catch (e) {
      clearOAuthIntent();
      setError(describeAuthError((e as { message?: string })?.message ?? ''));
      setBusy(false);
    }
  };

  const message = error ?? authError;
  const conflict = isIdentityConflict(message);

  return (
    <>
      <SiteHeader />
      {!isConfigured ? (
        <SetupNotice />
      ) : signedIn ? (
        <main className="mx-auto flex min-h-[70dvh] max-w-md flex-col justify-center gap-5 px-6 py-10">
          <UserCheck size={22} className="text-muted" />
          <div>
            <h1 className="text-3xl font-semibold tracking-[-0.03em]">You are signed in</h1>
            <p className="mt-2 text-sm text-muted">{user?.email ?? 'Signed in with Google'}</p>
            <p className="mt-2 text-sm text-muted">Your boards follow this Google account on every device where you sign in.</p>
          </div>
          <div className="flex gap-2">
            <Link to="/boards"><Button variant="primary" size="lg">Your boards</Button></Link>
            <Button size="lg" icon={<LogOut size={16} />} onClick={() => void signOut()}>Sign out</Button>
          </div>
        </main>
      ) : (
        <main className="mx-auto flex min-h-[70dvh] max-w-md flex-col justify-center gap-5 px-6 py-10">
          <LogIn size={22} className="text-muted" />
          <div>
            <h1 className="text-3xl font-semibold tracking-[-0.03em]">Keep your boards</h1>
            <p className="mt-2 text-sm leading-relaxed text-muted">
              {conflict
                ? 'This browser keeps its guest boards. Sign in with the Google account that already owns your RANKED account.'
                : 'Continue with Google to save the boards you made in this browser. Use the same Google account on any device to get back to them.'}
            </p>
          </div>

          {message && <p role="alert" className="text-sm text-danger">{message}</p>}

          <div className="flex flex-col gap-2">
            {conflict ? (
              <>
                <Button
                  variant="primary"
                  size="lg"
                  loading={busy}
                  disabled={loading}
                  icon={<GoogleIcon />}
                  onClick={() => void start({ link: false })}
                >
                  Sign in with Google
                </Button>
                <Button variant="ghost" onClick={() => void start({ link: true })} disabled={busy || loading}>
                  Use a different Google account
                </Button>
              </>
            ) : (
              <Button
                variant="primary"
                size="lg"
                loading={busy}
                disabled={loading}
                icon={<GoogleIcon />}
                onClick={() => void start({ link: !!user && isAnonymous })}
              >
                Continue with Google
              </Button>
            )}
          </div>

          <p className="text-xs leading-relaxed text-muted">
            No password. If that Google account is already linked to a RANKED account, we will offer to sign you in
            to that account; boards made as a guest in this browser stay on the guest account.
          </p>
        </main>
      )}
    </>
  );
}
