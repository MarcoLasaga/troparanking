import { randomUUID } from 'node:crypto';
import { expect, test, type Browser, type Page } from '@playwright/test';
import {
  admin,
  countRows,
  createBoardViaRpc,
  deleteBoard,
  deleteBoardViaUi,
  deleteUser,
  isLocalMode,
  newGuestPage,
  rpc,
  selectRows,
  waitForBoardReady,
  waitForSaveSettled,
  boardIdFromUrl,
  type GuestPage,
} from './support';
import {
  BUCKET,
  MAX_EDGE,
  MAX_STORED_BYTES,
  addFriendsWithImages,
  assertValidPng,
  countOffscreenImages,
  countPngColor,
  deleteAsToken,
  drainCleanupQuietly,
  exportBoardPng,
  fetchSigned,
  imageSizeInPage,
  isBelowTheFold,
  loadLazyImages,
  makeImageFixtures,
  newImagePath,
  objectBytes,
  objectExists,
  objectNames,
  patchFriendAsToken,
  queueRows,
  rankFriendsAcrossTiers,
  runCleanupWorker,
  signWithToken,
  startCleanupWorker,
  stopCleanupWorker,
  uploadAsAdmin,
  uploadAsToken,
  waitForQueueEmpty,
  waitForQueueRows,
} from './support/storage';

/**
 * #5 — real local Supabase Storage: uploads and resizing, signed URLs and role
 * boundaries, asynchronous cleanup (no browser DELETE), retries/idempotency,
 * duplicate-board image copies, and CORS-safe PNG export.
 *
 * The browser drives every user-facing path. Node-side helpers only observe
 * service-role state and run the cleanup worker's claim/reference/delete loop.
 */
test.describe.configure({ timeout: 240_000 });

/** The real worker is started once per spec file, inside the E2E lock. */
test.beforeAll(async () => {
  if (isLocalMode()) await startCleanupWorker();
});

test.afterAll(async () => {
  if (isLocalMode()) await stopCleanupWorker();
});

function suffix(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

/** Open a friend card, scrolling it to the middle so the sticky header cannot block the click. */
async function clickFriendCard(page: Page, name: string): Promise<void> {
  const card = page.locator('main').getByTitle(name).first();
  await expect(card).toBeAttached({ timeout: 30_000 });
  await card.evaluate((element) => element.scrollIntoView({ block: 'center' }));
  await card.click();
}

/**
 * Read-only cards carry `aria-disabled="true"` from dnd-kit's disabled sortable,
 * so Playwright (correctly) refuses to click them. The documented keyboard path
 * still opens the friend dialog; the aria-disabled mismatch is reported as a
 * defect rather than papered over with `force: true`.
 */
async function openReadOnlyCard(page: Page, name: string): Promise<void> {
  const card = page.locator('main').getByTitle(name).first();
  await expect(card).toBeAttached({ timeout: 30_000 });
  await card.evaluate((element) => element.scrollIntoView({ block: 'center' }));
  const node = page.locator(`main [aria-label^="${name}."]`).first();
  await node.focus();
  await page.keyboard.press('e');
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

async function reloadBoard(page: Page, title: string): Promise<void> {
  await page.reload();
  await waitForBoardReady(page, title);
}

async function friendDialog(page: Page) {
  const dialog = page.getByRole('dialog', { name: 'Edit friend' });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function deleteFriendViaUi(page: Page, name: string): Promise<void> {
  await clickFriendCard(page, name);
  const dialog = await friendDialog(page);
  await dialog.getByRole('button', { name: 'Remove' }).click();
  const confirm = page.getByRole('dialog', { name: 'Remove this friend?' });
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: 'Remove friend' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('main').getByTitle(name)).toHaveCount(0);
}

async function replaceFriendImageViaUi(
  page: Page,
  name: string,
  file: { name: string; mimeType: string; buffer: Buffer },
): Promise<void> {
  await clickFriendCard(page, name);
  const dialog = await friendDialog(page);
  await dialog.locator('input[type="file"]').setInputFiles(file);
  await expect(page.getByText('Picture replaced.').first()).toBeVisible({ timeout: 60_000 });
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();
}

async function duplicateBoardViaUi(page: Page): Promise<string> {
  const before = new URL(page.url()).pathname;
  await page.getByRole('button', { name: 'Board settings' }).click();
  const settings = page.getByRole('dialog', { name: 'Board settings' });
  await expect(settings).toBeVisible();
  await settings.getByRole('button', { name: 'Duplicate board' }).click();
  await page.waitForURL(
    (url) => /^\/b\/[0-9a-f-]{36}\/?$/i.test(url.pathname) && url.pathname !== before,
    { timeout: 90_000 },
  );
  const id = boardIdFromUrl(page);
  await waitForBoardReady(page);
  return id;
}

async function inviteAndJoin(
  owner: Page,
  guest: GuestPage,
  boardId: string,
  title: string,
  role: 'editor' | 'viewer',
): Promise<void> {
  const invitations = await rpc<Array<{ token: string }>>(owner, 'create_invitation', {
    p_board: boardId,
    p_role: role,
    p_expires_hours: 1,
    p_label: 'e2e',
  });
  if (!invitations[0]?.token) throw new Error('create_invitation returned no token');
  await rpc(guest.page, 'redeem_invitation', {
    p_token: invitations[0].token,
    p_display_name: `E2E ${role}`,
  });
  await guest.page.goto(`/b/${boardId}`);
  await waitForBoardReady(guest.page, title);
}

async function cleanup(
  boardIds: Array<string | null>,
  users: Array<GuestPage | string | null>,
): Promise<void> {
  if (!isLocalMode()) return;
  for (const boardId of boardIds) {
    if (!boardId) continue;
    await deleteBoard(boardId).catch((error) => console.warn(`[e2e] board cleanup: ${String(error)}`));
  }
  await drainCleanupQuietly();
  for (const user of users) {
    const id = typeof user === 'string' ? user : user?.session.userId;
    if (!id) continue;
    await deleteUser(id).catch((error) => console.warn(`[e2e] user cleanup: ${String(error)}`));
  }
}

test('uploads JPEG/PNG/WebP, rejects other types, resizes an oversized source, and keeps the bucket private', async ({ browser }) => {
  test.skip(!isLocalMode(), 'Requires the local Supabase Storage stack.');
  const tag = suffix();
  const title = `Images upload ${tag}`;
  const owner = await newGuestPage(browser, { displayName: `Upload owner ${tag}` });
  const fixtures = await makeImageFixtures(owner.page);
  let boardId: string | null = null;

  try {
    boardId = await createBoardViaRpc(owner.page, {
      name: `Images upload ${tag}`,
      title,
      displayName: `Upload owner ${tag}`,
    });

    const dialog = await openAddFriends(owner.page);
    await expect(dialog.locator('input[type="file"]')).toHaveAttribute(
      'accept',
      'image/jpeg,image/png,image/webp',
    );
    await dialog.locator('input[type="file"]').setInputFiles([
      fixtures.large,
      fixtures.jpeg,
      fixtures.png,
      fixtures.webp,
      fixtures.text,
    ]);

    await expect(dialog.getByText('Use a JPG, PNG or WEBP image.')).toBeVisible();
    const addButton = dialog.getByRole('button', { name: 'Add 4 friends' });
    await expect(addButton).toBeEnabled();
    await addButton.click();
    await expect(dialog).toBeHidden({ timeout: 180_000 });

    await expect.poll(() => countRows('friends', { board_id: boardId! }), { timeout: 90_000 }).toBe(4);
    const rows = await selectRows<{ name: string; image_path: string }>('friends', {
      board_id: boardId,
    });
    expect(rows.map((row) => row.name).sort()).toEqual([
      'Friend photo',
      'Iceberg',
      'Oversized source',
      'Tiny portrait',
    ]);
    for (const row of rows) {
      expect(row.image_path).toMatch(new RegExp(`^${boardId}/[A-Za-z0-9._-]+$`));
    }

    expect(await objectNames(boardId)).toHaveLength(4);

    const bucket = await admin().storage.getBucket(BUCKET);
    expect(bucket.error).toBeNull();
    expect(bucket.data?.public, 'friend-images must be a private bucket').toBe(false);
    expect(bucket.data?.file_size_limit).toBe(5 * 1024 * 1024);

    const publicUrl = admin().storage.from(BUCKET).getPublicUrl(rows[0].image_path).data.publicUrl;
    const publicResponse = await fetch(publicUrl);
    expect(publicResponse.ok, 'an unauthenticated public URL must not serve a private object').toBe(false);

    const signed = await signWithToken(
      owner.session.accessToken,
      rows.map((row) => row.image_path),
    );
    for (const item of signed) {
      expect(item.error, `signing ${item.path}`).toBeNull();
      expect(item.signedUrl, `signed URL for ${item.path}`).toBeTruthy();
      const fetched = await fetchSigned(item.signedUrl!);
      expect(fetched.status).toBe(200);
      expect(fetched.contentType).toMatch(/^image\//);
    }

    const oversized = rows.find((row) => row.name === 'Oversized source');
    expect(oversized).toBeTruthy();
    const oversizedSigned = signed.find((item) => item.path === oversized!.image_path);
    expect(oversizedSigned?.signedUrl).toBeTruthy();
    const dimensions = await imageSizeInPage(owner.page, oversizedSigned!.signedUrl!);
    expect(Math.max(dimensions.width, dimensions.height)).toBeLessThanOrEqual(MAX_EDGE);
    expect(dimensions).toEqual({ width: 900, height: 675 });

    const journal = rows.find((row) => row.name === 'Friend photo');
    const journalSigned = signed.find((item) => item.path === journal!.image_path);
    const journalSize = await imageSizeInPage(owner.page, journalSigned!.signedUrl!);
    expect(journalSize).toEqual({ width: 640, height: 480 });

    for (const row of rows) {
      const bytes = await objectBytes(row.image_path);
      expect(bytes, `object ${row.image_path}`).not.toBeNull();
      expect(bytes!.length).toBeLessThanOrEqual(MAX_STORED_BYTES);
    }
  } finally {
    await cleanup([boardId], [owner]);
    await owner.context.close();
  }
});

test('signed URLs and write policies follow the owner/viewer/editor/stranger boundary', async ({ browser }) => {
  test.skip(!isLocalMode(), 'Requires the local Supabase Storage stack.');
  const tag = suffix();
  const title = `Images roles ${tag}`;
  const owner = await newGuestPage(browser, { displayName: `Role owner ${tag}` });
  const stranger = await newGuestPage(browser, { displayName: `Stranger ${tag}` });
  const editor = await newGuestPage(browser, { displayName: `Editor ${tag}` });
  const viewer = await newGuestPage(browser, { displayName: `Viewer ${tag}` });
  const fixtures = await makeImageFixtures(owner.page);
  let boardId: string | null = null;

  try {
    boardId = await createBoardViaRpc(owner.page, {
      name: `Images roles ${tag}`,
      title,
      displayName: `Role owner ${tag}`,
    });
    const [friend] = await addFriendsWithImages(owner.page, boardId, 1, {
      prefix: 'Role',
      fixture: fixtures.jpeg,
    });
    await reloadBoard(owner.page, title);

    const ownerSign = await signWithToken(owner.session.accessToken, [friend.path]);
    expect(ownerSign[0].error).toBeNull();
    expect(ownerSign[0].signedUrl).toBeTruthy();

    const strangerSign = await signWithToken(stranger.session.accessToken, [friend.path]);
    expect(strangerSign[0].signedUrl).toBeNull();
    expect(strangerSign[0].error).toBeTruthy();

    await inviteAndJoin(owner.page, editor, boardId, title, 'editor');
    await inviteAndJoin(owner.page, viewer, boardId, title, 'viewer');

    const editorSign = await signWithToken(editor.session.accessToken, [friend.path]);
    expect(editorSign[0].signedUrl).toBeTruthy();
    const viewerSign = await signWithToken(viewer.session.accessToken, [friend.path]);
    expect(viewerSign[0].signedUrl).toBeTruthy();

    // Viewer cannot upload or replace, directly or through the UI.
    await expect(
      uploadAsToken(viewer.session.accessToken, newImagePath(boardId, 'png'), fixtures.png.buffer, 'image/png'),
    ).rejects.toThrow();
    const [current] = await selectRows<{ version: number; image_path: string }>('friends', {
      board_id: boardId,
    });
    const viewerPatch = await patchFriendAsToken(
      viewer.session.accessToken,
      friend.id,
      { image_path: newImagePath(boardId, 'png') },
      current.version,
    );
    expect(viewerPatch.rows, 'a viewer update must affect no rows').toHaveLength(0);
    expect(
      (await selectRows<{ image_path: string }>('friends', { board_id: boardId }))[0].image_path,
    ).toBe(friend.path);

    await expect(
      viewer.page.getByRole('button', { name: 'Add friend', exact: true }),
    ).toHaveCount(0);
    await openReadOnlyCard(viewer.page, friend.name);
    const viewerDialog = viewer.page.getByRole('dialog');
    await expect(viewerDialog).toBeVisible();
    await expect(viewerDialog.getByRole('button', { name: 'Replace' })).toHaveCount(0);
    await viewerDialog.getByRole('button', { name: 'Close' }).last().click();

    // Editor writes are allowed.
    const editorPath = newImagePath(boardId, 'png');
    await uploadAsToken(editor.session.accessToken, editorPath, fixtures.png.buffer, 'image/png');
    const editorPatch = await patchFriendAsToken(
      editor.session.accessToken,
      friend.id,
      { image_path: editorPath },
      current.version,
    );
    expect(editorPatch.rows, 'an editor update must affect the row').toHaveLength(1);
    expect(
      (await selectRows<{ image_path: string }>('friends', { board_id: boardId }))[0].image_path,
    ).toBe(editorPath);

    // No browser role may delete a live object; only the service-role worker can.
    // Assert the raw Storage status: supabase-js reports an RLS-denied DELETE as
    // an empty result, which would hide a broken policy.
    const editorDelete = await deleteAsToken(editor.session.accessToken, editorPath);
    expect(editorDelete.ok, 'an editor Storage DELETE must be denied').toBe(false);
    expect(editorDelete.status).toBeGreaterThanOrEqual(400);
    expect(await objectExists(editorPath), 'editor DELETE must not remove the object').toBe(true);
    const ownerDelete = await deleteAsToken(owner.session.accessToken, friend.path);
    expect(ownerDelete.ok, 'an owner Storage DELETE must be denied').toBe(false);
    expect(ownerDelete.status).toBeGreaterThanOrEqual(400);
    expect(await objectExists(friend.path), 'the old object must survive until the worker').toBe(true);

    // Removing the viewer revokes their signed-URL access.
    await rpc(owner.page, 'remove_member', { p_board: boardId, p_user: viewer.session.userId });
    const removedSign = await signWithToken(viewer.session.accessToken, [editorPath]);
    expect(removedSign[0].signedUrl).toBeNull();
    expect(removedSign[0].error).toBeTruthy();

    await viewer.page.reload();
    await expect(
      viewer.page.getByText(/no longer have access|No access to this board/i).first(),
    ).toBeVisible({ timeout: 30_000 });
  } finally {
    await cleanup([boardId], [owner, stranger, editor, viewer]);
    await owner.context.close();
    await stranger.context.close();
    await editor.context.close();
    await viewer.context.close();
  }
});

test('friend delete and image replacement queue cleanup without browser deletes, and a re-reference cancels the queue row', async ({ browser }) => {
  test.skip(!isLocalMode(), 'Requires the local Supabase Storage stack.');
  const tag = suffix();
  const title = `Images cleanup ${tag}`;
  const owner = await newGuestPage(browser, { displayName: `Cleanup owner ${tag}` });
  const fixtures = await makeImageFixtures(owner.page);
  let boardId: string | null = null;

  try {
    boardId = await createBoardViaRpc(owner.page, {
      name: `Images cleanup ${tag}`,
      title,
      displayName: `Cleanup owner ${tag}`,
    });
    const friends = await addFriendsWithImages(owner.page, boardId, 2, {
      prefix: 'Cleanup',
      fixture: fixtures.jpeg,
    });
    await reloadBoard(owner.page, title);

    const storageDeletes: string[] = [];
    owner.page.on('request', (request) => {
      if (request.method() === 'DELETE' && request.url().includes('/storage/v1/object/')) {
        storageDeletes.push(request.url());
      }
    });

    await deleteFriendViaUi(owner.page, friends[0].name);
    await waitForQueueRows(boardId, (row) => row.object_path === friends[0].path && row.reason === 'friend_deleted');
    expect(await objectExists(friends[0].path), 'browser delete must not remove the object').toBe(true);

    await replaceFriendImageViaUi(owner.page, friends[1].name, fixtures.png);
    const afterReplace = await selectRows<{ id: string; name: string; image_path: string }>('friends', {
      board_id: boardId,
    });
    const friend2 = afterReplace.find((row) => row.name === friends[1].name);
    expect(friend2?.image_path).toBeTruthy();
    expect(friend2?.image_path).not.toBe(friends[1].path);
    const replacementPath = friend2!.image_path;

    await waitForQueueRows(
      boardId,
      (row) => row.object_path === friends[1].path && row.reason === 'image_replaced',
    );
    expect(await objectExists(replacementPath), 'the replacement object must exist').toBe(true);
    expect(await objectExists(friends[1].path), 'the replaced object survives until the worker').toBe(true);

    // Re-reference the old path. The friends trigger cancels its pending row
    // and queues the now-unreferenced replacement instead.
    const result = await admin()
      .from('friends')
      .update({ image_path: friends[1].path })
      .eq('id', friend2!.id);
    expect(result.error).toBeNull();
    await expect
      .poll(
        async () => (await queueRows(boardId!)).filter((row) => row.object_path === friends[1].path && !row.processed_at).length,
        { message: 'waiting for the re-reference to cancel the pending row', timeout: 15_000 },
      )
      .toBe(0);
    await waitForQueueRows(
      boardId,
      (row) => row.object_path === replacementPath && row.reason === 'image_replaced',
    );

    expect(storageDeletes, 'the browser must never issue a Storage DELETE').toEqual([]);

    // A friend created after the page loaded is not in local state. Deleting it
    // server-side must still queue its object (the trigger, not the client).
    const ghostPath = newImagePath(boardId, 'png');
    await uploadAsAdmin(ghostPath, fixtures.png.buffer, 'image/png');
    const ghost = await admin()
      .from('friends')
      .insert({ board_id: boardId, name: 'Ghost image', image_path: ghostPath, position: 999 })
      .select('id');
    expect(ghost.error).toBeNull();
    const ghostDelete = await admin().from('friends').delete().eq('id', ghost.data![0].id);
    expect(ghostDelete.error).toBeNull();
    await waitForQueueRows(
      boardId,
      (row) => row.object_path === ghostPath && row.reason === 'friend_deleted',
    );

    const worker = await runCleanupWorker();
    expect(worker.failed).toBe(0);
    expect(await objectExists(friends[0].path), 'deleted friend object is eventually removed').toBe(false);
    expect(await objectExists(replacementPath), 'cancelled replacement object is eventually removed').toBe(false);
    expect(await objectExists(ghostPath), 'an unseen row is eventually removed').toBe(false);
    expect(await objectExists(friends[1].path), 're-referenced object must survive the worker').toBe(true);
    await waitForQueueEmpty(boardId);
  } finally {
    await cleanup([boardId], [owner]);
    await owner.context.close();
  }
});

test('board delete queues every image, including a row the browser never loaded, and the worker removes them', async ({ browser }) => {
  test.skip(!isLocalMode(), 'Requires the local Supabase Storage stack.');
  const tag = suffix();
  const title = `Images board delete ${tag}`;
  const owner = await newGuestPage(browser, { displayName: `Delete owner ${tag}` });
  const fixtures = await makeImageFixtures(owner.page);
  let boardId: string | null = null;

  try {
    boardId = await createBoardViaRpc(owner.page, {
      name: `Images board delete ${tag}`,
      title,
      displayName: `Delete owner ${tag}`,
    });
    const friends = await addFriendsWithImages(owner.page, boardId, 2, {
      prefix: 'Board delete',
      fixture: fixtures.jpeg,
    });
    await reloadBoard(owner.page, title);

    // A row created after the page loaded is not in local state. Deleting the
    // board must still queue its object.
    const hiddenPath = newImagePath(boardId, 'png');
    await uploadAsAdmin(hiddenPath, fixtures.png.buffer, 'image/png');
    const hidden = await admin()
      .from('friends')
      .insert({ board_id: boardId, name: 'Hidden row', image_path: hiddenPath, position: 999 })
      .select('id');
    expect(hidden.error).toBeNull();

    const storageDeletes: string[] = [];
    owner.page.on('request', (request) => {
      if (request.method() === 'DELETE' && request.url().includes('/storage/v1/object/')) {
        storageDeletes.push(request.url());
      }
    });

    await deleteBoardViaUi(owner.page);
    const rows = await waitForQueueRows(boardId, () => true, 3, 30_000);
    expect(new Set(rows.map((row) => row.object_path))).toEqual(
      new Set([friends[0].path, friends[1].path, hiddenPath]),
    );
    expect(rows.every((row) => row.reason === 'board_deleted')).toBe(true);
    expect(storageDeletes).toEqual([]);

    for (const path of [friends[0].path, friends[1].path, hiddenPath]) {
      expect(await objectExists(path), `${path} must survive until the worker`).toBe(true);
    }

    const worker = await runCleanupWorker();
    expect(worker.failed).toBe(0);
    expect(await objectNames(boardId)).toEqual([]);
    await waitForQueueEmpty(boardId);
  } finally {
    await cleanup([boardId], [owner]);
    await owner.context.close();
  }
});

test('duplicate board copies images and survives source deletion after cleanup', async ({ browser }) => {
  test.skip(!isLocalMode(), 'Requires the local Supabase Storage stack.');
  const tag = suffix();
  const title = `Images duplicate ${tag}`;
  const owner = await newGuestPage(browser, { displayName: `Copy owner ${tag}` });
  const fixtures = await makeImageFixtures(owner.page);
  let boardId: string | null = null;
  let copyId: string | null = null;

  try {
    boardId = await createBoardViaRpc(owner.page, {
      name: `Images duplicate ${tag}`,
      title,
      displayName: `Copy owner ${tag}`,
    });
    const source = await addFriendsWithImages(owner.page, boardId, 2, {
      prefix: 'Copy',
      fixture: fixtures.jpeg,
    });
    await reloadBoard(owner.page, title);

    copyId = await duplicateBoardViaUi(owner.page);
    const copyRows = await selectRows<{ name: string; image_path: string }>('friends', {
      board_id: copyId,
    });
    expect(copyRows).toHaveLength(2);
    for (const row of copyRows) {
      expect(row.image_path).toMatch(new RegExp(`^${copyId}/[A-Za-z0-9._-]+$`));
      expect(source.map((friend) => friend.path)).not.toContain(row.image_path);
    }
    expect(await objectNames(copyId)).toHaveLength(2);

    const copySigned = await signWithToken(
      owner.session.accessToken,
      copyRows.map((row) => row.image_path),
    );
    for (const item of copySigned) {
      expect(item.error).toBeNull();
      expect((await fetchSigned(item.signedUrl!)).status).toBe(200);
    }

    await deleteBoard(boardId);
    await runCleanupWorker();
    expect(await objectNames(boardId), 'source objects are drained').toEqual([]);
    expect(await objectNames(copyId), 'the copy owns its own objects').toHaveLength(2);
    await waitForQueueEmpty(boardId);
    await waitForQueueEmpty(copyId);

    await reloadBoard(owner.page, title);
    await loadLazyImages(owner.page);
    const rendered = await owner.page.evaluate(
      () => Array.from(document.querySelectorAll('main img') as NodeListOf<HTMLImageElement>).filter((image) => image.naturalWidth > 0).length,
    );
    expect(rendered, 'the copy still renders its images after the source is gone').toBeGreaterThan(0);
  } finally {
    await cleanup([boardId, copyId], [owner]);
    await owner.context.close();
  }
});

test('an empty board duplicates', async ({ browser }) => {
  test.skip(!isLocalMode(), 'Requires the local Supabase Storage stack.');
  const tag = suffix();
  const title = `Images empty copy ${tag}`;
  const owner = await newGuestPage(browser, { displayName: `Empty owner ${tag}` });
  let boardId: string | null = null;
  let copyId: string | null = null;

  try {
    boardId = await createBoardViaRpc(owner.page, {
      name: `Images empty copy ${tag}`,
      title,
      displayName: `Empty owner ${tag}`,
    });
    await expect.poll(() => countRows('friends', { board_id: boardId! })).toBe(0);

    copyId = await duplicateBoardViaUi(owner.page);
    await expect.poll(() => countRows('friends', { board_id: copyId! })).toBe(0);
    await expect.poll(() => countRows('tiers', { board_id: copyId! })).toBe(6);
    await expect(owner.page.locator('h1')).toContainText(title);
    await expect(owner.page.locator('section[aria-label="Not ranked"]')).toContainText('0');
  } finally {
    await cleanup([boardId, copyId], [owner]);
    await owner.context.close();
  }
});

test('a failed duplicate copy queues its destination objects for cleanup', async ({ browser }) => {
  test.skip(!isLocalMode(), 'Requires the local Supabase Storage stack.');
  const tag = suffix();
  const title = `Images failed copy ${tag}`;
  const owner = await newGuestPage(browser, { displayName: `Failed copy owner ${tag}` });
  const fixtures = await makeImageFixtures(owner.page);
  let boardId: string | null = null;
  let copyId: string | null = null;

  try {
    boardId = await createBoardViaRpc(owner.page, {
      name: `Images failed copy ${tag}`,
      title,
      displayName: `Failed copy owner ${tag}`,
    });
    await addFriendsWithImages(owner.page, boardId, 2, {
      prefix: 'Failed copy',
      fixture: fixtures.jpeg,
    });
    await reloadBoard(owner.page, title);

    let copyRequests = 0;
    await owner.page.route('**/storage/v1/object/copy', async (route) => {
      if (route.request().method() !== 'POST') {
        await route.continue();
        return;
      }
      copyRequests += 1;
      // Let the server write the copy, then lose the response as a flaky
      // network would. The client must queue the destination path it generated.
      const response = await route.fetch();
      expect(response.ok()).toBeTruthy();
      await route.abort('failed');
    });

    copyId = await duplicateBoardViaUi(owner.page);
    expect(copyRequests).toBe(2);

    const copyRows = await selectRows<{ image_path: string | null }>('friends', {
      board_id: copyId,
    });
    expect(copyRows).toHaveLength(2);
    expect(copyRows.every((row) => row.image_path === null)).toBe(true);

    const queued = await waitForQueueRows(copyId, (row) => row.reason === 'client_requested', 2);
    for (const row of queued) {
      expect(row.object_path.startsWith(`${copyId}/`)).toBe(true);
    }
    expect(await objectNames(copyId), 'the copies landed before the response was lost').toHaveLength(2);

    const worker = await runCleanupWorker();
    expect(worker.failed).toBe(0);
    expect(await objectNames(copyId)).toEqual([]);
    await waitForQueueEmpty(copyId);
  } finally {
    await cleanup([boardId, copyId], [owner]);
    await owner.context.close();
  }
});

test('upload retry via x-upsert and retried add_friends/duplicate_board are idempotent', async ({ browser }) => {
  test.skip(!isLocalMode(), 'Requires the local Supabase Storage stack.');
  const tag = suffix();
  const title = `Images retry ${tag}`;
  const owner = await newGuestPage(browser, { displayName: `Retry owner ${tag}` });
  const fixtures = await makeImageFixtures(owner.page);
  let boardId: string | null = null;
  let idempotentCopyId: string | null = null;

  try {
    boardId = await createBoardViaRpc(owner.page, {
      name: `Images retry ${tag}`,
      title,
      displayName: `Retry owner ${tag}`,
    });

    // A lost upload response is retried by the app against the same path.
    let droppedUpload = false;
    await owner.page.route('**/storage/v1/object/friend-images/**', async (route) => {
      if (route.request().method() !== 'POST') {
        await route.continue();
        return;
      }
      if (!droppedUpload) {
        droppedUpload = true;
        const response = await route.fetch();
        expect(response.ok()).toBeTruthy();
        await route.abort('failed');
        return;
      }
      await route.continue();
    });

    const dialog = await openAddFriends(owner.page);
    await dialog.locator('input[type="file"]').setInputFiles(fixtures.jpeg);
    await dialog.getByRole('button', { name: 'Add 1 friend' }).click();
    await expect(dialog).toBeHidden({ timeout: 90_000 });
    await waitForSaveSettled(owner.page);
    expect(droppedUpload).toBe(true);
    await expect.poll(() => countRows('friends', { board_id: boardId! })).toBe(1);
    expect(await objectNames(boardId)).toHaveLength(1);
    await owner.page.unroute('**/storage/v1/object/friend-images/**');

    // A retried add_friends with the same request id returns the original row.
    const path = newImagePath(boardId, 'png');
    await uploadAsToken(owner.session.accessToken, path, fixtures.png.buffer, 'image/png');
    const requestId = randomUUID();
    const items = [{ name: 'Idempotent add', image_path: path, position: 200 }];
    const first = await rpc<Array<{ id: string }>>(owner.page, 'add_friends', {
      p_board: boardId,
      p_items: items,
      p_request_id: requestId,
    });
    const second = await rpc<Array<{ id: string }>>(owner.page, 'add_friends', {
      p_board: boardId,
      p_items: items,
      p_request_id: requestId,
    });
    expect(second[0]?.id).toBe(first[0]?.id);
    expect(await countRows('friends', { board_id: boardId, name: 'Idempotent add' })).toBe(1);
    expect(await objectNames(boardId)).toHaveLength(2);

    // Re-upload to the same path (x-upsert) must overwrite, not duplicate.
    await uploadAsToken(owner.session.accessToken, path, fixtures.png.buffer, 'image/png');
    expect(await objectNames(boardId)).toHaveLength(2);

    // A retried duplicate_board with the same request id returns the same board.
    const dupRequestId = randomUUID();
    const firstCopy = await rpc<Array<{ new_board: string }>>(owner.page, 'duplicate_board', {
      p_source: boardId,
      p_name: `Idempotent copy ${tag}`,
      p_request_id: dupRequestId,
    });
    const secondCopy = await rpc<Array<{ new_board: string }>>(owner.page, 'duplicate_board', {
      p_source: boardId,
      p_name: `Idempotent copy ${tag}`,
      p_request_id: dupRequestId,
    });
    idempotentCopyId = firstCopy[0]?.new_board ?? null;
    expect(secondCopy[0]?.new_board).toBe(idempotentCopyId);
    expect(await countRows('boards', { name: `Idempotent copy ${tag}` })).toBe(1);
    expect(await countRows('friends', { board_id: idempotentCopyId! })).toBe(
      await countRows('friends', { board_id: boardId }),
    );

    const copyRows = await selectRows<{ image_path: string | null }>('friends', {
      board_id: idempotentCopyId,
    });
    expect(copyRows.every((row) => row.image_path === null)).toBe(true);
  } finally {
    await cleanup([boardId, idempotentCopyId], [owner]);
    await owner.context.close();
  }
});

test('PNG export of Classic and Iceberg includes real and lazy/off-screen images with no CORS taint', async ({ browser }, testInfo) => {
  test.skip(!isLocalMode(), 'Requires the local Supabase Storage stack.');
  const tag = suffix();
  const title = `Images export ${tag}`;
  const owner = await newGuestPage(browser, { displayName: `Export owner ${tag}` });
  const fixtures = await makeImageFixtures(owner.page);
  const consoleErrors: string[] = [];
  owner.page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  let boardId: string | null = null;

  try {
    boardId = await createBoardViaRpc(owner.page, {
      name: `Images export ${tag}`,
      title,
      displayName: `Export owner ${tag}`,
    });
    await addFriendsWithImages(owner.page, boardId, 12, {
      prefix: 'Export',
      fixture: fixtures.jpeg,
    });
    const [marker] = await addFriendsWithImages(owner.page, boardId, 1, {
      prefix: 'Marker',
      fixture: fixtures.marker,
    });
    await rankFriendsAcrossTiers(owner.page, boardId);

    // Put the uniquely-coloured marker in the last tier, so it is below the fold
    // in both views. Its colour is how the exported PNG is checked.
    const tiers = await admin()
      .from('tiers')
      .select('id')
      .eq('board_id', boardId)
      .order('position');
    if (tiers.error) throw new Error(`Tier read failed: ${tiers.error.message}`);
    const tierIds = (tiers.data ?? []).map((row: { id: string }) => row.id);
    await rpc(owner.page, 'apply_friend_layout', {
      p_board: boardId,
      p_moves: [{ id: marker.id, tier_id: tierIds[tierIds.length - 1], position: 999 }],
      p_action: 'layout_applied',
      p_meta: {},
      p_request_id: randomUUID(),
    });

    await reloadBoard(owner.page, title);
    await loadLazyImages(owner.page);

    const offscreen = await countOffscreenImages(owner.page);
    expect(offscreen, 'the fixture must include at least one lazy/off-screen card').toBeGreaterThan(0);
    expect(
      await isBelowTheFold(owner.page, marker.name),
      'the marker picture must be below the fold before exporting',
    ).toBe(true);

    const classic = await exportBoardPng(owner.page, testInfo, 'classic');
    const classicSize = assertValidPng(classic);
    expect(classicSize.width).toBeGreaterThan(100);
    expect(owner.page.getByText(/Export failed/i)).toHaveCount(0);
    expect(
      await countPngColor(owner.page, classic, [210, 30, 155]),
      'the below-the-fold marker picture is inside the Classic export',
    ).toBeGreaterThan(50);

    await owner.page.getByRole('tab', { name: 'Iceberg' }).click();
    await expect(owner.page.locator('section[aria-label^="S layer"]')).toBeVisible();
    await loadLazyImages(owner.page);
    expect(
      await isBelowTheFold(owner.page, marker.name),
      'the marker picture must be below the fold in the iceberg',
    ).toBe(true);

    const iceberg = await exportBoardPng(owner.page, testInfo, 'iceberg');
    assertValidPng(iceberg);
    expect(owner.page.getByText(/Export failed/i)).toHaveCount(0);
    expect(
      await countPngColor(owner.page, iceberg, [210, 30, 155]),
      'the below-the-fold marker picture is inside the Iceberg export',
    ).toBeGreaterThan(50);

    const taintErrors = consoleErrors.filter((text) => /tainted|SecurityError|CORS|Failed to load/i.test(text));
    expect(taintErrors, 'no canvas/CORS taint during export').toEqual([]);
  } finally {
    await cleanup([boardId], [owner]);
    await owner.context.close();
  }
});
