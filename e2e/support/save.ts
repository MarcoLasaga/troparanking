import { expect, type Page } from '@playwright/test';

/**
 * Wait until the board's save indicator leaves "saving" and reports a settled
 * state. Use this after a mutation and before reloading or asserting in SQL.
 */
export async function waitForSaveSettled(page: Page, timeout = 15_000): Promise<void> {
  const indicator = page.locator('[data-testid="save-state"]:visible').first();
  await expect(indicator).toBeVisible();

  await expect
    .poll(
      async () => {
        const state = await indicator.getAttribute('data-state');
        if (state === 'error') {
          throw new Error('The board reported "Not saved"; see the toast or the browser console for details.');
        }
        return state;
      },
      { message: 'waiting for the board save indicator to settle', timeout },
    )
    .toBe('saved');
}
