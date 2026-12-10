import { devices, expect, test, type BrowserContextOptions } from '@playwright/test';
import {
  cleanupBoardAndUser,
  isLocalMode,
  newGuestPage,
  waitForBoardReady,
  waitForSaveSettled,
} from './support';
import {
  dropZone,
  expectNoHorizontalOverflow,
  friendCard,
  seedMobileBoard,
  touchDragMobile,
  type SeededMobileBoard,
} from './support/mobile';

/**
 * Mobile emulation coverage for #9.
 *
 * These tests use the configured `mobile-chromium` (Pixel 7) and
 * `mobile-webkit` (iPhone 14) projects. Touch input is real end-to-end:
 * Chromium receives CDP `Input.dispatchTouchEvent`, WebKit receives synthetic
 * `TouchEvent`s. Neither project is a physical device; see
 * `docs/agents/reports/mobile.md` for the checks that stay manual.
 *
 * The suite intentionally talks to the local Supabase stack for fixtures. The
 * deployed runner skips it rather than pretending emulator coverage is
 * production coverage.
 */

const LONG_TITLE =
  'Whose group chat energy is the most unhinged? A deliberately long comparison title for narrow screens';
const LONG_BOARD_NAME = 'Mobile overflow board with a deliberately long name';
const LONG_DESCRIPTION =
  'A deliberately long subtitle that has to wrap cleanly instead of pushing the page wider than a small phone.';
const LONG_FRIENDS = [
  'Alexandria Montgomery-Wellington the Third',
  'Bartholomew Fitzgerald-Smythe Junior',
  'Maximilian Alexander Okafor-Chowdhury',
  'Christopher Van Der Berg',
];
const LONG_TIER_LABELS = {
  S: 'LEGENDARY - ABSOLUTELY UNTOUCHABLE',
  B: 'SOLID BUT NOT EXACTLY SPECTACULAR',
};

function tierSection(page: import('@playwright/test').Page, name: string) {
  return page.locator(`main section[aria-label^="${name} tier "]`).first();
}

function layerSection(page: import('@playwright/test').Page, name: string) {
  return page.locator(`main section[aria-label^="${name} layer "]`).first();
}

function durationToMs(value: string): number {
  const parts = value.split(',').map((part) => part.trim());
  return Math.max(
    ...parts.map((part) => {
      const numeric = Number.parseFloat(part);
      if (Number.isNaN(numeric)) return 0;
      return part.endsWith('ms') ? numeric : numeric * 1000;
    }),
  );
}

/** Device profile for the current project, minus the browser-selection hint. */
function deviceOptions(projectName: string): BrowserContextOptions {
  const device = projectName === 'mobile-webkit' ? devices['iPhone 14'] : devices['Pixel 7'];
  const { defaultBrowserType: _defaultBrowserType, ...options } = device;
  return options;
}

test.beforeEach(() => {
  test.skip(
    !isLocalMode(),
    'mobile.spec uses the local Supabase fixtures; deployed and physical-device checks stay manual.',
  );
});

test.describe('mobile touch, layout, theme, and motion', () => {
  test.describe.configure({ timeout: 90_000 });

  test('touch drag moves a card between tiers, persists, and never opens the edit dialog', async ({ page }) => {
    let board: SeededMobileBoard | null = null;
    try {
      board = await seedMobileBoard(page, {
        boardName: 'Touch drag board',
        title: 'Who survives the group chat?',
        friendNames: ['Ada', 'Grace', 'Linus'],
      });

      const notRanked = page.locator('section[aria-label="Not ranked"]');
      const dTier = tierSection(page, 'D');
      const fTier = tierSection(page, 'F');

      // Not ranked -> F tier. F and D stay visible with Not ranked on the
      // shortest configured viewport (iPhone 14 is 390x664).
      await touchDragMobile(page, friendCard(notRanked, 'Ada'), dropZone(fTier));
      await waitForSaveSettled(page);
      await expect(friendCard(fTier, 'Ada')).toBeVisible();
      await expect(notRanked.getByTitle('Ada')).toHaveCount(0);
      await expect(page.getByRole('dialog', { name: 'Edit friend' })).toHaveCount(0);

      // F tier -> D tier.
      await touchDragMobile(page, friendCard(fTier, 'Ada'), dropZone(dTier));
      await waitForSaveSettled(page);
      await expect(friendCard(dTier, 'Ada')).toBeVisible();

      // D tier -> back to Not ranked.
      await touchDragMobile(page, friendCard(dTier, 'Ada'), dropZone(notRanked));
      await waitForSaveSettled(page);
      await expect(friendCard(notRanked, 'Ada')).toBeVisible();
      await expect(page.getByRole('dialog', { name: 'Edit friend' })).toHaveCount(0);

      // A final move survives a reload.
      await touchDragMobile(page, friendCard(notRanked, 'Ada'), dropZone(fTier));
      await waitForSaveSettled(page);
      await page.reload();
      await waitForBoardReady(page, 'Who survives the group chat?');
      await expect(friendCard(tierSection(page, 'F'), 'Ada')).toBeVisible();

      // A tap still opens the editor, and the post-drag click guard has expired.
      await page.waitForTimeout(400);
      await friendCard(tierSection(page, 'F'), 'Ada').tap();
      const dialog = page.getByRole('dialog', { name: 'Edit friend' });
      await expect(dialog).toBeVisible();
      await expect(dialog.getByLabel('Name')).toHaveValue('Ada');
      await dialog.getByRole('button', { name: 'Close' }).click();
      await expect(dialog).toHaveCount(0);
    } finally {
      if (board) await cleanupBoardAndUser(board.boardId, board.userId);
    }
  });

  test('no horizontal document overflow at 320px and 390px across screens and dialogs', async ({ browser }, testInfo) => {
    // Resize before the app loads (mobile WebKit can hang on a post-load
    // setViewportSize), so each width gets its own device context.
    for (const width of [320, 390]) {
      const at = `${width}px`;
      const guest = await newGuestPage(browser, {
        contextOptions: {
          ...deviceOptions(testInfo.project.name),
          viewport: { width, height: 844 },
        },
      });
      const page = guest.page;
      let board: SeededMobileBoard | null = null;
      try {
        board = await seedMobileBoard(page, {
          boardName: LONG_BOARD_NAME,
          title: LONG_TITLE,
          description: LONG_DESCRIPTION,
          friendNames: LONG_FRIENDS,
          tierLabels: LONG_TIER_LABELS,
        });

        // Landing.
        await page.goto('/');
        await expect(page.getByRole('heading', { name: /Your friends\./ }).first()).toBeVisible();
        await expectNoHorizontalOverflow(page, `${at} landing`);

        // Boards list with the long board name and title.
        await page.goto('/boards');
        await expect(page.getByRole('heading', { name: 'Your boards' })).toBeVisible();
        await expect(page.getByText(LONG_BOARD_NAME)).toBeVisible();
        await expectNoHorizontalOverflow(page, `${at} boards list`);

        // Classic board with long friend and tier names, plus the dock.
        await page.goto(`/b/${board.boardId}`);
        await waitForBoardReady(page, LONG_TITLE);
        await expect(page.getByText(LONG_FRIENDS[0])).toBeVisible();
        await expectNoHorizontalOverflow(page, `${at} classic board with long names`);

        const dock = page.getByRole('navigation', { name: 'Board actions' });
        await expect(dock).toBeVisible();
        await expectNoHorizontalOverflow(page, `${at} mobile dock`);

        // Activity panel.
        await dock.getByRole('button', { name: 'Activity' }).click();
        const activity = page.locator('aside[aria-label="Activity"]');
        await expect(activity).toBeVisible();
        await expectNoHorizontalOverflow(page, `${at} activity panel`);
        await activity.getByRole('button', { name: 'Close activity' }).click();
        await expect(activity).toHaveCount(0);

        // Iceberg.
        await page.getByRole('tab', { name: 'Iceberg' }).click();
        await expect(page.locator('main section[aria-label*=" layer "]').first()).toBeVisible();
        await expectNoHorizontalOverflow(page, `${at} iceberg view`);

        await page.getByRole('tab', { name: 'Classic' }).click();

        // Add friends dialog.
        await dock.getByRole('button', { name: 'Add', exact: true }).click();
        let dialog = page.getByRole('dialog', { name: 'Add friends' });
        await expect(dialog).toBeVisible();
        await expectNoHorizontalOverflow(page, `${at} add friends dialog`);
        await dialog.getByRole('button', { name: 'Close' }).click();
        await expect(dialog).toHaveCount(0);

        // Share dialog.
        await page.getByRole('button', { name: 'Share', exact: true }).first().click();
        dialog = page.getByRole('dialog', { name: 'Share this board' });
        await expect(dialog).toBeVisible();
        await expectNoHorizontalOverflow(page, `${at} share dialog`);
        await dialog.getByRole('button', { name: 'Close' }).click();
        await expect(dialog).toHaveCount(0);

        // Settings dialog through the dock's More menu.
        await dock.getByRole('button', { name: 'More' }).click();
        await page.getByRole('menuitem', { name: 'Board settings' }).click();
        dialog = page.getByRole('dialog', { name: 'Board settings' });
        await expect(dialog).toBeVisible();
        await expectNoHorizontalOverflow(page, `${at} settings dialog`);
        await dialog.getByRole('button', { name: 'Close' }).click();
        await expect(dialog).toHaveCount(0);

        // Tier dialog.
        await dock.getByRole('button', { name: 'Add tier' }).click();
        dialog = page.getByRole('dialog', { name: 'Add a tier' });
        await expect(dialog).toBeVisible();
        await expectNoHorizontalOverflow(page, `${at} tier dialog`);
        await dialog.getByRole('button', { name: 'Close' }).click();
        await expect(dialog).toHaveCount(0);

        // Friend dialog.
        await friendCard(page.locator('section[aria-label="Not ranked"]'), LONG_FRIENDS[1]).tap();
        dialog = page.getByRole('dialog', { name: 'Edit friend' });
        await expect(dialog).toBeVisible();
        await expectNoHorizontalOverflow(page, `${at} friend dialog`);
        await dialog.getByRole('button', { name: 'Close' }).click();
        await expect(dialog).toHaveCount(0);
      } finally {
        await cleanupBoardAndUser(board?.boardId ?? null, board?.userId ?? guest.session.userId);
        await guest.context.close();
      }
    }
  });

  test('mobile dock exposes the actions, adds friends and tiers, switches modes, undoes, and closes activity', async ({ page }) => {
    let board: SeededMobileBoard | null = null;
    try {
      board = await seedMobileBoard(page, {
        boardName: 'Mobile dock board',
        title: 'Dock behavior',
        friendNames: ['Ada', 'Grace', 'Linus'],
      });

      const dock = page.getByRole('navigation', { name: 'Board actions' });
      const notRanked = page.locator('section[aria-label="Not ranked"]');

      await expect(dock).toBeVisible();
      await expect(dock.getByRole('button', { name: 'Add', exact: true })).toBeVisible();
      await expect(dock.getByRole('button', { name: 'Add tier' })).toBeVisible();
      await expect(dock.getByRole('tab', { name: 'Classic' })).toBeVisible();
      await expect(dock.getByRole('tab', { name: 'Iceberg' })).toBeVisible();
      await expect(dock.getByRole('button', { name: 'Undo' })).toBeVisible();
      await expect(dock.getByRole('button', { name: 'Activity' })).toBeVisible();
      await expect(dock.getByRole('button', { name: 'More' })).toBeVisible();

      // Settings and export live behind the dock's More menu.
      await dock.getByRole('button', { name: 'More' }).click();
      await expect(page.getByRole('menuitem', { name: 'Board settings' })).toBeVisible();
      await expect(page.getByRole('menuitem', { name: 'Export as PNG' })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('menuitem', { name: 'Board settings' })).toHaveCount(0);

      // Add friend through the dock.
      await dock.getByRole('button', { name: 'Add', exact: true }).click();
      let dialog = page.getByRole('dialog', { name: 'Add friends' });
      await expect(dialog).toBeVisible();
      await dialog.getByLabel('Name', { exact: true }).fill('Dock friend');
      await dialog.getByRole('button', { name: 'Add', exact: true }).click();
      await expect(page.getByText('Friend added.').first()).toBeVisible();
      await dialog.getByRole('button', { name: 'Close' }).click();
      await waitForSaveSettled(page);
      await expect(notRanked.getByTitle('Dock friend')).toBeVisible();

      // Add tier through the dock.
      await dock.getByRole('button', { name: 'Add tier' }).click();
      dialog = page.getByRole('dialog', { name: 'Add a tier' });
      await expect(dialog).toBeVisible();
      await dialog.getByLabel('Letter').fill('Z');
      await dialog.getByLabel('Label').fill('Dock tier');
      await dialog.getByRole('button', { name: 'Add tier' }).click();
      await expect(page.locator('main section[aria-label^="Z tier "]')).toBeVisible();
      await waitForSaveSettled(page);

      // Mode switch.
      await dock.getByRole('tab', { name: 'Iceberg' }).click();
      await expect(page.locator('main section[aria-label*=" layer "]').first()).toBeVisible();
      await dock.getByRole('tab', { name: 'Classic' }).click();
      await expect(page.locator('main section[aria-label*=" tier "]').first()).toBeVisible();

      // Undo the drag from Not ranked into F tier (still visible after the
      // extra tier was added above Not ranked).
      const fTier = tierSection(page, 'F');
      await touchDragMobile(page, friendCard(notRanked, 'Ada'), dropZone(fTier));
      await waitForSaveSettled(page);
      await expect(friendCard(fTier, 'Ada')).toBeVisible();
      await expect(dock.getByRole('button', { name: 'Undo' })).toBeEnabled();
      await dock.getByRole('button', { name: 'Undo' }).click();
      await waitForSaveSettled(page);
      await expect(friendCard(notRanked, 'Ada')).toBeVisible();

      // Activity opens, closes, and leaves the page interactive.
      await dock.getByRole('button', { name: 'Activity' }).click();
      const activity = page.locator('aside[aria-label="Activity"]');
      await expect(activity).toBeVisible();
      await activity.getByRole('button', { name: 'Close activity' }).click();
      await expect(activity).toHaveCount(0);

      await friendCard(notRanked, 'Ada').tap();
      dialog = page.getByRole('dialog', { name: 'Edit friend' });
      await expect(dialog).toBeVisible();
      await dialog.getByRole('button', { name: 'Close' }).click();
    } finally {
      if (board) await cleanupBoardAndUser(board.boardId, board.userId);
    }
  });

  test('dark system preference initializes dark and an explicit toggle persists across reload', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto('/');
    await expect(page.getByRole('heading', { name: /Your friends\./ }).first()).toBeVisible();

    const html = page.locator('html');
    const meta = page.locator('meta[name="theme-color"]');
    const colorScheme = () => page.evaluate(() => document.documentElement.style.colorScheme);

    await expect(html).toHaveClass(/dark/);
    await expect.poll(colorScheme).toBe('dark');
    await expect(meta).toHaveAttribute('content', '#111111');
    expect(await page.evaluate(() => localStorage.getItem('ranked.theme'))).toBeNull();

    // Explicit light wins over the dark system preference.
    await page.getByRole('button', { name: 'Switch to light theme' }).click();
    await expect(html).not.toHaveClass(/dark/);
    await expect.poll(colorScheme).toBe('light');
    await expect(meta).toHaveAttribute('content', '#F7F7F5');
    expect(await page.evaluate(() => localStorage.getItem('ranked.theme'))).toBe('light');

    await page.reload();
    await expect(page.getByRole('heading', { name: /Your friends\./ }).first()).toBeVisible();
    await expect(html).not.toHaveClass(/dark/);
    await expect.poll(colorScheme).toBe('light');
    await expect(meta).toHaveAttribute('content', '#F7F7F5');

    // Explicit dark persists too.
    await page.getByRole('button', { name: 'Switch to dark theme' }).click();
    await expect(html).toHaveClass(/dark/);
    await expect.poll(colorScheme).toBe('dark');
    await expect(meta).toHaveAttribute('content', '#111111');
    await page.reload();
    await expect(page.getByRole('heading', { name: /Your friends\./ }).first()).toBeVisible();
    await expect(html).toHaveClass(/dark/);
    await expect.poll(colorScheme).toBe('dark');
    await expect(meta).toHaveAttribute('content', '#111111');
  });

  test('reduced motion disables decorative animation, hides iceberg bubbles, and drag still works', async ({ page }) => {
    let board: SeededMobileBoard | null = null;
    try {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      board = await seedMobileBoard(page, {
        boardName: 'Reduced motion board',
        title: 'Reduced motion',
        friendNames: ['Ada', 'Grace', 'Linus'],
      });

      // Tailwind transition utility and the global reduced-motion rule.
      const classicDurations = await page.evaluate(() => {
        const container = document.querySelector('[data-container]');
        if (!container) throw new Error('No drop container found.');
        const style = getComputedStyle(container);
        return { transition: style.transitionDuration, animation: style.animationDuration };
      });
      expect(durationToMs(classicDurations.transition)).toBeLessThanOrEqual(0.01);
      expect(durationToMs(classicDurations.animation)).toBeLessThanOrEqual(0.01);

      // Decorative iceberg effects still render in the DOM but are disabled/hidden.
      await page.getByRole('tab', { name: 'Iceberg' }).click();
      await expect(page.locator('main section[aria-label*=" layer "]').first()).toBeVisible();

      const bubbles = page.locator('.bubble');
      expect(await bubbles.count()).toBeGreaterThan(0);
      await expect(bubbles.first()).toBeHidden();

      const waveDuration = await page.locator('.wave').first().evaluate((el) => getComputedStyle(el).animationDuration);
      expect(durationToMs(waveDuration)).toBeLessThanOrEqual(0.01);

      // Layout is intact.
      await expectNoHorizontalOverflow(page, 'iceberg with reduced motion');

      // Touch drag still works in the iceberg view.
      const notRanked = page.locator('section[aria-label="Not ranked"]');
      const bLayer = layerSection(page, 'B');
      await touchDragMobile(page, friendCard(notRanked, 'Ada'), dropZone(bLayer));
      await waitForSaveSettled(page);
      await expect(friendCard(bLayer, 'Ada')).toBeVisible();
    } finally {
      if (board) await cleanupBoardAndUser(board.boardId, board.userId);
    }
  });
});
