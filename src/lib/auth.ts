import type { Provider } from '@supabase/supabase-js';
import { supabase } from './supabase';

export const OAUTH_PROVIDER: Provider = 'google';

const OAUTH_INTENT_KEY = 'ranked.oauth.intent';

/** What the browser was doing when it left for Google. */
export type OAuthIntent = 'link' | 'signin';

export const AUTH_ERRORS = {
  cancelled: 'Google sign-in was cancelled.',
  conflict:
    'That Google account is already linked to another RANKED account. Sign in with it instead.',
  notEnabled:
    'Google sign-in is not enabled for this project. Enable the Google provider and manual linking in Supabase Authentication.',
  generic: 'Sign-in failed. Please try again.',
} as const;

/** Where Supabase should send the visitor after the Google round trip. */
export function oauthRedirectUrl(path = '/signin'): string {
  return `${window.location.origin}${path}`;
}

function sessionStore(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/**
 * Remember why the browser is leaving for Google. On the way back the app uses
 * this to refresh the session (linking keeps `is_anonymous` in the current
 * token until it is refreshed) and to land on the boards page.
 */
export function rememberOAuthIntent(intent: OAuthIntent): void {
  try {
    sessionStore()?.setItem(OAUTH_INTENT_KEY, intent);
  } catch {
    /* sign-in still works without the hint */
  }
}

export function readOAuthIntent(): OAuthIntent | null {
  try {
    const value = sessionStore()?.getItem(OAUTH_INTENT_KEY);
    return value === 'link' || value === 'signin' ? value : null;
  } catch {
    return null;
  }
}

export function clearOAuthIntent(): void {
  try {
    sessionStore()?.removeItem(OAUTH_INTENT_KEY);
  } catch {
    /* preference only */
  }
}

/**
 * Start the Google OAuth flow. Guests pass `link: true` so Google is attached
 * to the anonymous account and its boards stay owned by the same user;
 * everyone else signs in to (or creates) the account behind that Google login.
 */
export async function startGoogleAuth({ link }: { link: boolean }) {
  rememberOAuthIntent(link ? 'link' : 'signin');
  const credentials = {
    provider: OAUTH_PROVIDER,
    options: { redirectTo: oauthRedirectUrl('/signin') },
  };
  return link
    ? supabase.auth.linkIdentity(credentials)
    : supabase.auth.signInWithOAuth(credentials);
}

/** True when GoTrue says this Google identity already belongs to a user. */
export function isIdentityConflict(text: string | null | undefined): boolean {
  if (!text) return false;
  return /identity[_ ]already[_ ]exists|identity[_ ]exists|already[_ ](?:linked|registered|exists)|email[_ ]exists/i.test(
    text,
  );
}

/** Turn a raw auth error into something a visitor can act on. */
export function describeAuthError(message: string): string {
  if (isIdentityConflict(message)) return AUTH_ERRORS.conflict;
  if (/not enabled|unsupported provider|provider is not enabled|manual[_ ]linking/i.test(message)) {
    return AUTH_ERRORS.notEnabled;
  }
  if (/access[_ ]denied|cancel/i.test(message)) return AUTH_ERRORS.cancelled;
  const trimmed = message.trim();
  return trimmed || AUTH_ERRORS.generic;
}
