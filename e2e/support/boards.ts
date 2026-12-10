import { expect, type Browser, type Page } from '@playwright/test';
import { getSession, newGuestPage, type GuestPage } from './session';
import { localRuntime } from './runtime';
import { waitForSaveSettled } from './save';

export interface CreateBoardOptions {
  name: string;
  title: string;
  displayName: string;
  description?: string;
}

/** Call a PostgREST RPC with the page's own guest JWT (local stack only). */
export async function rpc<T = unknown>(
  page: Page,
  fn: string,
  args: Record<string, unknown>,
): Promise<T> {
  const runtime = localRuntime();
  const session = await getSession(page);
  if (!session) throw new Error('The page has no guest session; call newGuestPage() first.');

  const response = await fetch(`${runtime.apiUrl}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: {
      apikey: runtime.anonKey,
      authorization: `Bearer ${session.accessToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(args),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`RPC ${fn} failed (${response.status}): ${text}`);
  }
  return (text ? JSON.parse(text) : null) as T;
}

export function boardIdFromUrl(page: Page): string {
  const match = new URL(page.url()).pathname.match(/^\/b\/([0-9a-f-]{36})\/?$/i);
  if (!match) throw new Error(`Not on a board URL: ${page.url()}`);
  return match[1];
}

/** Wait until the board shell and its title have rendered. */
export async function waitForBoardReady(page: Page, title?: string): Promise<void> {
  await expect(page.locator('h1')).toBeVisible();
  if (title) await expect(page.locator('h1')).toContainText(title);
  await expect(page.locator('[role="tablist"][aria-label="Board view"]:visible').first()).toBeVisible();
}

/** Create a board through the real Create dialog (works on desktop and mobile). */
export async function createBoardViaUi(page: Page, options: CreateBoardOptions): Promise<string> {
  await page.goto('/');
  await page.locator('main').getByRole('button', { name: 'Create a Board' }).first().click();

  const dialog = page.getByRole('dialog', { name: 'Create a board' });
  await dialog.getByLabel('Board name').fill(options.name);
  await dialog.getByLabel('What are you ranking?').fill(options.title);
  await dialog.getByLabel('Your name').fill(options.displayName);
  await dialog.getByRole('button', { name: 'Create board' }).click();

  await page.waitForURL(/\/b\/[0-9a-f-]{36}(?:\/)?$/i);
  const boardId = boardIdFromUrl(page);
  await waitForBoardReady(page, options.title);
  return boardId;
}

/** Create a board directly through the `create_board` RPC, then open it. */
export async function createBoardViaRpc(page: Page, options: CreateBoardOptions): Promise<string> {
  const boardId = await rpc<string>(page, 'create_board', {
    p_name: options.name,
    p_title: options.title,
    p_display_name: options.displayName,
  });
  if (options.description) {
    // There is no RPC for descriptions; the owner can update the row directly.
    const session = await getSession(page);
    const runtime = localRuntime();
    const response = await fetch(`${runtime.apiUrl}/rest/v1/boards?id=eq.${boardId}`, {
      method: 'PATCH',
      headers: {
        apikey: runtime.anonKey,
        authorization: `Bearer ${session?.accessToken}`,
        'content-type': 'application/json',
        prefer: 'return=minimal',
      },
      body: JSON.stringify({ description: options.description }),
    });
    if (!response.ok) throw new Error(`Could not set description: ${await response.text()}`);
  }
  await page.goto(`/b/${boardId}`);
  await waitForBoardReady(page, options.title);
  return boardId;
}

export async function addFriendViaRpc(
  page: Page,
  boardId: string,
  name: string,
  position = Date.now(),
): Promise<void> {
  await rpc(page, 'add_friends', {
    p_board: boardId,
    p_items: [{ name, image_path: null, position }],
  });
}

function unrankedCard(page: Page, name: string) {
  return page.locator('section[aria-label="Not ranked"]').getByTitle(name);
}

async function openAddFriendsDialog(page: Page) {
  const desktopButton = page.getByRole('button', { name: 'Add friend', exact: true });
  if (await desktopButton.isVisible().catch(() => false)) {
    await desktopButton.click();
  } else {
    await page
      .getByRole('navigation', { name: 'Board actions' })
      .getByRole('button', { name: 'Add', exact: true })
      .click();
  }
  const dialog = page.getByRole('dialog', { name: 'Add friends' });
  await expect(dialog).toBeVisible();
  return dialog;
}

/** Add a friend without a picture through the Add friends dialog. */
export async function addFriendWithoutPhotoViaUi(page: Page, name: string): Promise<void> {
  const dialog = await openAddFriendsDialog(page);
  await dialog.getByLabel('Name', { exact: true }).fill(name);
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByText('Friend added.').first()).toBeVisible();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(unrankedCard(page, name)).toBeVisible();
  await waitForSaveSettled(page);
}

export interface CollaborationOptions {
  name: string;
  title: string;
  ownerName?: string;
  editorName?: string;
}

export interface Collaboration {
  boardId: string;
  owner: GuestPage;
  editor: GuestPage;
  ownerPage: Page;
  editorPage: Page;
  close: () => Promise<void>;
}

/**
 * Two isolated guest contexts on one board: the owner creates it through RPC,
 * the editor redeems an invitation, then both open the board.
 */
export async function openCollaborationBoard(
  browser: Browser,
  options: CollaborationOptions,
): Promise<Collaboration> {
  const ownerName = options.ownerName ?? 'E2E Owner';
  const editorName = options.editorName ?? 'E2E Editor';

  const owner = await newGuestPage(browser, { displayName: ownerName });
  const boardId = await createBoardViaRpc(owner.page, {
    name: options.name,
    title: options.title,
    displayName: ownerName,
  });

  const editor = await newGuestPage(browser, { displayName: editorName });
  const invitations = await rpc<Array<{ token: string }>>(owner.page, 'create_invitation', {
    p_board: boardId,
    p_role: 'editor',
    p_expires_hours: 24,
    p_label: 'e2e',
  });
  if (!invitations[0]?.token) throw new Error('create_invitation did not return a token.');

  await rpc(editor.page, 'redeem_invitation', {
    p_token: invitations[0].token,
    p_display_name: editorName,
  });
  await editor.page.goto(`/b/${boardId}`);
  await waitForBoardReady(editor.page, options.title);

  return {
    boardId,
    owner,
    editor,
    ownerPage: owner.page,
    editorPage: editor.page,
    close: async () => {
      await owner.context.close();
      await editor.context.close();
    },
  };
}

/** Delete the open board through Settings. Useful in deployed mode, where no admin client exists. */
export async function deleteBoardViaUi(page: Page): Promise<void> {
  const desktopSettings = page.getByRole('button', { name: 'Board settings' });
  if (await desktopSettings.isVisible().catch(() => false)) {
    await desktopSettings.click();
  } else {
    await page.getByRole('button', { name: 'More' }).click();
    await page.getByRole('menuitem', { name: 'Board settings' }).click();
  }

  const settings = page.getByRole('dialog', { name: 'Board settings' });
  await settings.getByRole('button', { name: 'Delete this board' }).click();
  const confirm = page.getByRole('dialog', { name: 'Delete this board?' });
  await confirm.getByRole('button', { name: 'Delete board' }).click();
  await page.waitForURL(/\/boards(?:\/)?$/);
}
