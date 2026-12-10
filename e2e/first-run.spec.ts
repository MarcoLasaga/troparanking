import { expect, test, type Browser, type Page } from '@playwright/test';
import {
  cleanupBoardAndUser,
  createBoardViaUi,
  deleteUser,
  isLocalMode,
  newGuestPage,
  waitForBoardReady,
  waitForSaveSettled,
  type GuestPage,
} from './support';
import { authUser } from './support/auth';
import {
  COLLAB_VIEWPORT,
  createEditorInviteLink,
  dragCardToTier,
  expectCardInTier,
  joinBoardWithInvite,
  trackPageDiagnostics,
  waitForSaveState,
} from './support/realtime';

/**
 * Release gate for SPEC success criterion 1: a brand-new owner creates a board,
 * bulk-adds ten friends with real photos, shares an editor link, and a second
 * browser joins with only a display name and moves a card — in under five
 * minutes.
 *
 * Everything runs against the real local Supabase stack (Auth, Storage,
 * Postgres, Realtime, Presence). No board is pre-seeded and no endpoint is
 * mocked.
 */
test.describe('first-run journey', () => {
  test.skip(!isLocalMode(), 'This release gate needs the local Supabase stack and its service-role fixtures.');
  test.setTimeout(480_000);

  const FRIEND_COUNT = 10;
  const FIVE_MINUTES = 5 * 60 * 1000;

  /** Real PNG files with distinct colours and sizes, generated in the browser. */
  async function makeFriendPhotos(page: Page): Promise<Array<{ name: string; mimeType: string; buffer: Buffer }>> {
    const encoded = await page.evaluate(async (count) => {
      const palette = [
        '#e2b14b', '#8fc27a', '#5bb5a2', '#6c9bd1', '#a38bd0',
        '#d4707a', '#c98b4b', '#4f9d8a', '#8872b0', '#c05a72',
      ];
      return Promise.all(
        Array.from({ length: count }, (_, i) => new Promise<string>((resolve) => {
          const canvas = document.createElement('canvas');
          canvas.width = 320 + i * 8;
          canvas.height = 240 + i * 6;
          const ctx = canvas.getContext('2d');
          if (!ctx) throw new Error('Canvas 2D context is unavailable.');
          ctx.fillStyle = palette[i % palette.length];
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.fillStyle = 'rgba(255,255,255,0.85)';
          ctx.font = 'bold 72px sans-serif';
          ctx.fillText(String(i + 1), 24, 108);
          resolve(canvas.toDataURL('image/png').split(',')[1]);
        })),
      );
    }, FRIEND_COUNT);

    return encoded.map((base64, i) => ({
      name: `Friend ${String(i + 1).padStart(2, '0')}.png`,
      mimeType: 'image/png',
      buffer: Buffer.from(base64, 'base64'),
    }));
  }

  function friendName(n: number): string {
    return `Friend ${String(n).padStart(2, '0')}`;
  }

  async function bulkAddTen(page: Page, files: Array<{ name: string; mimeType: string; buffer: Buffer }>) {
    await page.getByRole('button', { name: 'Add friend', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Add friends' });
    await expect(dialog).toBeVisible();
    await dialog.locator('input[type="file"]').setInputFiles(files);
    const add = dialog.getByRole('button', { name: `Add ${FRIEND_COUNT} friends` });
    await expect(add).toBeEnabled();
    await add.click();
    await expect(dialog).toBeHidden({ timeout: 180_000 });
  }

  /** Every card must render a real image, not the portrait/skeleton fallback. */
  async function expectImagesLoaded(page: Page) {
    for (let i = 1; i <= FRIEND_COUNT; i += 1) {
      const card = page.locator(`[aria-label^="${friendName(i)}."]`).first();
      await expect(card).toBeVisible({ timeout: 60_000 });
      const img = card.locator('img');
      await expect.poll(
        () => img.evaluate((el) => (el as HTMLImageElement).naturalWidth),
        { message: `waiting for the photo on ${friendName(i)}`, timeout: 60_000 },
      ).toBeGreaterThan(0);
    }
  }

  function icebergLayer(page: Page, tierName: string, label: string) {
    return page.locator(`section[aria-label="${tierName} layer ${label}"]`).first();
  }

  /** Drag a card to an Iceberg layer's drop zone (Classic's helper targets tier rows). */
  async function dragCardToIcebergLayer(page: Page, name: string, tierName: string, label: string) {
    const card = page.locator(`[aria-label^="${name}. Press E to edit"]`).first();
    const drop = icebergLayer(page, tierName, label).locator('[data-container]').first();
    await expect(card).toBeVisible();
    await expect(drop).toBeVisible();

    const source = await card.boundingBox();
    const target = await drop.boundingBox();
    if (!source || !target) throw new Error(`Cannot drag "${name}" in Iceberg: missing bounding box.`);

    const startX = source.x + source.width / 2;
    const startY = source.y + source.height / 2;
    const endX = target.x + Math.max(24, target.width * 0.75);
    const endY = target.y + target.height / 2;

    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX + 10, startY + 2, { steps: 2 });
    await page.waitForTimeout(60);
    await page.mouse.move(endX, endY, { steps: 12 });
    await page.waitForTimeout(80);
    await page.mouse.up();
  }

  test('a new owner adds ten photo friends and a second browser joins and moves a card in under five minutes', async ({
    browser,
  }, testInfo) => {
    let owner: GuestPage | null = null;
    let editor: GuestPage | null = null;
    let boardId: string | null = null;

    const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const ownerName = `First run owner ${suffix}`;
    const editorName = `First run editor ${suffix}`;
    const title = `First run ${suffix}`;

    async function cleanup() {
      await owner?.context.close().catch(() => undefined);
      await editor?.context.close().catch(() => undefined);
      if (!isLocalMode()) return;
      await cleanupBoardAndUser(boardId, owner?.session.userId ?? null);
      if (editor?.session.userId) await deleteUser(editor.session.userId).catch(() => undefined);
    }

    try {
      owner = await newGuestPage(browser, {
        displayName: ownerName,
        contextOptions: { viewport: COLLAB_VIEWPORT },
      });
      const ownerDiagnostics = trackPageDiagnostics(owner.page);

      // The release clock starts at board creation, not at browser startup.
      const start = Date.now();
      boardId = await createBoardViaUi(owner.page, {
        name: `First run ${suffix}`,
        title,
        displayName: ownerName,
      });

      // The default six tiers are present before any friend is added.
      for (const tier of ['S', 'A', 'B', 'C', 'D', 'F']) {
        await expect(owner.page.locator(`section[aria-label^="${tier} tier "]`).first()).toBeVisible();
      }

      // Ten real photos through the real bulk-add dialog and Storage upload.
      const files = await makeFriendPhotos(owner.page);
      await bulkAddTen(owner.page, files);
      await expect(
        owner.page.locator('section[aria-label="Not ranked"] [aria-label^="Friend "]'),
      ).toHaveCount(FRIEND_COUNT, { timeout: 60_000 });
      await expectImagesLoaded(owner.page);

      // A real editor invitation through the Share dialog.
      const inviteLink = await createEditorInviteLink(owner.page);

      // A second independent browser context joins with only a display name.
      editor = await newGuestPage(browser, {
        displayName: editorName,
        contextOptions: { viewport: COLLAB_VIEWPORT },
      });
      const editorDiagnostics = trackPageDiagnostics(editor.page);
      await joinBoardWithInvite(editor.page, inviteLink, editorName, title);
      const editorUser = await authUser(editor.page);
      expect(editorUser?.is_anonymous, 'the joining editor must stay an anonymous guest').toBe(true);
      expect(editorUser?.email, 'joining must not require an email address').toBeFalsy();

      // The editor moves a friend; the owner must see it within two seconds,
      // without a reload. This is the end of the timed journey.
      await dragCardToTier(editor.page, friendName(1), 'S');
      await expectCardInTier(editor.page, friendName(1), 'S', 5_000);
      await expectCardInTier(owner.page, friendName(1), 'S', 2_000);
      await waitForSaveSettled(editor.page);

      const elapsed = Date.now() - start;
      const elapsedSeconds = (elapsed / 1000).toFixed(1);
      console.log(`[first-run] board creation → owner observed the editor's move: ${elapsedSeconds}s`);
      testInfo.annotations.push({
        type: 'first-run elapsed',
        description: `${elapsedSeconds}s from board creation to the owner observing the editor's move`,
      });
      expect(elapsed, 'the first-run journey must complete in under five minutes').toBeLessThan(FIVE_MINUTES);

      // Classic and Iceberg share one dataset.
      await owner.page.getByRole('tab', { name: 'Iceberg' }).click();
      await expect(
        icebergLayer(owner.page, 'S', 'LEGENDARY').getByTitle(friendName(1), { exact: true }),
      ).toBeVisible({ timeout: 5_000 });

      // The editor moves a different friend in Iceberg; the owner's Classic view
      // reflects it.
      await editor.page.getByRole('tab', { name: 'Iceberg' }).click();
      await dragCardToIcebergLayer(editor.page, friendName(2), 'A', 'ELITE');
      await expect(
        icebergLayer(editor.page, 'A', 'ELITE').getByTitle(friendName(2), { exact: true }),
      ).toBeVisible({ timeout: 5_000 });
      // The optimistic Iceberg card is visible before the write lands; wait for
      // confirmation, then apply the two-second propagation budget.
      await waitForSaveSettled(editor.page);
      await owner.page.getByRole('tab', { name: 'Classic' }).click();
      await expectCardInTier(owner.page, friendName(2), 'A', 2_000);

      // Reload the editor: both placements persist and the save state is confirmed.
      // The view mode is remembered, so switch back from Iceberg to Classic first.
      await editor.page.reload();
      await waitForBoardReady(editor.page, title);
      await editor.page.getByRole('tab', { name: 'Classic' }).click();
      await expectCardInTier(editor.page, friendName(1), 'S', 10_000);
      await expectCardInTier(editor.page, friendName(2), 'A', 10_000);
      await waitForSaveState(editor.page, 'saved');

      expect(ownerDiagnostics.pageErrors).toEqual([]);
      expect(editorDiagnostics.pageErrors).toEqual([]);
      expect(ownerDiagnostics.consoleErrors).toEqual([]);
      expect(editorDiagnostics.consoleErrors).toEqual([]);
    } finally {
      await cleanup();
    }
  });
});
