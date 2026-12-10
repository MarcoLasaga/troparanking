import { expect, test, type Browser } from '@playwright/test';
import {
  addFriendWithoutPhotoViaUi,
  cleanupBoardAndUser,
  createBoardViaUi,
  deleteBoardViaUi,
  deleteUser,
  isDeployedMode,
  isLocalMode,
  newGuestPage,
  waitForBoardReady,
  waitForSaveSettled,
  type GuestPage,
} from './support';
import {
  COLLAB_VIEWPORT,
  createEditorInviteLink,
  dragCardToTier,
  expectCardInTier,
  expectPresence,
  joinBoardWithInvite,
  readSaveStateLog,
  startSaveStateLog,
  trackPageDiagnostics,
  waitForSaveState,
} from './support/realtime';

/**
 * Two independent browser contexts against the real local Supabase stack:
 * Auth, RLS, Postgres, Realtime and Presence are never mocked. The second
 * context joins through the real `/join/:token` page.
 *
 * Visibility-change resync (a tab hidden for more than 60 s) is not simulated
 * here; Chromium cannot make `document.hidden` true for a deterministic period
 * under Playwright. The `online` event path, which shares the same resync code,
 * is covered instead. The visibility path stays a documented manual check.
 */
test.describe('realtime collaboration', () => {
  test.skip(isDeployedMode(), 'This spec needs the local Supabase stack and its service-role fixtures.');
  test.setTimeout(120_000);

  interface Collaboration {
    boardId: string;
    title: string;
    friendName: string;
    editorName: string;
    owner: GuestPage;
    editor: GuestPage;
  }

  async function openCollaboration(browser: Browser, label: string): Promise<Collaboration> {
    const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const ownerName = `Owner ${suffix}`;
    const editorName = `Editor ${suffix}`;
    const title = `Realtime ${label} ${suffix}`;
    const friendName = `Friend ${label} ${suffix}`;

    const owner = await newGuestPage(browser, {
      displayName: ownerName,
      contextOptions: { viewport: COLLAB_VIEWPORT },
    });
    const boardId = await createBoardViaUi(owner.page, {
      name: `E2E ${label} ${suffix}`,
      title,
      displayName: ownerName,
    });
    await addFriendWithoutPhotoViaUi(owner.page, friendName);

    const inviteLink = await createEditorInviteLink(owner.page);
    const editor = await newGuestPage(browser, {
      displayName: editorName,
      contextOptions: { viewport: COLLAB_VIEWPORT },
    });
    await joinBoardWithInvite(editor.page, inviteLink, editorName, title);

    return { boardId, title, friendName, editorName, owner, editor };
  }

  async function closeCollaboration(collab: Collaboration | null): Promise<void> {
    if (!collab) return;
    await collab.owner.context.close().catch(() => undefined);
    await collab.editor.context.close().catch(() => undefined);
    if (!isLocalMode()) return;
    await cleanupBoardAndUser(collab.boardId, collab.owner.session.userId);
    await deleteUser(collab.editor.session.userId).catch(() => undefined);
  }

  test('move propagates both ways within 2s, presence dedupes tabs, and reload persists', async ({ browser }) => {
    const collab = await openCollaboration(browser, 'live');
    const { owner, editor, friendName, title } = collab;
    const ownerDiagnostics = trackPageDiagnostics(owner.page);
    const editorDiagnostics = trackPageDiagnostics(editor.page);

    try {
      // Both clients are on the private channel and have tracked presence.
      await expectPresence(owner.page, 2);
      await expectPresence(editor.page, 2);

      // A move made by the owner appears in the editor without a reload or a
      // manual refetch. The poll budget is the two-second acceptance target.
      await startSaveStateLog(owner.page);
      await dragCardToTier(owner.page, friendName, 'S');
      await expectCardInTier(editor.page, friendName, 'S', 2_000);
      await waitForSaveSettled(owner.page);

      const saveLog = await readSaveStateLog(owner.page);
      expect(saveLog).toContain('saving');
      expect(saveLog.lastIndexOf('saved')).toBeGreaterThan(saveLog.indexOf('saving'));

      // The reverse direction: the editor moves and the owner sees it live.
      await dragCardToTier(editor.page, friendName, 'A');
      await expectCardInTier(owner.page, friendName, 'A', 2_000);
      await waitForSaveSettled(editor.page);

      // Presence is keyed by user id. A second tab for the same user must not
      // add a viewer (this is the intended product behaviour).
      const secondTab = await owner.context.newPage();
      await secondTab.goto(`/b/${collab.boardId}`);
      await waitForBoardReady(secondTab, title);
      await secondTab.waitForTimeout(1_500);
      await expectPresence(owner.page, 2);
      // Closing the duplicate tab leaves the owner's first tab online.
      await secondTab.close();
      await expectPresence(owner.page, 2);

      // When the editor leaves, the owner's presence drops to one viewer.
      await editor.context.close();
      await expectPresence(owner.page, 1, 20_000);

      // Reload restores the last confirmed state.
      await owner.page.reload();
      await waitForBoardReady(owner.page, title);
      await expectCardInTier(owner.page, friendName, 'A', 5_000);

      expect(ownerDiagnostics.pageErrors).toEqual([]);
      expect(editorDiagnostics.pageErrors).toEqual([]);
      expect(ownerDiagnostics.consoleErrors).toEqual([]);
      expect(editorDiagnostics.consoleErrors).toEqual([]);
    } finally {
      await closeCollaboration(collab);
    }
  });

  test('offline write rolls back, transient failure keeps the board, and online resync catches up', async ({ browser }) => {
    const collab = await openCollaboration(browser, 'offline');
    const { owner, editor, friendName, title } = collab;
    const editorDiagnostics = trackPageDiagnostics(editor.page);

    try {
      // Start in a confirmed state both clients agree on.
      await dragCardToTier(owner.page, friendName, 'S');
      await expectCardInTier(editor.page, friendName, 'S', 2_000);
      await waitForSaveSettled(owner.page);

      await startSaveStateLog(editor.page);
      await editor.context.setOffline(true);

      // A resync triggered while the network is down must not clear a board
      // that is already ready (P0.2).
      await editor.page.evaluate(() => window.dispatchEvent(new Event('online')));
      // The resync retries with backoff for ~3.5 s before giving up.
      await editor.page.waitForTimeout(5_000);
      await expect(editor.page.locator('h1')).toContainText(title);
      await expect(editor.page.getByText('Could not load the board')).toHaveCount(0);

      // A write made while offline is attempted, fails after retries, and the
      // optimistic card is visibly rolled back to its confirmed tier.
      await dragCardToTier(editor.page, friendName, 'A');
      await waitForSaveState(editor.page, 'error', 20_000);
      await expectCardInTier(editor.page, friendName, 'S', 5_000);

      const saveLog = await readSaveStateLog(editor.page);
      expect(saveLog).toContain('saving');
      expect(saveLog.lastIndexOf('error')).toBeGreaterThan(saveLog.indexOf('saving'));

      // While the editor is disconnected, the owner ranks the friend again.
      await dragCardToTier(owner.page, friendName, 'D');
      await waitForSaveSettled(owner.page);
      await expectCardInTier(owner.page, friendName, 'D', 5_000);

      // Coming back online fires the online handler and resyncs the board.
      await editor.context.setOffline(false);
      await editor.page.evaluate(() => window.dispatchEvent(new Event('online')));
      await expectCardInTier(editor.page, friendName, 'D', 20_000);
      await expectPresence(editor.page, 2, 20_000);

      expect(editorDiagnostics.pageErrors).toEqual([]);
    } finally {
      await closeCollaboration(collab);
    }
  });

  test('a removed member sees no access after refetch', async ({ browser }) => {
    const collab = await openCollaboration(browser, 'removed');
    const { owner, editor, editorName } = collab;

    try {
      await expectPresence(owner.page, 2);

      // Remove the editor through the owner's real Settings UI.
      await owner.page.getByRole('button', { name: 'Board settings' }).click();
      const settings = owner.page.getByRole('dialog', { name: 'Board settings' });
      await expect(settings).toBeVisible();
      const removed = owner.page.waitForResponse(
        (response) =>
          response.url().includes('/rpc/remove_member') && response.request().method() === 'POST',
      );
      await settings.getByRole('button', { name: `Remove ${editorName}` }).click();
      await removed;
      await settings.getByRole('button', { name: 'Close' }).click();

      // The membership DELETE arrives on the private channel and the open
      // editor is blocked immediately, before any manual refetch.
      await expect(
        editor.page.getByRole('heading', { name: 'You no longer have access' }),
      ).toBeVisible({ timeout: 10_000 });

      // Refetching an already-open board must surface the loss of access.
      await editor.page.reload();
      await expect(
        editor.page.getByRole('heading', { name: 'No access to this board' }),
      ).toBeVisible();

      // The owner still has the board.
      await waitForBoardReady(owner.page, collab.title);
    } finally {
      await closeCollaboration(collab);
    }
  });

  test('a deleted board shows no access after refetch', async ({ browser }) => {
    const collab = await openCollaboration(browser, 'deleted');
    const { owner, editor } = collab;

    try {
      await expectPresence(owner.page, 2);

      await deleteBoardViaUi(owner.page);
      await expect(owner.page).toHaveURL(/\/boards(?:\/)?$/);

      await editor.page.reload();
      await expect(
        editor.page.getByRole('heading', { name: 'No access to this board' }),
      ).toBeVisible();
    } finally {
      await closeCollaboration(collab);
    }
  });
});
