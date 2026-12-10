import { expect, test, type Page } from '@playwright/test';
import {
  admin,
  cleanupBoardAndUser,
  countRows,
  createBoardViaRpc,
  isLocalMode,
  newGuestPage,
  selectRows,
  waitForBoardReady,
} from './support';

/**
 * Bulk add behaviour against the real local Supabase stack:
 *
 * - the client accepts 61 and 100 images;
 * - 101 images are limited to the first 100 with a visible notice;
 * - a retried `add_friends` after a dropped response replays the original rows;
 * - failed batches and failed individual uploads leave no unqueued Storage object.
 *
 * Uploads use a 1×1 PNG so the suite exercises the real prepare/upload path
 * without spending time on image encoding.
 */
test.describe.configure({ timeout: 240_000 });

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function images(count: number, prefix: string) {
  return Array.from({ length: count }, (_, i) => ({
    name: `${prefix}-${String(i + 1).padStart(3, '0')}.png`,
    mimeType: 'image/png',
    buffer: ONE_PIXEL_PNG,
  }));
}

function friendName(prefix: string, n: number) {
  return `${prefix.slice(0, 1).toUpperCase()}${prefix.slice(1)} ${String(n).padStart(3, '0')}`;
}

async function openAddFriends(page: Page) {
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

async function chooseImages(dialog: ReturnType<Page['getByRole']>, count: number, prefix: string) {
  await dialog.locator('input[type="file"]').setInputFiles(images(count, prefix));
  const label = `Add ${count} ${count === 1 ? 'friend' : 'friends'}`;
  await expect(dialog.getByRole('button', { name: label })).toBeEnabled();
}

async function waitForFriendCount(page: Page, boardId: string, count: number, title = '') {
  if (isLocalMode()) {
    await expect
      .poll(() => countRows('friends', { board_id: boardId }), {
        message: `waiting for ${count} friends in the database`,
        timeout: 150_000,
      })
      .toBe(count);
  } else {
    await expect(page.locator('section[aria-label="Not ranked"] p[title]')).toHaveCount(count);
  }
  if (title) await waitForBoardReady(page, title);
}

interface CleanupRow {
  id: number;
  board_id: string | null;
  object_path: string;
  processed_at: string | null;
}

/**
 * The queue table is deliberately not readable by the service role over
 * PostgREST. The worker's claim RPC is, so use it read-only here: each call
 * returns the next unclaimed batch and marks it claimed (no worker runs in the
 * local suite), which lets the spec drain the queue without a schema grant.
 */
async function claimCleanupBatch(): Promise<CleanupRow[]> {
  const { data, error } = await admin().rpc('claim_storage_cleanup', { p_limit: 200 });
  if (error) throw new Error(`claim_storage_cleanup failed: ${error.message}`);
  return (data ?? []) as CleanupRow[];
}

async function drainCleanupQueue(): Promise<CleanupRow[]> {
  const rows: CleanupRow[] = [];
  for (let pass = 0; pass < 20; pass += 1) {
    const batch = await claimCleanupBatch();
    if (!batch.length) return rows;
    rows.push(...batch);
  }
  throw new Error('cleanup queue did not drain after 20 claim passes');
}

/** Wait until at least `want` cleanup rows exist for the board. */
async function waitForQueuedCleanup(boardId: string, want: number): Promise<CleanupRow[]> {
  const seen = new Map<number, CleanupRow>();
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    for (const row of await claimCleanupBatch()) {
      if (row.board_id === boardId) seen.set(row.id, row);
    }
    const rows = Array.from(seen.values());
    if (rows.length >= want) return rows;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`expected ${want} queued cleanup rows for ${boardId}, found ${seen.size}`);
}

test('typing a friend name does not move focus on each character', async ({ browser }) => {
  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const guest = await newGuestPage(browser, { displayName: `Focus owner ${suffix}` });
  let boardId: string | null = null;

  try {
    boardId = await createBoardViaRpc(guest.page, {
      name: `Focus ${suffix}`,
      title: `Focus ${suffix}`,
      displayName: `Focus owner ${suffix}`,
    });

    const dialog = await openAddFriends(guest.page);
    await chooseImages(dialog, 1, 'focus');

    // Controlled inputs re-render the dialog on every keystroke. That must not
    // re-run the dialog's focus management and pull focus back to the trigger.
    const rowName = dialog.locator('ul').getByLabel('Name', { exact: true }).first();
    await rowName.pressSequentially('Focus Test');
    await expect(rowName).toBeFocused();
    await expect(rowName).toHaveValue('Focus Test');

    const quickName = dialog.getByPlaceholder('Name');
    await quickName.pressSequentially('Quick Fix');
    await expect(quickName).toBeFocused();
    await expect(quickName).toHaveValue('Quick Fix');
  } finally {
    if (isLocalMode()) {
      await cleanupBoardAndUser(boardId, guest.session.userId);
    }
    await guest.context.close();
  }
});

test('61 selected images are all accepted and persist after reload', async ({ browser }) => {
  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const title = `Bulk 61 ${suffix}`;
  const guest = await newGuestPage(browser, { displayName: `Bulk owner ${suffix}` });
  let boardId: string | null = null;

  try {
    boardId = await createBoardViaRpc(guest.page, {
      name: `Bulk 61 ${suffix}`,
      title,
      displayName: `Bulk owner ${suffix}`,
    });
    const dialog = await openAddFriends(guest.page);
    await chooseImages(dialog, 61, 'bulk');

    await dialog.getByRole('button', { name: 'Add 61 friends' }).click();
    await expect(dialog).toBeHidden({ timeout: 150_000 });
    await waitForFriendCount(guest.page, boardId, 61, title);

    if (isLocalMode()) {
      expect(await countRows('friends', { board_id: boardId })).toBe(61);
      expect(await countRows('friends', { board_id: boardId, name: friendName('bulk', 61) })).toBe(1);
    }

    await guest.page.reload();
    await waitForBoardReady(guest.page, title);
    await waitForFriendCount(guest.page, boardId, 61, title);
    await expect(
      guest.page.locator('section[aria-label="Not ranked"]').getByTitle(friendName('bulk', 61)),
    ).toBeVisible();
  } finally {
    if (isLocalMode()) {
      await cleanupBoardAndUser(boardId, guest.session.userId);
    }
    await guest.context.close();
  }
});

test('100 selected images are all accepted', async ({ browser }) => {
  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const title = `Bulk 100 ${suffix}`;
  const guest = await newGuestPage(browser, { displayName: `Bulk owner ${suffix}` });
  let boardId: string | null = null;

  try {
    boardId = await createBoardViaRpc(guest.page, {
      name: `Bulk 100 ${suffix}`,
      title,
      displayName: `Bulk owner ${suffix}`,
    });
    const dialog = await openAddFriends(guest.page);
    await chooseImages(dialog, 100, 'hundred');

    await expect(dialog.getByTestId('bulk-limit-notice')).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Add 100 friends' }).click();
    await expect(dialog).toBeHidden({ timeout: 180_000 });
    await waitForFriendCount(guest.page, boardId, 100, title);

    if (isLocalMode()) {
      const rows = await selectRows<{ name: string; image_path: string | null }>('friends', {
        board_id: boardId,
      });
      expect(rows).toHaveLength(100);
      expect(new Set(rows.map((row) => row.name)).size).toBe(100);
      expect(rows.filter((row) => !!row.image_path)).toHaveLength(100);

      await guest.page.reload();
      await waitForBoardReady(guest.page, title);
      await waitForFriendCount(guest.page, boardId, 100, title);
      await expect(
        guest.page.locator('section[aria-label="Not ranked"]').getByTitle(friendName('hundred', 100)),
      ).toBeVisible();
    }
  } finally {
    if (isLocalMode()) {
      await cleanupBoardAndUser(boardId, guest.session.userId);
    }
    await guest.context.close();
  }
});

test('101 selected images keep the first 100 and show the limit notice', async ({ browser }) => {
  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const title = `Bulk 101 ${suffix}`;
  const guest = await newGuestPage(browser, { displayName: `Bulk owner ${suffix}` });
  let boardId: string | null = null;

  try {
    boardId = await createBoardViaRpc(guest.page, {
      name: `Bulk 101 ${suffix}`,
      title,
      displayName: `Bulk owner ${suffix}`,
    });
    const dialog = await openAddFriends(guest.page);
    await dialog.locator('input[type="file"]').setInputFiles(images(101, 'limit'));

    const notice = dialog.getByTestId('bulk-limit-notice');
    await expect(notice).toBeVisible();
    await expect(notice).toContainText('Only the first 100 were kept');
    await expect(dialog.locator('ul > li')).toHaveCount(100);
    await expect(dialog.getByRole('button', { name: 'Add 100 friends' })).toBeEnabled();

    await dialog.getByRole('button', { name: 'Add 100 friends' }).click();
    await expect(dialog).toBeHidden({ timeout: 180_000 });
    await waitForFriendCount(guest.page, boardId, 100, title);

    if (isLocalMode()) {
      expect(await countRows('friends', { board_id: boardId })).toBe(100);
      expect(await countRows('friends', { board_id: boardId, name: friendName('limit', 100) })).toBe(1);
      expect(await countRows('friends', { board_id: boardId, name: friendName('limit', 101) })).toBe(0);
    }

    await guest.page.reload();
    await waitForBoardReady(guest.page, title);
    await waitForFriendCount(guest.page, boardId, 100, title);
    await expect(
      guest.page.locator('section[aria-label="Not ranked"]').getByTitle(friendName('limit', 100)),
    ).toBeVisible();
  } finally {
    if (isLocalMode()) {
      await cleanupBoardAndUser(boardId, guest.session.userId);
    }
    await guest.context.close();
  }
});

test('a retried 100-image add after a dropped response does not duplicate friends', async ({ browser }) => {
  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const title = `Bulk retry ${suffix}`;
  const guest = await newGuestPage(browser, { displayName: `Bulk owner ${suffix}` });
  let boardId: string | null = null;

  try {
    boardId = await createBoardViaRpc(guest.page, {
      name: `Bulk retry ${suffix}`,
      title,
      displayName: `Bulk owner ${suffix}`,
    });

    const requestBodies: Array<{ p_request_id?: string }> = [];
    let droppedFirstResponse = false;
    await guest.page.route('**/rest/v1/rpc/add_friends', async (route) => {
      if (route.request().method() !== 'POST') {
        await route.continue();
        return;
      }
      requestBodies.push(route.request().postDataJSON() as { p_request_id?: string });
      if (!droppedFirstResponse) {
        droppedFirstResponse = true;
        // Let the server commit, then drop the response as a flaky network would.
        const response = await route.fetch();
        expect(response.ok()).toBeTruthy();
        await route.abort('failed');
        return;
      }
      await route.continue();
    });

    const dialog = await openAddFriends(guest.page);
    await chooseImages(dialog, 100, 'retry');
    await dialog.getByRole('button', { name: 'Add 100 friends' }).click();
    await expect(dialog).toBeHidden({ timeout: 180_000 });
    await waitForFriendCount(guest.page, boardId, 100, title);

    expect(requestBodies.length).toBeGreaterThanOrEqual(2);
    expect(requestBodies[0].p_request_id).toBeTruthy();
    expect(requestBodies[1].p_request_id).toBe(requestBodies[0].p_request_id);

    if (isLocalMode()) {
      const rows = await selectRows<{ name: string; image_path: string | null }>('friends', {
        board_id: boardId,
      });
      expect(rows).toHaveLength(100);
      expect(new Set(rows.map((row) => row.name)).size).toBe(100);
      expect(new Set(rows.map((row) => row.image_path)).size).toBe(100);
      const queue = await drainCleanupQueue();
      expect(queue.filter((row) => row.board_id === boardId)).toHaveLength(0);
    }
  } finally {
    if (isLocalMode()) {
      await cleanupBoardAndUser(boardId, guest.session.userId);
    }
    await guest.context.close();
  }
});

test('a failed batch queues every uploaded object for cleanup', async ({ browser }) => {
  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const title = `Bulk failure ${suffix}`;
  const guest = await newGuestPage(browser, { displayName: `Bulk owner ${suffix}` });
  let boardId: string | null = null;

  try {
    boardId = await createBoardViaRpc(guest.page, {
      name: `Bulk failure ${suffix}`,
      title,
      displayName: `Bulk owner ${suffix}`,
    });

    await guest.page.route('**/rest/v1/rpc/add_friends', async (route) => {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ message: 'simulated add failure', code: 'XX000' }),
      });
    });

    const dialog = await openAddFriends(guest.page);
    await chooseImages(dialog, 3, 'failed');
    await dialog.getByRole('button', { name: 'Add 3 friends' }).click();

    await expect(guest.page.getByText('simulated add failure').first()).toBeVisible({ timeout: 60_000 });
    if (!isLocalMode()) return;

    expect(await countRows('friends', { board_id: boardId })).toBe(0);
    const queue = await waitForQueuedCleanup(boardId, 3);
    expect(queue).toHaveLength(3);
    const queued = new Set(queue.map((row) => row.object_path));

    const listed = await admin().storage.from('friend-images').list(boardId, { limit: 100 });
    if (listed.error) throw new Error(`storage list failed: ${listed.error.message}`);
    const objects = (listed.data ?? []).map((object) => `${boardId}/${object.name}`);
    expect(objects).toHaveLength(3);
    for (const objectPath of objects) {
      expect(queued.has(objectPath), `${objectPath} must have a pending cleanup row`).toBe(true);
    }
  } finally {
    if (isLocalMode()) {
      await cleanupBoardAndUser(boardId, guest.session.userId);
    }
    await guest.context.close();
  }
});

test('a failed individual upload queues the written object instead of orphaning it', async ({ browser }) => {
  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const title = `Bulk upload failure ${suffix}`;
  const guest = await newGuestPage(browser, { displayName: `Bulk owner ${suffix}` });
  let boardId: string | null = null;

  try {
    boardId = await createBoardViaRpc(guest.page, {
      name: `Bulk upload failure ${suffix}`,
      title,
      displayName: `Bulk owner ${suffix}`,
    });

    await guest.page.route('**/storage/v1/object/friend-images/**', async (route) => {
      if (route.request().method() !== 'POST') {
        await route.continue();
        return;
      }
      // Write the object, then lose every response so the client retries and
      // finally reports the file as failed.
      const response = await route.fetch();
      expect(response.ok()).toBeTruthy();
      await route.abort('failed');
    });

    const dialog = await openAddFriends(guest.page);
    await chooseImages(dialog, 1, 'broken');
    await dialog.getByRole('button', { name: 'Add 1 friend' }).click();
    await expect(dialog.getByText('Network problem while uploading.').first()).toBeVisible({
      timeout: 60_000,
    });
    if (!isLocalMode()) return;

    expect(await countRows('friends', { board_id: boardId })).toBe(0);
    const queue = await waitForQueuedCleanup(boardId, 1);
    expect(queue).toHaveLength(1);
    const queued = new Set(queue.map((row) => row.object_path));

    const listed = await admin().storage.from('friend-images').list(boardId, { limit: 100 });
    if (listed.error) throw new Error(`storage list failed: ${listed.error.message}`);
    const objects = (listed.data ?? []).map((object) => `${boardId}/${object.name}`);
    expect(objects).toHaveLength(1);
    expect(queued.has(objects[0]), 'the uploaded object must be queued for the worker').toBe(true);
  } finally {
    if (isLocalMode()) {
      await cleanupBoardAndUser(boardId, guest.session.userId);
    }
    await guest.context.close();
  }
});

test('a successful reconnect resync clears a transient save error', async ({ browser }) => {
  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const title = `Reconnect ${suffix}`;
  const guest = await newGuestPage(browser, { displayName: `Reconnect owner ${suffix}` });
  let boardId: string | null = null;

  try {
    boardId = await createBoardViaRpc(guest.page, {
      name: `Reconnect ${suffix}`,
      title,
      displayName: `Reconnect owner ${suffix}`,
    });

    const indicator = guest.page.locator('[data-testid="save-state"]:visible').first();
    await expect(indicator).toHaveAttribute('data-state', 'saved');

    await guest.context.setOffline(true);
    const dialog = await openAddFriends(guest.page);
    await dialog.getByLabel('Name', { exact: true }).fill(`Offline ${suffix}`);
    await dialog.getByRole('button', { name: 'Add', exact: true }).click();

    await expect(indicator).toHaveAttribute('data-state', 'error', { timeout: 30_000 });
    await expect(guest.page.getByText('Not saved. You appear to be offline.').first()).toBeVisible();

    await guest.context.setOffline(false);
    await expect(indicator).toHaveAttribute('data-state', 'saved', { timeout: 30_000 });

    if (isLocalMode()) {
      expect(await countRows('friends', { board_id: boardId, name: `Offline ${suffix}` })).toBe(0);
    }
  } finally {
    if (isLocalMode()) {
      await cleanupBoardAndUser(boardId, guest.session.userId);
    }
    await guest.context.close();
  }
});
