import { randomUUID } from 'node:crypto';
import { expect, type Locator, type Page } from '@playwright/test';
import { addFriendViaRpc, rpc } from './boards';
import { admin, selectRows } from './admin';
import { waitForSaveSettled } from './save';

export interface EditingTier {
  id: string;
  board_id: string;
  name: string;
  label: string;
  color: string;
  position: number;
  version: number;
  created_at: string;
}

export interface EditingFriend {
  id: string;
  board_id: string;
  name: string;
  description: string;
  image_path: string | null;
  tier_id: string | null;
  position: number;
  version: number;
  created_at: string;
}

export interface EditingActivity {
  id: number;
  board_id: string;
  action: string;
  metadata: Record<string, unknown>;
  actor_name: string | null;
  created_at: string;
}

export interface CleanupQueueRow {
  id: number;
  bucket_id: string;
  object_path: string;
  board_id: string | null;
  reason: string;
  processed_at: string | null;
}

export interface LayoutMove {
  id: string;
  tier_id: string | null;
  position: number;
}

/** A unique suffix so names never collide inside one database reset. */
export function uniqueSuffix(): string {
  // No punctuation: the Add friends dialog derives the default name from the
  // file name and turns "-", "_" and "." into spaces.
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

// ------------------------------------------------------------------ database
export async function editingTiers(boardId: string): Promise<EditingTier[]> {
  const rows = await selectRows<EditingTier>('tiers', { board_id: boardId });
  return rows.sort((a, b) => a.position - b.position || a.created_at.localeCompare(b.created_at));
}

export async function editingFriends(boardId: string): Promise<EditingFriend[]> {
  const rows = await selectRows<EditingFriend>('friends', { board_id: boardId });
  return rows.sort((a, b) => a.position - b.position || a.created_at.localeCompare(b.created_at));
}

export async function editingTierByName(boardId: string, name: string): Promise<EditingTier> {
  const tier = (await editingTiers(boardId)).find((row) => row.name === name);
  if (!tier) throw new Error(`Tier "${name}" is not in board ${boardId}.`);
  return tier;
}

export async function editingFriendByName(boardId: string, name: string): Promise<EditingFriend> {
  const friend = (await editingFriends(boardId)).find((row) => row.name === name);
  if (!friend) throw new Error(`Friend "${name}" is not in board ${boardId}.`);
  return friend;
}

export async function editingActivity(boardId: string): Promise<EditingActivity[]> {
  const rows = await selectRows<EditingActivity>('board_activity', { board_id: boardId });
  return rows.sort((a, b) => a.id - b.id);
}

export async function waitForActivity(
  boardId: string,
  predicate: (activity: EditingActivity) => boolean,
  message: string,
): Promise<EditingActivity> {
  let match: EditingActivity | undefined;
  await expect
    .poll(
      async () => {
        match = (await editingActivity(boardId)).find(predicate);
        return Boolean(match);
      },
      { message: `waiting for activity: ${message}` },
    )
    .toBe(true);
  return match as EditingActivity;
}

export const actionCount = (rows: EditingActivity[], action: string): number =>
  rows.filter((row) => row.action === action).length;

export async function cleanupQueueRows(path: string): Promise<CleanupQueueRow[]> {
  // The queue table is deliberately not readable, even by service_role (only
  // the worker's claim/complete RPCs are granted). Claiming is the supported
  // way to inspect pending rows; no worker runs in the local E2E stack.
  const { data, error } = await admin().rpc('claim_storage_cleanup', { p_limit: 200 });
  if (error) throw new Error(`storage_cleanup_queue claim failed: ${error.message}`);
  return ((data ?? []) as CleanupQueueRow[]).filter((row) => row.object_path === path);
}

export async function storageObjectExists(path: string): Promise<boolean> {
  const { data, error } = await admin().storage.from('friend-images').createSignedUrl(path, 60);
  if (error) {
    if (/not found|object not found|404/i.test(error.message)) return false;
    throw new Error(`Could not sign ${path}: ${error.message}`);
  }
  return Boolean(data?.signedUrl);
}

// ------------------------------------------------------------------- fixtures
/** Add a friend through the RPC with an explicit position and return the row. */
export async function addEditingFriend(
  page: Page,
  boardId: string,
  name: string,
  position: number,
): Promise<EditingFriend> {
  await addFriendViaRpc(page, boardId, name, position);
  return editingFriendByName(boardId, name);
}

/**
 * Move friends through the real layout RPC with `p_action = null`, so fixtures
 * do not add a cosmetic activity row of their own.
 */
export async function moveFriendsViaRpc(page: Page, boardId: string, moves: LayoutMove[]): Promise<void> {
  await rpc(page, 'apply_friend_layout', {
    p_board: boardId,
    p_moves: moves,
    p_action: null,
    p_meta: {},
    p_request_id: randomUUID(),
  });
}

export async function reorderTiersViaRpc(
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

// A 1x1 transparent PNG. Small enough for the browser resize path and accepted
// by Storage, so removal exercises a real object in the bucket.
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

/** Add a friend with a real uploaded picture through the Add friends dialog. */
export async function addFriendWithPhotoViaUi(page: Page, name: string): Promise<void> {
  await page.locator('header').getByRole('button', { name: 'Add friend', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Add friends' });
  await expect(dialog).toBeVisible();

  await dialog.locator('input[type="file"]').setInputFiles({
    name: `${name}.png`,
    mimeType: 'image/png',
    buffer: TINY_PNG,
  });
  await expect(dialog.locator('li').getByLabel('Name')).toHaveValue(name);
  await dialog.getByRole('button', { name: 'Add 1 friend' }).click();
  await expect(page.getByText('Friend added.').first()).toBeVisible();
  await expect(dialog).toBeHidden();
  await waitForSaveSettled(page);
}

// --------------------------------------------------------------------- board
export function tierSection(page: Page, name: string, label?: string): Locator {
  const aria = label === undefined ? `${name} tier ` : `${name} tier ${label}`;
  return page.locator(`section[aria-label="${aria}"]`);
}

export async function openTierDialog(page: Page, tierName: string): Promise<Locator> {
  await page.getByRole('button', { name: `Edit ${tierName} tier` }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit tier' });
  await expect(dialog).toBeVisible();
  return dialog;
}

export async function addTierViaUi(
  page: Page,
  options: { name: string; label: string; color?: string },
): Promise<void> {
  await page.locator('header').getByRole('button', { name: 'Add tier', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Add a tier' });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Letter').fill(options.name);
  await dialog.getByLabel('Label').fill(options.label);
  if (options.color) await dialog.getByRole('button', { name: `Colour ${options.color}` }).click();
  await dialog.getByRole('button', { name: 'Add tier' }).click();
  await expect(dialog).toBeHidden();
  await waitForSaveSettled(page);
}

export async function editTierViaUi(
  page: Page,
  tierName: string,
  patch: { name?: string; label?: string; color?: string },
): Promise<void> {
  const dialog = await openTierDialog(page, tierName);
  if (patch.name !== undefined) await dialog.getByLabel('Letter').fill(patch.name);
  if (patch.label !== undefined) await dialog.getByLabel('Label').fill(patch.label);
  if (patch.color !== undefined) {
    await dialog.getByRole('button', { name: `Colour ${patch.color}` }).click();
  }
  await dialog.getByRole('button', { name: 'Save changes' }).click();
  await expect(dialog).toBeHidden();
  await waitForSaveSettled(page);
}

export async function deleteTierViaUi(page: Page, tierName: string): Promise<void> {
  const dialog = await openTierDialog(page, tierName);
  await dialog.getByRole('button', { name: 'Delete' }).click();
  const confirm = page.getByRole('dialog', { name: 'Delete this tier?' });
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: 'Delete tier' }).click();
  await expect(confirm).toBeHidden();
  await expect(dialog).toBeHidden();
  await waitForSaveSettled(page);
}

/** The aria-label of the section currently holding a friend card. */
export async function friendSection(page: Page, name: string): Promise<string | null> {
  return page
    .getByTitle(name, { exact: true })
    .locator('xpath=ancestor::section[1]')
    .getAttribute('aria-label');
}

export async function expectFriendIn(page: Page, name: string, section: string): Promise<void> {
  await expect
    .poll(async () => friendSection(page, name), { message: `waiting for ${name} in ${section}` })
    .toBe(section);
}

/** Order of the tier rows currently rendered, from aria-labels. */
export async function renderedTierOrder(page: Page): Promise<string[]> {
  return page
    .locator('main section[aria-label*=" tier "]')
    .evaluateAll((sections) => sections.map((section) => section.getAttribute('aria-label') ?? ''));
}

export async function openFriendDialog(page: Page, name: string): Promise<Locator> {
  await page.getByTitle(name, { exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit friend' });
  await expect(dialog).toBeVisible();
  return dialog;
}

export async function removeFriendViaUi(page: Page, name: string): Promise<void> {
  const dialog = await openFriendDialog(page, name);
  await dialog.getByRole('button', { name: 'Remove' }).click();
  const confirm = page.getByRole('dialog', { name: 'Remove this friend?' });
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: 'Remove friend' }).click();
  await expect(confirm).toBeHidden();
  await expect(dialog).toBeHidden();
  await waitForSaveSettled(page);
}

export async function activityPanel(page: Page): Promise<Locator> {
  const panel = page.locator('aside[aria-label="Activity"]');
  if (!(await panel.isVisible().catch(() => false))) {
    await page.locator('header').getByRole('button', { name: 'Activity' }).click();
  }
  await expect(panel).toBeVisible();
  return panel;
}

export async function randomizeUnranked(page: Page): Promise<void> {
  await page.locator('header').getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Randomize unranked friends' }).click();
  await waitForSaveSettled(page);
}

export async function clearRankings(page: Page): Promise<void> {
  await page.locator('header').getByRole('button', { name: 'Board settings' }).click();
  const settings = page.getByRole('dialog', { name: 'Board settings' });
  await expect(settings).toBeVisible();
  await settings.getByRole('button', { name: 'Clear rankings' }).click();
  const confirm = page.getByRole('dialog', { name: 'Clear all rankings?' });
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: 'Clear rankings' }).click();
  await expect(confirm).toBeHidden();
  // Clearing also closes Settings (SettingsDialog's confirm handler calls its
  // own onClose after the action), so there is no Close button left to click.
  await expect(settings).toBeHidden();
  await waitForSaveSettled(page);
}

export const toolbar = {
  undo: (page: Page) => page.locator('header').getByRole('button', { name: 'Undo (Ctrl+Z)' }),
  redo: (page: Page) => page.locator('header').getByRole('button', { name: 'Redo (Ctrl+Shift+Z)' }),
};

/** Move keyboard focus away from inputs without opening an editor. */
export async function focusBoardSurface(page: Page): Promise<void> {
  await page.locator('section[aria-label="Not ranked"]').click({ position: { x: 4, y: 4 } });
}

/** A stable id -> {tier_id, position} snapshot of the board's friends. */
export async function layoutSnapshot(boardId: string): Promise<Record<string, { tier_id: string | null; position: number }>> {
  const out: Record<string, { tier_id: string | null; position: number }> = {};
  for (const friend of await editingFriends(boardId)) {
    out[friend.id] = { tier_id: friend.tier_id, position: friend.position };
  }
  return out;
}
