import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Browser, type Page } from '@playwright/test';
import {
  cleanupBoardAndUser,
  createBoardViaUi,
  isLocalMode,
  localRuntime,
  selectRows,
} from './support';
import {
  googleProviderEnabled,
  openSignInPage,
  waitForAuthUser,
  type AuthUser,
} from './support/auth';
import { baseURL } from './support/runtime';
import { newGuestPage, waitForGuestSession } from './support/session';

/**
 * #6 — anonymous guest sessions and Google sign-in.
 *
 * Everything here talks to the real local Supabase Auth service; nothing mocks
 * GoTrue. The full Google round trip needs real OAuth credentials and a human
 * (or a Google test account), so those tests only run when the local stack has
 * `[auth.external.google]` configured and CI leaves them skipped. The pieces
 * that do not need Google — guest sessions, the sign-in screen, redirect-fragment
 * errors, the identity-conflict sign-in retry, and the bundle secret scan — run
 * everywhere.
 */

function uniqueSuffix(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

async function expectAnonymousGuest(page: Page, description: string): Promise<AuthUser> {
  return waitForAuthUser(page, (user) => user.is_anonymous, description);
}

test.describe('anonymous auth and Google sign-in', () => {
  test.skip(!isLocalMode(), 'This spec needs the local Supabase Auth service and service-role fixtures.');

  test('a brand-new context gets a real anonymous session and owns a board with no email', async ({ browser }) => {
    const suffix = uniqueSuffix();
    const boardName = `Anonymous board ${suffix}`;
    const guest = await newGuestPage(browser, { displayName: `Guest ${suffix}` });
    let boardId: string | null = null;

    try {
      const before = await expectAnonymousGuest(guest.page, 'anonymous guest session');
      expect(before.email).toBeFalsy();
      expect(before.email_confirmed_at).toBeFalsy();

      const session = await waitForGuestSession(guest.page);
      expect(session.userId).toBe(before.id);

      boardId = await createBoardViaUi(guest.page, {
        name: boardName,
        title: `Anonymous ranking ${suffix}`,
        displayName: `Guest ${suffix}`,
      });

      const [board] = await selectRows<{ owner_id: string }>('boards', { id: boardId });
      expect(board.owner_id).toBe(before.id);
      const [membership] = await selectRows<{ role: string }>('board_members', {
        board_id: boardId,
        user_id: before.id,
      });
      expect(membership.role).toBe('owner');

      // The header exposes the guest state: a "Sign in" link, no email, no sign-out.
      await guest.page.goto('/boards');
      await expect(guest.page.getByRole('heading', { name: 'Your boards' })).toBeVisible();
      await expect(guest.page.getByRole('link', { name: 'Sign in' })).toBeVisible();
      await expect(guest.page.getByRole('button', { name: 'Sign out' })).toHaveCount(0);
      await expect(guest.page.getByText(boardName)).toBeVisible();

      // Ownership survives a reload with the same anonymous session.
      await guest.page.reload();
      await expect(guest.page.getByText(boardName)).toBeVisible();

      const after = await expectAnonymousGuest(guest.page, 'anonymous session after reload');
      expect(after.id).toBe(before.id);
    } finally {
      await guest.context.close();
      await cleanupBoardAndUser(boardId, guest.session.userId);
    }
  });

  test('the sign-in page offers Google instead of an email form', async ({ browser }) => {
    const guest = await newGuestPage(browser);
    try {
      await openSignInPage(guest.page);
      await expect(guest.page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
      await expect(
        guest.page.getByText(/Use the same Google account on any device to get back to them\./),
      ).toBeVisible();
      await expect(guest.page.locator('input[type="email"]')).toHaveCount(0);
      await expect(guest.page.getByLabel('Email')).toHaveCount(0);

      // The guest session is only replaced after a successful Google round trip.
      const still = await expectAnonymousGuest(guest.page, 'guest before starting OAuth');
      expect(still.id).toBe(guest.session.userId);
    } finally {
      await guest.context.close();
      await cleanupBoardAndUser(null, guest.session.userId);
    }
  });

  test('a cancelled Google sign-in is readable and does not leave a spinner', async ({ browser }) => {
    const context = await browser.newContext({ baseURL: baseURL() });
    let userId: string | null = null;

    try {
      const page = await context.newPage();
      await page.goto(
        '/boards#error=access_denied&error_code=access_denied&error_description=User+denied+access',
      );
      await expect(page).toHaveURL(/\/boards/);

      await expect(page.getByText(/Google sign-in was cancelled/i)).toBeVisible({ timeout: 20_000 });
      await expect(page.getByRole('heading', { name: 'Your boards' })).toBeVisible();

      // The app stays usable: a guest session is created so the visitor is not stuck.
      const guest = await expectAnonymousGuest(page, 'guest session after a cancelled sign-in');
      userId = guest.id;
      expect(await page.getByRole('progressbar').count()).toBe(0);
    } finally {
      await context.close();
      if (userId) await cleanupBoardAndUser(null, userId);
    }
  });

  test('an existing Google account is signed into instead of linked a second time', async ({ browser }) => {
    const guest = await newGuestPage(browser);

    try {
      // The guest left for Google to link an account when it came back with the
      // identity conflict, so the intent is still 'link' in session storage.
      await guest.page.evaluate(() => sessionStorage.setItem('ranked.oauth.intent', 'link'));
      // Stop at Supabase's authorize endpoint; the real Google consent screen
      // needs credentials CI does not have.
      await guest.context.route('**/auth/v1/authorize**', (route) =>
        route.fulfill({
          status: 200,
          contentType: 'text/html',
          body: '<!doctype html><title>Authorize</title><p>Signing you in</p>',
        }),
      );

      await guest.page
        .goto(
          '/signin#error=identity_already_exists&error_code=identity_already_exists&error_description=Identity+is+already+linked+to+another+user',
        )
        .catch(() => undefined);

      // No second click: the conflict is turned straight into a sign-in, so the
      // visitor lands in the account that already owns the Google identity.
      await guest.page.waitForURL(/\/auth\/v1\/authorize/, { timeout: 20_000 });
      const authorize = new URL(guest.page.url());
      expect(authorize.searchParams.get('provider')).toBe('google');
      expect(authorize.searchParams.get('redirect_to')).toContain('/signin');
      await expect(guest.page.getByRole('button', { name: 'Sign in with Google' })).toHaveCount(0);
    } finally {
      await guest.context.close();
      await cleanupBoardAndUser(null, guest.session.userId);
    }
  });

  test('Continue with Google starts the provider redirect', async ({ browser }) => {
    test.skip(
      !(await googleProviderEnabled()),
      'Set [auth.external.google] and SUPABASE_AUTH_EXTERNAL_GOOGLE_CLIENT_SECRET before running this test.',
    );

    const guest = await newGuestPage(browser);
    try {
      const before = await expectAnonymousGuest(guest.page, 'anonymous guest before Google');

      // Keep the test offline: stop at Google's domain and inspect the authorize URL.
      await guest.page.route('https://accounts.google.com/**', (route) =>
        route.fulfill({
          status: 200,
          contentType: 'text/html',
          body: '<!doctype html><title>Google</title><p>Google sign-in</p>',
        }),
      );

      await openSignInPage(guest.page);
      await guest.page.getByRole('button', { name: 'Continue with Google' }).click();
      await guest.page.waitForURL(/accounts\.google\.com/);

      const url = new URL(guest.page.url());
      expect(url.searchParams.get('client_id')).toBeTruthy();
      expect(url.searchParams.get('redirect_uri')).toContain('/auth/v1/callback');
      expect(url.searchParams.get('state')).toBeTruthy();
      expect(before.is_anonymous).toBe(true);
    } finally {
      await guest.context.close();
      await cleanupBoardAndUser(null, guest.session.userId);
    }
  });

  test('the built client bundle contains only the public key, never the service role or cleanup secret', async () => {
    test.setTimeout(120_000);
    const runtime = localRuntime();
    const root = process.cwd();
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ranked-bundle-'));
    const cleanupSentinel = `e2e-cleanup-${uniqueSuffix()}`;

    try {
      const viteBin = path.join(root, 'node_modules', 'vite', 'bin', 'vite.js');
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        VITE_SUPABASE_URL: runtime.apiUrl,
        VITE_SUPABASE_ANON_KEY: runtime.anonKey,
        CLEANUP_SECRET: cleanupSentinel,
      };
      // Keep privileged credentials out of the build process entirely.
      for (const key of Object.keys(env)) {
        if (key.startsWith('E2E_SUPABASE_') || key === 'SUPABASE_SERVICE_ROLE_KEY') delete env[key];
      }

      execFileSync(process.execPath, [viteBin, 'build', '--outDir', outDir, '--emptyOutDir'], {
        cwd: root,
        env,
        stdio: 'pipe',
        timeout: 180_000,
      });

      const files: string[] = [];
      const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else files.push(full);
        }
      };
      walk(outDir);

      const text = files
        .filter((file) => /\.(?:js|css|html|json|svg|txt)$/i.test(file))
        .map((file) => fs.readFileSync(file, 'utf8'))
        .join('\n');

      expect(text.length).toBeGreaterThan(100_000);
      // The public key is inlined, proving the build actually saw VITE_* values.
      expect(text).toContain(runtime.anonKey);
      // Privileged credentials and server-only secrets must never be inlined.
      expect(text).not.toContain(runtime.serviceRoleKey);
      // Match a real secret value, not the `sb_secret_` prefix that the SDK's
      // key-format detector contains as a literal.
      expect(text).not.toMatch(/sb_secret_[A-Za-z0-9_-]{16,}/);
      expect(text).not.toContain('CLEANUP_SECRET');
      expect(text).not.toContain(cleanupSentinel);
      expect(text).not.toContain('E2E_SUPABASE_SERVICE_ROLE_KEY');
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });
});
