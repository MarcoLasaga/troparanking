import { expect, type Page } from '@playwright/test';
import { waitForBoardReady } from './boards';

/**
 * Collaboration helpers for the two-context Realtime spec.
 *
 * The suite runs at desktop width but with a tall viewport so every tier row is
 * on screen at once. That keeps mouse drags deterministic: both the source card
 * and the destination drop zone have stable coordinates without scrolling
 * mid-gesture.
 */
export const COLLAB_VIEWPORT = { width: 1200, height: 1400 };

export interface PageDiagnostics {
  pageErrors: string[];
  consoleErrors: string[];
}

/**
 * Collect uncaught page errors and console errors for a page.
 *
 * Network failures from `context.setOffline(true)` are expected to surface as
 * console errors; callers that simulate an outage should only assert on
 * `pageErrors` (uncaught exceptions).
 */
export function trackPageDiagnostics(page: Page): PageDiagnostics {
  const diagnostics: PageDiagnostics = { pageErrors: [], consoleErrors: [] };
  page.on('pageerror', (error) => diagnostics.pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') diagnostics.consoleErrors.push(message.text());
  });
  return diagnostics;
}

function tierSection(page: Page, tier: string | null) {
  return tier === null
    ? page.locator('section[aria-label="Not ranked"]').first()
    : page.locator(`section[aria-label^="${tier} tier "]`).first();
}

/** The visible title element inside a friend card, scoped to one tier row. */
export function cardInTier(page: Page, friendName: string, tier: string | null) {
  return tierSection(page, tier).getByTitle(friendName, { exact: true });
}

/**
 * Assert a card is inside a tier (or Unranked when tier is null).
 *
 * The default timeout is deliberately the two-second Realtime acceptance
 * target. Polling the DOM count avoids Playwright's actionability waits, so a
 * missing card does not silently spend longer than the budget.
 */
export async function expectCardInTier(
  page: Page,
  friendName: string,
  tier: string | null,
  timeout = 2_000,
): Promise<void> {
  await expect
    .poll(async () => cardInTier(page, friendName, tier).count(), {
      message: `waiting for "${friendName}" in ${tier === null ? 'Unranked' : `${tier} tier`}`,
      timeout,
      intervals: [50, 100, 200, 500],
    })
    .toBe(1);
}

/**
 * Drag a card to a tier's drop zone with the mouse (dnd-kit MouseSensor).
 * The destination point is on the right side of the row, so an empty row uses
 * the container target and a populated row appends after the last card.
 */
export async function dragCardToTier(
  page: Page,
  friendName: string,
  tier: string | null,
): Promise<void> {
  const card = page.locator(`[aria-label^="${friendName}. Press E to edit"]`).first();
  const drop = tierSection(page, tier).locator('[data-container]').first();
  await expect(card).toBeVisible();
  await expect(drop).toBeVisible();

  const source = await card.boundingBox();
  const target = await drop.boundingBox();
  if (!source || !target) {
    throw new Error(`Cannot drag "${friendName}" to ${tier ?? 'Unranked'}: element has no bounding box.`);
  }

  const startX = source.x + source.width / 2;
  const startY = source.y + source.height / 2;
  const endX = target.x + Math.max(24, target.width * 0.75);
  const endY = target.y + target.height / 2;

  await page.mouse.move(startX, startY);
  await page.mouse.down();
  // dnd-kit's MouseSensor activates after 6 px of movement.
  await page.mouse.move(startX + 10, startY + 2, { steps: 2 });
  await page.waitForTimeout(60);
  await page.mouse.move(endX, endY, { steps: 12 });
  await page.waitForTimeout(80);
  await page.mouse.up();
}

/** Presence renders an exact `N people viewing` accessible label. */
export async function expectPresence(page: Page, count: number, timeout = 15_000): Promise<void> {
  const label = `${count} ${count === 1 ? 'person' : 'people'} viewing`;
  await expect(page.locator(`[aria-label="${label}"]`).first()).toBeVisible({ timeout });
}

/**
 * Record every `data-state` transition of the visible save indicator.
 *
 * A MutationObserver is needed because "Saving" can be too brief to observe
 * with a poll. Install it before the mutation; the first entry is the state at
 * installation time.
 */
export async function startSaveStateLog(page: Page): Promise<void> {
  await page.evaluate(() => {
    const indicators = Array.from(
      document.querySelectorAll<HTMLElement>('[data-testid="save-state"]'),
    );
    const indicator = indicators.find((el) => el.getBoundingClientRect().width > 0);
    if (!indicator) throw new Error('The visible save indicator was not found.');

    const log: string[] = [indicator.dataset.state ?? ''];
    const store = window as unknown as {
      __rankedSaveLog?: string[];
      __rankedSaveObserver?: MutationObserver;
    };
    store.__rankedSaveObserver?.disconnect();
    store.__rankedSaveLog = log;
    const observer = new MutationObserver(() => {
      const state = indicator.dataset.state ?? '';
      if (state && log[log.length - 1] !== state) log.push(state);
    });
    observer.observe(indicator, { attributes: true, attributeFilter: ['data-state'] });
    store.__rankedSaveObserver = observer;
  });
}

export async function readSaveStateLog(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const store = window as unknown as { __rankedSaveLog?: string[] };
    return store.__rankedSaveLog ? [...store.__rankedSaveLog] : [];
  });
}

/** Wait until the visible indicator reports a specific state (e.g. error). */
export async function waitForSaveState(
  page: Page,
  state: 'saved' | 'saving' | 'error',
  timeout = 20_000,
): Promise<void> {
  await expect(
    page.locator('[data-testid="save-state"]:visible').first(),
  ).toHaveAttribute('data-state', state, { timeout });
}

/** Create the default (editor) invitation through the Share dialog and read the link. */
export async function createEditorInviteLink(page: Page): Promise<string> {
  await page.locator('header').getByRole('button', { name: 'Share', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Share this board' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Create invitation link' }).click();
  const link = dialog.getByLabel('Invitation link');
  await expect(link).toBeVisible();
  const value = await link.inputValue();
  await dialog.getByRole('button', { name: 'Close' }).click();
  if (!value) throw new Error('The Share dialog did not produce an invitation link.');
  return value;
}

/** Join through the real `/join/:token` page in a fresh guest context. */
export async function joinBoardWithInvite(
  page: Page,
  inviteLink: string,
  displayName: string,
  boardTitle?: string,
): Promise<void> {
  const token = inviteLink.split('/join/')[1];
  if (!token) throw new Error(`Not an invitation link: ${inviteLink}`);
  await page.goto(`/join/${token}`);
  await expect(
    page.getByRole('heading', { name: 'You have been invited to a board' }),
  ).toBeVisible();
  await page.getByLabel('Your name').fill(displayName);
  await page.getByRole('button', { name: 'Join board' }).click();
  await page.waitForURL(/\/b\/[0-9a-f-]{36}(?:\/)?$/i);
  await waitForBoardReady(page, boardTitle);
}
