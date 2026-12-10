import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import {
  cleanupBoardAndUser,
  countRows,
  createBoardViaRpc,
  createBoardViaUi,
  isLocalMode,
  localRuntime,
  selectRows,
} from './support';
import {
  authSettings,
  emailLinkFor,
  invalidMagicLinkUrl,
  openEmailLink,
  openSignInPage,
  requestEmailLink,
  submitEmailLink,
  waitForAuthUser,
  waitForSignedIn,
  type AuthUser,
} from './support/auth';
import { baseURL } from './support/runtime';
import { newGuestPage, waitForGuestSession, type GuestPage } from './support/session';

/**
 * #6 — anonymous guest sessions, email linking, and magic-link sign-in.
 *
 * Everything here talks to the real local Supabase Auth service and reads real
 * mail from Mailpit. Nothing mocks GoTrue.
 *
 * Local-stack caveat: `supabase/config.toml` leaves email confirmations off, so
 * for a brand-new email `updateUser` is auto-confirmed and no message is sent.
 * The linking test therefore branches on `/auth/v1/settings.mailer_autoconfirm`:
 * with confirmations enabled (as in production) it reads and opens the
 * confirmation from Mailpit; with them disabled it asserts the immediate
 * promotion. Fresh-context sign-in and the existing-email path always use a
 * real Mailpit magic link.
 */

function uniqueSuffix(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function guestEmail(suffix: string): string {
  return `guest+${suffix}@example.com`;
}

interface LinkedAccount {
  guest: GuestPage;
  boardId: string;
  boardName: string;
  email: string;
  user: AuthUser;
}

/**
 * Create a guest, give it a board, and attach an email. With confirmations
 * enabled this reads and opens the confirmation from Mailpit; with local
 * autoconfirm the promotion happens immediately.
 */
async function createLinkedAccount(browser: Browser, suffix: string): Promise<LinkedAccount> {
  const email = guestEmail(suffix);
  const boardName = `Auth board ${suffix}`;
  const guest = await newGuestPage(browser, { displayName: `Auth owner ${suffix}` });
  const boardId = await createBoardViaRpc(guest.page, {
    name: boardName,
    title: `Who is ${suffix}?`,
    displayName: `Auth owner ${suffix}`,
  });

  const request = await requestEmailLink(guest.page, email);
  if (request.kind === 'email-sent') {
    test.info().annotations.push({
      type: 'email-confirmation',
      description: 'Email confirmations are enabled; opened the linking confirmation from Mailpit.',
    });
    const mail = await emailLinkFor(email);
    expect(mail.message.Subject).toMatch(/confirm|email/i);
    await openEmailLink(guest.page, mail.link);
  } else {
    test.info().annotations.push({
      type: 'email-confirmation',
      description:
        'Local Supabase has mailer_autoconfirm=true, so linking this new email was applied without a confirmation message.',
    });
  }

  const user = await waitForSignedIn(guest.page, email);
  return { guest, boardId, boardName, email, user };
}

async function expectAnonymousGuest(page: Page, description: string): Promise<AuthUser> {
  return waitForAuthUser(page, (user) => user.is_anonymous, description);
}

test.describe('anonymous auth and email linking', () => {
  test.skip(!isLocalMode(), 'This spec needs the local Supabase Auth service, service-role fixtures, and Mailpit.');

  test('a brand-new context gets a real anonymous session and owns a board with no email', async ({ browser }) => {
    const suffix = uniqueSuffix();
    const boardName = `Anonymous board ${suffix}`;
    const guest = await newGuestPage(browser, { displayName: `Guest ${suffix}` });
    let boardId: string | null = null;

    try {
      const settings = await authSettings();
      expect(settings.external?.anonymous_users).toBe(true);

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

  test('"Keep your boards" promotes the guest and keeps its board ownership', async ({ browser }) => {
    const suffix = uniqueSuffix();
    const email = guestEmail(suffix);
    const boardName = `Keep board ${suffix}`;
    const guest = await newGuestPage(browser, { displayName: `Keep owner ${suffix}` });
    let boardId: string | null = null;

    try {
      boardId = await createBoardViaRpc(guest.page, {
        name: boardName,
        title: `Keep ranking ${suffix}`,
        displayName: `Keep owner ${suffix}`,
      });

      const before = await expectAnonymousGuest(guest.page, 'anonymous guest before linking');
      expect(before.email).toBeFalsy();

      const request = await requestEmailLink(guest.page, email);
      if (request.kind === 'email-sent') {
        // Confirmations are enabled: the promotion only happens after the link.
        const mail = await emailLinkFor(email);
        expect(mail.message.Subject).toMatch(/confirm|email/i);
        await openEmailLink(guest.page, mail.link);
      } else {
        // Local autoconfirm: no email exists, the account is already permanent.
        test.info().annotations.push({
          type: 'email-confirmation',
          description:
            'Local Supabase auto-confirmed the email change (mailer_autoconfirm=true); no Mailpit confirmation is sent.',
        });
      }

      const after = await waitForSignedIn(guest.page, email);
      expect(after.id).toBe(before.id); // same account, not a duplicate
      expect(after.is_anonymous).toBe(false);
      expect(after.email?.toLowerCase()).toBe(email);
      expect(after.email_confirmed_at).toBeTruthy();

      // The board is still owned and still lists for the same user id.
      const [board] = await selectRows<{ owner_id: string }>('boards', { id: boardId });
      expect(board.owner_id).toBe(before.id);
      const [membership] = await selectRows<{ role: string }>('board_members', {
        board_id: boardId,
        user_id: before.id,
      });
      expect(membership.role).toBe('owner');

      await guest.page.goto('/boards');
      await expect(guest.page.getByRole('heading', { name: 'Your boards' })).toBeVisible();
      await expect(guest.page.getByText(boardName)).toBeVisible();
      await expect(guest.page.getByRole('button', { name: 'Sign out' })).toBeVisible();
      await expect(guest.page.getByRole('link', { name: 'Sign in' })).toHaveCount(0);
      await expect(guest.page.getByText(email).first()).toBeVisible();
    } finally {
      await guest.context.close();
      await cleanupBoardAndUser(boardId, guest.session.userId);
    }
  });

  test('sign out, then magic-link sign-in from a fresh context restores the board', async ({ browser }) => {
    const suffix = uniqueSuffix();
    const account = await createLinkedAccount(browser, suffix);
    let context2: BrowserContext | null = null;
    let replacementGuestId: string | null = null;

    try {
      // Sign out in the original browser: the app replaces the session with a new guest.
      await account.guest.page.locator('header').getByRole('button', { name: 'Sign out' }).click();
      await expect(account.guest.page.getByRole('link', { name: 'Sign in' })).toBeVisible();
      const replacement = await waitForAuthUser(
        account.guest.page,
        (user) => user.is_anonymous && user.id !== account.user.id,
        'a replacement anonymous guest after sign out',
      );
      replacementGuestId = replacement.id;
      await account.guest.page.goto('/boards');
      await expect(account.guest.page.getByText('You are not on any boards yet.')).toBeVisible();
      await expect(account.guest.page.getByText(account.boardName)).toHaveCount(0);

      // A brand-new context starts with no cookies and no localStorage.
      context2 = await browser.newContext({ baseURL: baseURL() });
      expect(await context2.cookies()).toHaveLength(0);
      const page2 = await context2.newPage();
      await page2.goto('/signin');
      await expect(page2.getByRole('heading', { name: 'Keep your boards' })).toBeVisible();

      const freshGuest = await waitForGuestSession(page2);
      expect(freshGuest.userId).not.toBe(account.user.id);

      // The email already belongs to an account, so the app sends a sign-in link.
      const request = await requestEmailLink(page2, account.email);
      expect(request.kind).toBe('email-sent'); // updateUser fails, then signInWithOtp runs

      const mail = await emailLinkFor(account.email);
      expect(mail.message.Subject).toMatch(/sign-in link/i);
      await openEmailLink(page2, mail.link);

      const restored = await waitForSignedIn(page2, account.email);
      expect(restored.id).toBe(account.user.id);
      await expect(page2.getByRole('heading', { name: 'Your boards' })).toBeVisible();
      await expect(page2.getByText(account.boardName)).toBeVisible();
      await expect(page2.getByText(account.email).first()).toBeVisible();

      const [board] = await selectRows<{ owner_id: string }>('boards', { id: account.boardId });
      expect(board.owner_id).toBe(account.user.id);
    } finally {
      if (context2) await context2.close();
      await account.guest.context.close();
      await cleanupBoardAndUser(account.boardId, account.user.id);
      if (replacementGuestId) await cleanupBoardAndUser(null, replacementGuestId);
    }
  });

  test('an existing email signs into that account instead of duplicating the guest', async ({ browser }) => {
    const suffix = uniqueSuffix();
    const account = await createLinkedAccount(browser, `${suffix}-a`);
    const guestB = await newGuestPage(browser, { displayName: `Second guest ${suffix}` });
    const boardBName = `Stranded board ${suffix}`;
    let boardBId: string | null = null;

    try {
      boardBId = await createBoardViaRpc(guestB.page, {
        name: boardBName,
        title: `Second ranking ${suffix}`,
        displayName: `Second guest ${suffix}`,
      });
      const guestBUser = await expectAnonymousGuest(guestB.page, 'second guest before sign-in');

      await openSignInPage(guestB.page);
      await expect(
        guestB.page.getByText(/If that email already has an account, you will be signed into that account instead\./),
      ).toBeVisible();

      // The provider rejects attaching an existing email to a guest; the page
      // falls back to a magic link for that account.
      const request = await submitEmailLink(guestB.page, account.email);
      expect(request.kind).toBe('email-sent');
      await expect(
        guestB.page.getByText(/Open it to sign in\. It also works if you open it on this device\./),
      ).toBeVisible();

      const mail = await emailLinkFor(account.email);
      expect(mail.message.Subject).toMatch(/sign-in link/i);
      await openEmailLink(guestB.page, mail.link);

      const signedIn = await waitForSignedIn(guestB.page, account.email);
      expect(signedIn.id).toBe(account.user.id);
      expect(signedIn.id).not.toBe(guestBUser.id);

      // The existing account's board is listed; the guest's board is not merged in.
      await expect(guestB.page.getByRole('heading', { name: 'Your boards' })).toBeVisible();
      await expect(guestB.page.getByText(account.boardName)).toBeVisible();
      await expect(guestB.page.getByText(boardBName)).toHaveCount(0);

      const [boardA] = await selectRows<{ owner_id: string }>('boards', { id: account.boardId });
      expect(boardA.owner_id).toBe(account.user.id);
      const [boardB] = await selectRows<{ owner_id: string }>('boards', { id: boardBId });
      expect(boardB.owner_id).toBe(guestBUser.id);
      expect(
        await countRows('board_members', { board_id: boardBId, user_id: account.user.id }),
      ).toBe(0);
    } finally {
      await guestB.context.close();
      await account.guest.context.close();
      await cleanupBoardAndUser(boardBId, guestB.session.userId);
      await cleanupBoardAndUser(account.boardId, account.user.id);
    }
  });

  test('an invalid or expired magic link is readable and does not leave a spinner', async ({ browser }) => {
    const context = await browser.newContext({ baseURL: baseURL() });
    let userId: string | null = null;

    try {
      const page = await context.newPage();
      await page.goto(invalidMagicLinkUrl());
      await expect(page).toHaveURL(/\/boards/);

      // GoTrue redirects with #error=access_denied&error_code=otp_expired...
      await expect(page.getByText(/invalid or has expired/i)).toBeVisible({ timeout: 20_000 });
      await expect(page.getByRole('heading', { name: 'Your boards' })).toBeVisible();

      // The app stays usable: a guest session is created so the visitor is not stuck.
      const guest = await expectAnonymousGuest(page, 'guest session after a failed link');
      userId = guest.id;
      expect(await page.getByRole('progressbar').count()).toBe(0);
    } finally {
      await context.close();
      if (userId) await cleanupBoardAndUser(null, userId);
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
