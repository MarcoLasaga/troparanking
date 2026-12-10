import { setTimeout as sleep } from 'node:timers/promises';
import { expect, type Page } from '@playwright/test';
import { getSession } from './session';
import { localRuntime } from './runtime';

/**
 * Auth helpers for the real local Supabase Auth service.
 *
 * These helpers never mock GoTrue: sessions come from the browser's stored
 * Supabase session and user state comes from `/auth/v1/user`.
 */

export interface AuthUser {
  id: string;
  email: string | null;
  is_anonymous: boolean;
  email_confirmed_at?: string | null;
}

export interface AuthSettings {
  mailer_autoconfirm?: boolean;
  external?: { anonymous_users?: boolean; email?: boolean; google?: boolean };
}

/** Current auth user as GoTrue sees it (not just the copy stored in localStorage). */
export async function authUser(page: Page): Promise<AuthUser | null> {
  let session;
  try {
    session = await getSession(page);
  } catch {
    // The page may be navigating while we poll.
    return null;
  }
  if (!session) return null;

  const runtime = localRuntime();
  const response = await fetch(`${runtime.apiUrl}/auth/v1/user`, {
    headers: { apikey: runtime.anonKey, authorization: `Bearer ${session.accessToken}` },
  });
  if (!response.ok) return null;
  return (await response.json()) as AuthUser;
}

/** Poll `/auth/v1/user` until `predicate` matches. */
export async function waitForAuthUser(
  page: Page,
  predicate: (user: AuthUser) => boolean,
  description: string,
  timeout = 20_000,
): Promise<AuthUser> {
  const deadline = Date.now() + timeout;
  let last: AuthUser | null = null;
  while (Date.now() < deadline) {
    last = await authUser(page);
    if (last && predicate(last)) return last;
    await sleep(200);
  }
  throw new Error(`Timed out waiting for ${description}. Last auth user: ${JSON.stringify(last)}`);
}

/** Wait until the browser holds a permanent (non-anonymous) account, optionally with `email`. */
export async function waitForSignedIn(page: Page, email?: string): Promise<AuthUser> {
  return waitForAuthUser(
    page,
    (user) =>
      !user.is_anonymous &&
      !!user.email &&
      (email ? user.email.toLowerCase() === email.toLowerCase() : true),
    email ? `a signed-in account for ${email}` : 'a signed-in account',
  );
}

/** Local GoTrue settings, including which providers are enabled. */
export async function authSettings(): Promise<AuthSettings> {
  const runtime = localRuntime();
  const response = await fetch(`${runtime.apiUrl}/auth/v1/settings`, {
    headers: { apikey: runtime.anonKey },
  });
  if (!response.ok) {
    throw new Error(`Auth settings request failed (${response.status}): ${await response.text()}`);
  }
  return (await response.json()) as AuthSettings;
}

/** True when the local stack has Google OAuth credentials configured. */
export async function googleProviderEnabled(): Promise<boolean> {
  try {
    const settings = await authSettings();
    return settings.external?.google === true;
  } catch {
    return false;
  }
}

/** Open `/signin` and wait for the guest sign-in screen. */
export async function openSignInPage(page: Page): Promise<void> {
  await page.goto('/signin');
  await expect(page.getByRole('heading', { name: 'Keep your boards' })).toBeVisible();
}
