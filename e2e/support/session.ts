import { expect, type Browser, type BrowserContextOptions, type Page } from '@playwright/test';
import { baseURL } from './runtime';

export interface GuestSession {
  accessToken: string;
  userId: string;
  refreshToken: string;
  expiresAt: number;
}

export interface GuestPage {
  context: import('@playwright/test').BrowserContext;
  page: Page;
  session: GuestSession;
}

/**
 * Read the Supabase session that the app persisted for this browser context.
 * Each Playwright context has its own localStorage, so guests are isolated.
 */
export async function getSession(page: Page): Promise<GuestSession | null> {
  const raw = await page.evaluate(() => {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key && key.startsWith('sb-') && key.endsWith('-auth-token')) {
        return localStorage.getItem(key);
      }
    }
    return null;
  });
  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw) as {
      access_token?: string;
      refresh_token?: string;
      expires_at?: number;
      user?: { id?: string };
      currentSession?: {
        access_token?: string;
        refresh_token?: string;
        expires_at?: number;
        user?: { id?: string };
      };
    };
    const session = parsed.currentSession ?? parsed;
    if (!session.access_token || !session.user?.id) return null;
    return {
      accessToken: session.access_token,
      refreshToken: session.refresh_token ?? '',
      expiresAt: session.expires_at ?? 0,
      userId: session.user.id,
    };
  } catch {
    return null;
  }
}

/** Wait until AuthProvider has created (or restored) an anonymous session. */
export async function waitForGuestSession(page: Page): Promise<GuestSession> {
  await expect
    .poll(async () => (await getSession(page))?.accessToken ?? null, {
      message: 'waiting for the guest session to be stored by the app',
      timeout: 20_000,
    })
    .not.toBeNull();

  const session = await getSession(page);
  if (!session) throw new Error('Guest session was not created.');
  return session;
}

/**
 * Open the landing page in a fresh, isolated browser context and wait for the
 * app's anonymous session. Every call gets its own guest user.
 */
export async function newGuestPage(
  browser: Browser,
  options: {
    displayName?: string;
    contextOptions?: BrowserContextOptions;
  } = {},
): Promise<GuestPage> {
  const displayName = options.displayName ?? `Guest ${Math.random().toString(36).slice(2, 8)}`;
  const context = await browser.newContext({
    baseURL: baseURL(),
    ...options.contextOptions,
  });
  await context.addInitScript((name) => {
    try {
      localStorage.setItem('ranked.displayName', name);
    } catch {
      /* storage can be unavailable in odd environments */
    }
  }, displayName);

  const page = await context.newPage();
  await page.goto('/');
  await expect(page.getByRole('heading', { name: /Your friends\./ }).first()).toBeVisible();
  const session = await waitForGuestSession(page);
  return { context, page, session };
}
