import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { User } from '@supabase/supabase-js';
import { supabase } from '@/lib/supabase';
import { isConfigured } from '@/lib/env';

interface AuthCtx {
  user: User | null;
  /** true for guest sessions (no email linked yet) */
  isAnonymous: boolean;
  loading: boolean;
  error: string | null;
  displayName: string;
  setDisplayName: (name: string) => void;
  retry: () => void;
  signOut: () => Promise<void>;
}

const Ctx = createContext<AuthCtx | null>(null);
const NAME_KEY = 'ranked.displayName';
const LINK_ERROR = 'That sign-in link is invalid or has expired. Request a new one.';

function readName(): string {
  try {
    return localStorage.getItem(NAME_KEY) ?? '';
  } catch {
    return '';
  }
}

/**
 * Magic-link and confirmation links redirect with an error in the URL fragment
 * (`#error=access_denied&error_code=otp_expired`). supabase-js reports that to
 * its initializer but `getSession()` hides it, which used to leave the visitor
 * silently signed in as a new guest. Read it ourselves before the client
 * initializes. The fragment is deliberately left in place: React StrictMode
 * runs this effect twice, and stripping it would hide the message from the
 * second pass. Valid links carry `access_token` and are not errors.
 */
function readLinkError(): string | null {
  if (typeof window === 'undefined') return null;
  const hash = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  if (hash.get('access_token')) return null;
  const query = new URLSearchParams(window.location.search);
  const get = (key: string) => hash.get(key) ?? query.get(key);
  const description = get('error_description');
  const code = get('error_code');
  const error = get('error');

  if (!description && !code && !error) return null;

  return /expired|invalid|otp/i.test(`${description ?? ''} ${code ?? ''}`)
    ? LINK_ERROR
    : description || 'Sign-in failed. Request a new link.';
}

/**
 * Visitors get a Supabase anonymous (guest) session so joining needs no sign-up.
 * A guest can save their account with an email (see SignInPage) and sign in again on any device.
 * All authorisation still happens in Postgres through board membership + RLS.
 */
export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(isConfigured);
  const [error, setError] = useState<string | null>(null);
  const [displayName, setName] = useState(readName);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!isConfigured) return;
    let cancelled = false;
    const linkError = readLinkError();
    setLoading(true);
    setError(null);

    (async () => {
      try {
        // getSession waits for a magic-link redirect (#access_token=...) to be processed first
        const { data } = await supabase.auth.getSession();
        let session = data.session;
        if (!session) {
          const res = await supabase.auth.signInAnonymously();
          if (res.error) throw res.error;
          session = res.data.session;
        }
        if (!cancelled) {
          setUser(session?.user ?? null);
          if (linkError) setError(linkError);
        }
      } catch (e) {
        const msg = (e as { message?: string })?.message ?? 'Could not start a guest session.';
        if (!cancelled) {
          setError(
            /anonymous/i.test(msg)
              ? 'Anonymous sign-ins are disabled for this Supabase project. Enable them under Authentication -> Sign In / Providers.'
              : msg,
          );
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    const { data: sub } = supabase.auth.onAuthStateChange((event, session) => {
      if (cancelled) return;
      setUser(session?.user ?? null);
      // after signing out, start a fresh guest session so the app keeps working
      if (event === 'SIGNED_OUT') setAttempt((a) => a + 1);
    });
    return () => {
      cancelled = true;
      sub.subscription.unsubscribe();
    };
  }, [attempt]);

  const setDisplayName = useCallback((name: string) => {
    setName(name);
    try {
      localStorage.setItem(NAME_KEY, name);
    } catch {
      /* preference only */
    }
  }, []);

  const signOut = useCallback(async () => {
    await supabase.auth.signOut();
  }, []);

  const value = useMemo<AuthCtx>(
    () => ({
      user,
      isAnonymous: !!user?.is_anonymous,
      loading,
      error,
      displayName,
      setDisplayName,
      retry: () => setAttempt((a) => a + 1),
      signOut,
    }),
    [user, loading, error, displayName, setDisplayName, signOut],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth(): AuthCtx {
  const v = useContext(Ctx);
  if (!v) throw new Error('useAuth must be used inside AuthProvider');
  return v;
}