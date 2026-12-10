import { randomUUID } from 'node:crypto';
import { expect, type Browser, type Page, type Request } from '@playwright/test';
import { cleanupBoardAndUser, deleteUser } from './admin';
import { createBoardViaRpc, rpc, waitForBoardReady } from './boards';
import { getSession, newGuestPage, type GuestPage } from './session';
import { localRuntime } from './runtime';

/**
 * Helpers for the board-concurrency spec (D7).
 *
 * Everything here talks to the real local Supabase stack: the browser keeps its
 * own guest JWT, the two "clients" are two isolated browser contexts, and the
 * service-role client is only used for assertions and cleanup. No endpoint is
 * mocked.
 */

/** Tall enough that every tier row and card is on screen for mouse drags. */
export const CONCURRENCY_VIEWPORT = { width: 1200, height: 1400 };

export interface ConcurrencyBoard {
  id: string;
  name: string;
  title: string;
  description: string;
  settings: Record<string, unknown>;
  version: number;
  updated_at: string;
}

export interface ConcurrencyFriend {
  id: string;
  board_id: string;
  name: string;
  description: string;
  image_path: string | null;
  tier_id: string | null;
  position: number;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface ConcurrencyTier {
  id: string;
  board_id: string;
  name: string;
  label: string;
  color: string;
  position: number;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface EditorPair {
  boardId: string;
  title: string;
  suffix: string;
  owner: GuestPage;
  editor: GuestPage;
  close: () => Promise<void>;
}

export function uniqueSuffix(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

// ------------------------------------------------------------------ fixtures

/**
 * One board, two isolated editors: the owner creates it and the editor redeems
 * a real invitation. Both tabs are on the board with realtime subscriptions.
 */
export async function openEditorPair(browser: Browser, label: string): Promise<EditorPair> {
  const suffix = uniqueSuffix();
  const ownerName = `Owner ${suffix}`;
  const editorName = `Editor ${suffix}`;
  const title = `Concurrency ${label} ${suffix}`;
  const name = `E2E ${label} ${suffix}`;

  const owner = await newGuestPage(browser, {
    displayName: ownerName,
    contextOptions: { viewport: CONCURRENCY_VIEWPORT },
  });
  const boardId = await createBoardViaRpc(owner.page, { name, title, displayName: ownerName });

  const editor = await newGuestPage(browser, {
    displayName: editorName,
    contextOptions: { viewport: CONCURRENCY_VIEWPORT },
  });
  const invitations = await rpc<Array<{ token: string }>>(owner.page, 'create_invitation', {
    p_board: boardId,
    p_role: 'editor',
    p_expires_hours: 24,
    p_label: 'concurrency',
  });
  const token = invitations[0]?.token;
  if (!token) throw new Error('create_invitation did not return a token.');
  await rpc(editor.page, 'redeem_invitation', { p_token: token, p_display_name: editorName });
  await editor.page.goto(`/b/${boardId}`);
  await waitForBoardReady(editor.page, title);

  return {
    boardId,
    title,
    suffix,
    owner,
    editor,
    close: async () => {
      await owner.context.close().catch(() => undefined);
      await editor.context.close().catch(() => undefined);
      await cleanupBoardAndUser(boardId, owner.session.userId);
      await deleteUser(editor.session.userId).catch(() => undefined);
    },
  };
}

/** Reopen both tabs from the server so a test starts from confirmed state. */
export async function reloadPair(pair: EditorPair): Promise<void> {
  await Promise.all([
    pair.owner.page.reload().then(() => waitForBoardReady(pair.owner.page, pair.title)),
    pair.editor.page.reload().then(() => waitForBoardReady(pair.editor.page, pair.title)),
  ]);
}

// --------------------------------------------------------------- direct REST

async function rest<T>(
  page: Page,
  method: 'GET' | 'PATCH' | 'POST',
  path: string,
  body?: unknown,
  prefer?: string,
): Promise<T> {
  const runtime = localRuntime();
  const session = await getSession(page);
  if (!session) throw new Error('The page has no guest session; open it with newGuestPage() first.');

  const response = await fetch(`${runtime.apiUrl}${path}`, {
    method,
    headers: {
      apikey: runtime.anonKey,
      authorization: `Bearer ${session.accessToken}`,
      'content-type': 'application/json',
      ...(prefer ? { prefer } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${method} ${path} failed (${response.status}): ${text}`);
  }
  return (text ? JSON.parse(text) : null) as T;
}

export async function getBoardAs(page: Page, boardId: string): Promise<ConcurrencyBoard> {
  const rows = await rest<ConcurrencyBoard[]>(
    page,
    'GET',
    `/rest/v1/boards?id=eq.${boardId}&select=*`,
  );
  const row = rows[0];
  if (!row) throw new Error(`Board ${boardId} is not visible to this guest.`);
  return row;
}

export async function getFriendsAs(page: Page, boardId: string): Promise<ConcurrencyFriend[]> {
  return rest<ConcurrencyFriend[]>(
    page,
    'GET',
    `/rest/v1/friends?board_id=eq.${boardId}&select=*&order=position,created_at,id`,
  );
}

export async function getTiersAs(page: Page, boardId: string): Promise<ConcurrencyTier[]> {
  return rest<ConcurrencyTier[]>(
    page,
    'GET',
    `/rest/v1/tiers?board_id=eq.${boardId}&select=*&order=position,created_at,id`,
  );
}

/** The exact versioned PATCH the app sends for boards. Zero rows = stale. */
export async function patchBoardAs(
  page: Page,
  boardId: string,
  patch: Partial<Pick<ConcurrencyBoard, 'name' | 'title' | 'description' | 'settings'>>,
  expectedVersion: number,
): Promise<ConcurrencyBoard[]> {
  return rest<ConcurrencyBoard[]>(
    page,
    'PATCH',
    `/rest/v1/boards?id=eq.${boardId}&version=eq.${expectedVersion}&select=*`,
    patch,
    'return=representation',
  );
}

/** The exact versioned PATCH the app sends for friends. Zero rows = stale. */
export async function patchFriendAs(
  page: Page,
  friendId: string,
  patch: Partial<Pick<ConcurrencyFriend, 'name' | 'description' | 'image_path'>>,
  expectedVersion: number,
): Promise<ConcurrencyFriend[]> {
  return rest<ConcurrencyFriend[]>(
    page,
    'PATCH',
    `/rest/v1/friends?id=eq.${friendId}&version=eq.${expectedVersion}&select=*`,
    patch,
    'return=representation',
  );
}

/** The exact versioned PATCH the app sends for tiers. Zero rows = stale. */
export async function patchTierAs(
  page: Page,
  tierId: string,
  patch: Partial<Pick<ConcurrencyTier, 'name' | 'label' | 'color'>>,
  expectedVersion: number,
): Promise<ConcurrencyTier[]> {
  return rest<ConcurrencyTier[]>(
    page,
    'PATCH',
    `/rest/v1/tiers?id=eq.${tierId}&version=eq.${expectedVersion}&select=*`,
    patch,
    'return=representation',
  );
}

/** A plain move: the app's rawMove path, which is last-writer-wins per card. */
export async function moveFriendAs(
  page: Page,
  friendId: string,
  tierId: string | null,
  position: number,
): Promise<ConcurrencyFriend> {
  const rows = await rest<ConcurrencyFriend[]>(
    page,
    'PATCH',
    `/rest/v1/friends?id=eq.${friendId}&select=*`,
    { tier_id: tierId, position },
    'return=representation',
  );
  const row = rows[0];
  if (!row) throw new Error(`Friend ${friendId} could not be moved.`);
  return row;
}

export async function applyLayoutAs(
  page: Page,
  boardId: string,
  moves: Array<{ id: string; tier_id: string | null; position: number }>,
): Promise<void> {
  await rpc(page, 'apply_friend_layout', {
    p_board: boardId,
    p_moves: moves,
    p_action: null,
    p_meta: {},
    p_request_id: randomUUID(),
  });
}

export async function reorderTiersAs(
  page: Page,
  boardId: string,
  order: string[],
  expectedOrder: string[],
  requestId = randomUUID(),
): Promise<void> {
  await rpc(page, 'reorder_tiers', {
    p_board: boardId,
    p_order: order,
    p_expected_order: expectedOrder,
    p_request_id: requestId,
  });
}

export async function respaceTierAs(
  page: Page,
  boardId: string,
  tierId: string | null,
): Promise<ConcurrencyFriend[]> {
  return rpc<ConcurrencyFriend[]>(page, 'respace_tier', {
    p_board: boardId,
    p_tier: tierId,
    p_request_id: randomUUID(),
  });
}

// ------------------------------------------------------------ app code paths

export type AppApiResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: string; message: string };

/**
 * Run the app's own `api.updateBoard` in the page, so the lost-response
 * recovery (re-read and treat matching values as success) is exercised against
 * the real endpoint rather than re-implemented by the test.
 */
export async function appUpdateBoard(
  page: Page,
  boardId: string,
  patch: Partial<Pick<ConcurrencyBoard, 'name' | 'title' | 'description' | 'settings'>>,
  expectedVersion: number,
): Promise<AppApiResult<ConcurrencyBoard>> {
  return page.evaluate(
    async ({ boardId: id, patch: values, expectedVersion: version }) => {
      const api = (window as unknown as {
        __rankedApi?: {
          updateBoard: (
            id: string,
            patch: Record<string, unknown>,
            expectedVersion: number,
          ) => Promise<ConcurrencyBoard>;
        };
      }).__rankedApi;
      if (!api) {
        return {
          ok: false as const,
          code: 'missing_test_hook',
          message: 'The E2E build did not expose window.__rankedApi (VITE_E2E_HOOK).',
        };
      }
      try {
        const row = await api.updateBoard(id, values, version);
        return { ok: true as const, value: row };
      } catch (error) {
        const err = error as { code?: string; message?: string };
        return {
          ok: false as const,
          code: err.code ?? 'unknown',
          message: err.message ?? String(error),
        };
      }
    },
    { boardId, patch, expectedVersion },
  );
}

/** The friend equivalent of `appUpdateBoard`, for the versioned-write retry. */
export async function appUpdateFriend(
  page: Page,
  friendId: string,
  patch: Partial<Pick<ConcurrencyFriend, 'name' | 'description'>>,
  expectedVersion: number,
): Promise<AppApiResult<ConcurrencyFriend>> {
  return page.evaluate(
    async ({ friendId: id, patch: values, expectedVersion: version }) => {
      const api = (window as unknown as {
        __rankedApi?: {
          updateFriendRow: (
            id: string,
            patch: Record<string, unknown>,
            expectedVersion: number,
          ) => Promise<ConcurrencyFriend>;
        };
      }).__rankedApi;
      if (!api) {
        return {
          ok: false as const,
          code: 'missing_test_hook',
          message: 'The E2E build did not expose window.__rankedApi (VITE_E2E_HOOK).',
        };
      }
      try {
        const row = await api.updateFriendRow(id, values, version);
        return { ok: true as const, value: row };
      } catch (error) {
        const err = error as { code?: string; message?: string };
        return {
          ok: false as const,
          code: err.code ?? 'unknown',
          message: err.message ?? String(error),
        };
      }
    },
    { friendId, patch, expectedVersion },
  );
}

// ----------------------------------------------------------------------- UI

export function tierSection(page: Page, tier: string | null) {
  return tier === null
    ? page.locator('section[aria-label="Not ranked"]').first()
    : page.locator(`section[aria-label^="${tier} tier "]`).first();
}

export function card(page: Page, friendName: string) {
  return page.locator(`[aria-label^="${friendName}. Press E to edit"]`).first();
}

export function cardInTier(page: Page, friendName: string, tier: string | null) {
  return tierSection(page, tier).getByTitle(friendName, { exact: true });
}

export async function expectCardInTier(
  page: Page,
  friendName: string,
  tier: string | null,
  timeout = 15_000,
): Promise<void> {
  await expect
    .poll(async () => cardInTier(page, friendName, tier).count(), {
      message: `waiting for "${friendName}" in ${tier === null ? 'Unranked' : `${tier} tier`}`,
      timeout,
      intervals: [50, 100, 200, 500],
    })
    .toBe(1);
}

export async function waitForSaveState(
  page: Page,
  state: 'saved' | 'saving' | 'error',
  timeout = 25_000,
): Promise<void> {
  await expect(page.locator('[data-testid="save-state"]:visible').first()).toHaveAttribute(
    'data-state',
    state,
    { timeout },
  );
}

export async function openFriendDialog(page: Page, friendName: string) {
  await card(page, friendName).click();
  const dialog = page.getByRole('dialog', { name: 'Edit friend' });
  await expect(dialog).toBeVisible();
  return dialog;
}

export async function openTierDialog(page: Page, tierName: string) {
  await page.getByRole('button', { name: `Edit ${tierName} tier` }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit tier' });
  await expect(dialog).toBeVisible();
  return dialog;
}

export const toolbar = {
  undo: (page: Page) => page.locator('header').getByRole('button', { name: 'Undo (Ctrl+Z)' }),
  redo: (page: Page) => page.locator('header').getByRole('button', { name: 'Redo (Ctrl+Shift+Z)' }),
};

/** Drag a card to a tier's drop zone (appends after the last card). */
export async function dragCardToTier(
  page: Page,
  friendName: string,
  tier: string | null,
): Promise<void> {
  const source = card(page, friendName);
  const drop = tierSection(page, tier).locator('[data-container]').first();
  await expect(source).toBeVisible();
  await expect(drop).toBeVisible();

  const from = await source.boundingBox();
  const to = await drop.boundingBox();
  if (!from || !to) throw new Error(`Cannot drag "${friendName}" to ${tier ?? 'Unranked'}.`);

  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2 + 10, from.y + from.height / 2 + 2, { steps: 2 });
  await page.waitForTimeout(60);
  await page.mouse.move(to.x + Math.max(24, to.width * 0.75), to.y + to.height / 2, { steps: 12 });
  await page.waitForTimeout(80);
  await page.mouse.up();
}

/**
 * Drag a card onto a specific card. `before` drops on the left half (insert
 * before it), `after` on the right half. Used to target a tight fractional gap
 * so the client auto-respaces.
 */
export async function dragCardOnto(
  page: Page,
  friendName: string,
  targetName: string,
  side: 'before' | 'after',
): Promise<void> {
  const source = card(page, friendName);
  const target = card(page, targetName);
  await expect(source).toBeVisible();
  await expect(target).toBeVisible();

  const from = await source.boundingBox();
  const to = await target.boundingBox();
  if (!from || !to) throw new Error(`Cannot drag "${friendName}" onto "${targetName}".`);

  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2 + 10, from.y + from.height / 2 + 2, { steps: 2 });
  await page.waitForTimeout(60);
  const endX = to.x + (side === 'before' ? to.width * 0.25 : to.width * 0.75);
  await page.mouse.move(endX, to.y + to.height / 2, { steps: 12 });
  await page.waitForTimeout(80);
  await page.mouse.up();
}

/** Resolve when the first matching request fails (used to detect offline writes). */
export function nextRequestFailure(
  page: Page,
  urlIncludes: string,
  method: 'PATCH' | 'POST',
): Promise<Request> {
  return page.waitForEvent(
    'requestfailed',
    (request) => request.method() === method && request.url().includes(urlIncludes),
  );
}

/**
 * Wait for the first offline attempt to fail, but never longer than the
 * client's first retry backoff. Even if Chromium does not surface a
 * `requestfailed` event, the write is still stale by the time the retry runs.
 */
export async function settleOfflineAttempt(
  page: Page,
  failed: Promise<Request>,
  fallbackMs = 750,
): Promise<void> {
  await Promise.race([failed, page.waitForTimeout(fallbackMs)]);
}

/** Poll the database until a predicate is true (realtime may lag the response). */
export async function expectEventually<T>(
  read: () => Promise<T>,
  predicate: (value: T) => boolean,
  message: string,
  timeout = 15_000,
): Promise<T> {
  let last: T | undefined;
  await expect
    .poll(
      async () => {
        last = await read();
        return predicate(last);
      },
      { message, timeout },
    )
    .toBe(true);
  return last as T;
}
