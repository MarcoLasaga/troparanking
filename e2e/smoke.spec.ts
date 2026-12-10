import { expect, test } from '@playwright/test';
import {
  addFriendWithoutPhotoViaUi,
  cleanupBoardAndUser,
  countRows,
  createBoardViaUi,
  deleteBoardViaUi,
  isLocalMode,
  newGuestPage,
  selectRows,
  waitForBoardReady,
  waitForSaveSettled,
} from './support';

test.describe('smoke', () => {
  test('landing → create board → six tiers → add friend → reload persists', async ({ browser }) => {
    const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const boardName = `E2E smoke ${suffix}`;
    const title = `Who is actually S tier? ${suffix}`;
    const friendName = `Friend ${suffix}`;

    const guest = await newGuestPage(browser, { displayName: `E2E owner ${suffix}` });
    const { page } = guest;
    let boardId: string | null = null;

    try {
      await expect(page.getByRole('heading', { name: /Your friends\./ })).toBeVisible();

      boardId = await createBoardViaUi(page, {
        name: boardName,
        title,
        displayName: `E2E owner ${suffix}`,
      });

      const tierSections = page.locator('main section[aria-label*=" tier "]');
      await expect(tierSections).toHaveCount(6);
      for (const tier of ['S', 'A', 'B', 'C', 'D', 'F']) {
        await expect(page.locator(`main section[aria-label^="${tier} tier "]`)).toHaveCount(1);
      }

      if (isLocalMode()) {
        const tiers = await selectRows<{ name: string }>('tiers', { board_id: boardId });
        expect(tiers.map((tier) => tier.name).sort()).toEqual(['A', 'B', 'C', 'D', 'F', 'S']);
      }

      await addFriendWithoutPhotoViaUi(page, friendName);
      await waitForSaveSettled(page);

      if (isLocalMode()) {
        expect(await countRows('friends', { board_id: boardId, name: friendName })).toBe(1);
      }

      await page.reload();
      await waitForBoardReady(page, title);
      await expect(tierSections).toHaveCount(6);
      await expect(
        page.locator('section[aria-label="Not ranked"]').getByTitle(friendName),
      ).toBeVisible();

      if (isLocalMode()) {
        expect(await countRows('tiers', { board_id: boardId })).toBe(6);
        expect(await countRows('friends', { board_id: boardId, name: friendName })).toBe(1);
      }
    } finally {
      if (isLocalMode()) {
        await cleanupBoardAndUser(boardId, guest.session.userId);
      } else if (boardId) {
        // Deployed mode has no service-role key; leave no board behind when possible.
        await deleteBoardViaUi(page).catch((error) => console.warn(`[e2e] cleanup failed: ${String(error)}`));
      }
      await guest.context.close();
    }
  });
});
