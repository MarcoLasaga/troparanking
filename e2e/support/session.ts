import { expect, type Browser, type BrowserContextOptions, type Page } from '@playwright/test';
import { baseURL, isLocalMode, localRuntime } from './runtime';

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

interface GuestStorageSeed {
  session: GuestSession;
  storageKey: string;
  storageValue: string;
}

interface AnonymousSignUpPayload {
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  expires_in?: number;
  expires_at?: number;
  user?: { id?: string };
}

/**
 * Create the guest through the local GoTrue API in Node and return the exact
 * localStorage entry supabase-js would have written.
 *
 * `newGuestPage` injects this through Playwright's `storageState`, so the guest
 * is ready before the app boots: tests no longer wait for an in-page sign-up
 * round trip. The browser client still validates the session (and can refresh
 * it) exactly as it would for a session it created itself.
 *
 * Local mode only: deployed mode has no local Auth service to call, so it
 * keeps using the app's own sign-in flow.
 */
async function createGuestStorageSeed(): Promise<GuestStorageSeed> {
  const runtime = localRuntime();
  // GoTrue's anonymous sign-in is `POST /auth/v1/signup` with an empty `data`
  // object; supabase-js sends the same body from `signInAnonymously()`.
  const response = await fetch(`${runtime.apiUrl}/auth/v1/signup`, {
    method: 'POST',
    headers: {
      apikey: runtime.anonKey,
      authorization: `Bearer ${runtime.anonKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ data: {}, gotrue_meta_security: {} }),
  });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(
      `Could not create an anonymous Supabase session (${response.status}): ${body}`,
    );
  }

  const payload = JSON.parse(body) as AnonymousSignUpPayload;
  const userId = payload.user?.id;
  if (!payload.access_token || !payload.refresh_token || !userId) {
    throw new Error(`Anonymous sign-up returned no session: ${body}`);
  }

  const expiresAt =
    payload.expires_at ?? Math.round(Date.now() / 1000) + (payload.expires_in ?? 3_600);
  // supabase-js stores `{ access_token, ..., expires_at, user }` under
  // `sb-<project-ref>-auth-token`, where the project ref is the first hostname
  // label of the Supabase URL. Deriving both here keeps the seed in sync with
  // whatever URL the test server was given.
  const storageKey = `sb-${new URL(runtime.apiUrl).hostname.split('.')[0]}-auth-token`;
  const storageValue = JSON.stringify({ ...payload, expires_at: expiresAt });

  return {
    session: {
      accessToken: payload.access_token,
      userId,
      refreshToken: payload.refresh_token,
      expiresAt,
    },
    storageKey,
    storageValue,
  };
}

/**
 * Open the landing page in a fresh, isolated browser context with its own
 * anonymous user.
 *
 * In local mode the guest session is created in Node and seeded into
 * localStorage before the app boots. In deployed mode the app creates it
 * through the real UI, which the helper then waits for.
 */
export async function newGuestPage(
  browser: Browser,
  options: {
    displayName?: string;
    contextOptions?: BrowserContextOptions;
  } = {},
): Promise<GuestPage> {
  const displayName = options.displayName ?? `Guest ${Math.random().toString(36).slice(2, 8)}`;
  const seed = isLocalMode() ? await createGuestStorageSeed() : null;

  const context = await browser.newContext({
    baseURL: baseURL(),
    ...(seed
      ? {
          storageState: {
            cookies: [],
            origins: [
              {
                origin: baseURL(),
                localStorage: [{ name: seed.storageKey, value: seed.storageValue }],
              },
            ],
          },
        }
      : {}),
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

  const session = seed ? seed.session : await waitForGuestSession(page);
  if (seed) {
    // Fail loudly if a supabase-js upgrade changes the storage key or shape:
    // otherwise the app would silently create a second guest and the returned
    // userId would not own the boards this test creates.
    const stored = await getSession(page);
    if (stored?.userId !== seed.session.userId) {
      await context.close();
      throw new Error(
        'The seeded guest session was not read by the app. The supabase-js storage key or session shape may have changed.',
      );
    }
  }
  return { context, page, session };
}
