import { setTimeout as sleep } from 'node:timers/promises';
import { expect, type Page } from '@playwright/test';
import { getSession } from './session';
import { baseURL, localRuntime } from './runtime';
import { clearMailpit, mailpitMessage, waitForMailpitMessage, type MailpitMessage } from './mailpit';

/**
 * Auth helpers for the real local Supabase Auth service.
 *
 * These helpers never mock GoTrue: sessions come from the browser's stored
 * Supabase session, user state comes from `/auth/v1/user`, and links come from
 * the Mailpit inbox that the local stack uses as its SMTP server.
 */

export interface AuthUser {
  id: string;
  email: string | null;
  is_anonymous: boolean;
  email_confirmed_at?: string | null;
}

export interface AuthSettings {
  mailer_autoconfirm?: boolean;
  external?: { anonymous_users?: boolean; email?: boolean };
}

export type EmailRequest =
  | { kind: 'auto-confirmed'; email: string }
  | { kind: 'email-sent'; email: string };

export interface AuthEmail {
  message: MailpitMessage;
  link: string;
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

/** Local GoTrue settings, including whether email confirmations are required. */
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

/** Open `/signin` and wait for the guest form (or fail if this page is already signed in). */
export async function openSignInPage(page: Page): Promise<void> {
  await page.goto('/signin');
  await expect(page.getByRole('heading', { name: 'Keep your boards' })).toBeVisible();
}

/**
 * Submit an email on `/signin` and report what the provider did.
 *
 * With local email confirmations disabled (`mailer_autoconfirm`), linking a new
 * email to a guest is applied immediately and no message is sent. When
 * confirmations are enabled, the app reports "Check your email" and the caller
 * must open the link from Mailpit.
 */
export async function submitEmailLink(page: Page, email: string): Promise<EmailRequest> {
  await page.getByLabel('Email').fill(email);
  await clearMailpit();
  await page.getByRole('button', { name: 'Email me a link' }).click();

  const signedIn = page.getByRole('heading', { name: 'You are signed in' });
  const checkEmail = page.getByRole('heading', { name: 'Check your email' });
  await expect(signedIn.or(checkEmail)).toBeVisible({ timeout: 15_000 });

  if (await signedIn.isVisible()) return { kind: 'auto-confirmed', email };

  // The "Check your email" render can win the race against the USER_UPDATED
  // event when the provider auto-confirms. Treat a permanent session as
  // auto-confirmed so the caller does not wait for a message that was never sent.
  const current = await authUser(page);
  if (current && !current.is_anonymous) return { kind: 'auto-confirmed', email };
  return { kind: 'email-sent', email };
}

/** Navigate to `/signin`, submit an email, and report the outcome. */
export async function requestEmailLink(page: Page, email: string): Promise<EmailRequest> {
  await openSignInPage(page);
  return submitEmailLink(page, email);
}

function htmlToText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ');
}

/** Wait for the newest Mailpit message to `email`, then extract its verification link. */
export async function emailLinkFor(email: string, timeout = 20_000): Promise<AuthEmail> {
  const message = await waitForMailpitMessage(
    (candidate) => candidate.To.some((to) => to.Address.toLowerCase() === email.toLowerCase()),
    { timeout },
  );
  const detail = await mailpitMessage(message.ID);
  const text = typeof detail.Text === 'string' && detail.Text.trim()
    ? detail.Text
    : htmlToText(typeof detail.HTML === 'string' ? detail.HTML : '');
  const match = text.match(/https?:\/\/[^\s"'<>]+/);
  if (!match) throw new Error(`No link found in the Mailpit message "${message.Subject}".`);
  return { message, link: match[0].replace(/&amp;/g, '&') };
}

/** Open a link from Mailpit in the current context and wait for the app redirect. */
export async function openEmailLink(page: Page, link: string): Promise<void> {
  await page.goto(link);
  await expect(page).toHaveURL(/\/boards(?:\/)?(?:[?#]|$)/);
}

/** URL of the real GoTrue verification endpoint with a deliberately bad token. */
export function invalidMagicLinkUrl(): string {
  const runtime = localRuntime();
  const redirect = `${baseURL()}/boards`;
  const params = new URLSearchParams({
    token: 'e2e-invalid-or-expired-token',
    type: 'magiclink',
    redirect_to: redirect,
  });
  return `${runtime.apiUrl}/auth/v1/verify?${params.toString()}`;
}
