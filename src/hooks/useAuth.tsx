import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { User } from '@supabase/supabase-js';
import { supabase } from '@/lib/supabase';
import { isConfigured } from '@/lib/env';
import {
  AUTH_ERRORS,
  clearOAuthIntent,
  describeAuthError,
  isIdentityConflict,
  readOAuthIntent,
  startGoogleAuth,
} from '@/lib/auth';

interface AuthCtx {
  user: User | null;
  /** true for guest sessions (no Google account linked yet) */
  isAnonymous: boolean;
  loading: boolean;
  error: string | null;
  displayName: string;
  setDisplayName: (name: string) => void;
  clearError: () => void;
  retry: () => void;
  signOut: () => Promise<void>;
}

const Ctx = createContext<AuthCtx | null>(null);
const NAME_KEY = 'ranked.displayName';

function readName(): string {
  try {
    return localStorage.getItem(NAME_KEY) ?? '';
  } catch {
    return '';
  }
}

/**
 * Google OAuth redirects with an error in the URL fragment
 * (`#error=access_denied&error_code=...`). supabase-js reports that to its
 * initializer but `getSession()` hides it, which used to leave the visitor
 * silently signed in as a new guest. Read it ourselves before the client
 * initializes. The fragment is deliberately left in place: React StrictMode
 * runs this effect twice, and stripping it would hide the message from the
 * second pass. Valid redirects carry `access_token` and are not errors.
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

  const raw = [error, code, description].filter(Boolean).join(' ');
  if (isIdentityConflict(raw)) return AUTH_ERRORS.conflict;
  if (/access[_ ]denied|cancel/i.test(raw)) return AUTH_ERRORS.cancelled;
  return description || AUTH_ERRORS.generic;
}

/**
 * Visitors get a Supabase anonymous (guest) session so joining needs no sign-up.
 * A guest can keep their boards by linking a Google account (see SignInPage)
 * and sign in again on any device.
 * All authorisation still happens in Postgres through board membership + RLS.
 */
export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(isConfigured);
  const [error, setError] = useState<string | null>(null);
  const [displayName, setName] = useState(readName);
  const [attempt, setAttempt] = useState(0);
  // True while a link conflict is being recovered by signing in, so React
  // StrictMode's second effect pass neither starts a second redirect nor
  // flashes the conflict prompt.
  const recoveredConflict = useRef(false);

  useEffect(() => {
    if (!isConfigured) return;
    let cancelled = false;
    const linkError = readLinkError();
    const oauthIntent = readOAuthIntent();
    const conflict = linkError === AUTH_ERRORS.conflict;
    if (!conflict) recoveredConflict.current = false;

    // A guest who tried to attach a Google identity that already belongs to a
    // RANKED account should be signed into that account, not asked to press a
    // second "Sign in with Google". startGoogleAuth() stores the 'signin'
    // intent synchronously, so StrictMode's next effect pass leaves the flow
    // alone and the return trip lands on /boards like any other sign-in.
    if (conflict && oauthIntent === 'link') {
      recoveredConflict.current = true;
      void startGoogleAuth({ link: false })
        .then(({ error: retryError }) => {
          if (retryError && !cancelled) {
            setError(describeAuthError(retryError.message));
            setLoading(false);
          }
        })
        .catch((e: unknown) => {
          if (!cancelled) {
            setError(describeAuthError((e as { message?: string })?.message ?? ''));
            setLoading(false);
          }
        });
    }

    setLoading(true);
    setError(null);

    (async () => {
      try {
        // getSession waits for an OAuth redirect (#access_token=...) to be processed first
        const { data } = await supabase.auth.getSession();
        let session = data.session;
        if (!session) {
          const res = await supabase.auth.signInAnonymously();
          if (res.error) throw res.error;
          session = res.data.session;
        } else if (oauthIntent === 'link' && !conflict) {
          // Linking a Google identity makes the user permanent at once, but the
          // access token can still claim `is_anonymous` until it is refreshed.
          const refreshed = await supabase.auth.refreshSession();
          if (!refreshed.error) session = refreshed.data.session ?? session;
        }
        if (!cancelled) {
          setUser(session?.user ?? null);
          if (linkError && !recoveredConflict.current) {
            clearOAuthIntent();
            setError(linkError);
          }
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

  const clearError = useCallback(() => setError(null), []);

  const value = useMemo<AuthCtx>(
    () => ({
      user,
      isAnonymous: !!user?.is_anonymous,
      loading,
      error,
      displayName,
      setDisplayName,
      clearError,
      retry: () => setAttempt((a) => a + 1),
      signOut,
    }),
    [user, loading, error, displayName, setDisplayName, clearError, signOut],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth(): AuthCtx {
  const v = useContext(Ctx);
  if (!v) throw new Error('useAuth must be used inside AuthProvider');
  return v;
}