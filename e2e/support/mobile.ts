import { expect, type Locator, type Page } from '@playwright/test';
import { admin, selectRows } from './admin';
import { rpc, waitForBoardReady } from './boards';
import { waitForGuestSession } from './session';

/**
 * Mobile-lane helpers.
 *
 * The shared `touchDrag` helper in `./touch` dispatches the WebKit moves on
 * `document`, but dnd-kit's TouchSensor attaches its `touchmove` listener to the
 * element that received `touchstart`. This lane-local helper keeps every
 * synthetic touch on the original target so the WebKit project exercises a real
 * dnd-kit touch activation instead of silently doing nothing.
 */

export interface TouchDragOptions {
  /** dnd-kit's TouchSensor activates after a 200ms press-and-hold. */
  holdMs?: number;
  steps?: number;
  stepDelayMs?: number;
}

interface Point {
  x: number;
  y: number;
}

async function centerOf(locator: Locator): Promise<Point> {
  const box = await locator.boundingBox();
  if (!box) throw new Error('Touch target is not visible or has no bounding box.');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/**
 * Drag with a real touch gesture.
 *
 * Chromium uses CDP `Input.dispatchTouchEvent` (trusted input). WebKit has no
 * CDP equivalent, so it dispatches a synthetic `TouchEvent` sequence to the
 * element under the finger, which is where dnd-kit listens.
 *
 * Both source and target must be visible at the same time; the helper scrolls
 * the target into view first and then the source, and fails loudly if a long
 * board makes the pair impossible to fit. Tests choose tier pairs that fit.
 */
export async function touchDragMobile(
  page: Page,
  source: Locator,
  target: Locator,
  options: TouchDragOptions = {},
): Promise<void> {
  const holdMs = options.holdMs ?? 260;
  const steps = options.steps ?? 12;
  const stepDelayMs = options.stepDelayMs ?? 20;

  await target.scrollIntoViewIfNeeded();
  await source.scrollIntoViewIfNeeded();

  const start = await centerOf(source);
  const end = await centerOf(target);
  const viewport = page.viewportSize();
  if (viewport) {
    const inView = (p: Point, height: number) => p.y >= 0 && p.y <= height;
    if (!inView(start, viewport.height) || !inView(end, viewport.height)) {
      throw new Error(
        `Touch drag endpoints are not both visible (start y=${Math.round(start.y)}, end y=${Math.round(end.y)}, viewport=${viewport.height}). Pick a shorter board or closer tiers.`,
      );
    }
  }

  const browserName = page.context().browser()?.browserType().name();
  if (browserName === 'chromium') {
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ ...start, id: 1, radiusX: 5, radiusY: 5, force: 1 }],
      });
      await page.waitForTimeout(holdMs);

      for (let step = 1; step <= steps; step += 1) {
        const progress = step / steps;
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [
            {
              x: start.x + (end.x - start.x) * progress,
              y: start.y + (end.y - start.y) * progress,
              id: 1,
              radiusX: 5,
              radiusY: 5,
              force: 1,
            },
          ],
        });
        await page.waitForTimeout(stepDelayMs);
      }

      // Land exactly on the target after any incidental layout movement.
      const final = await centerOf(target);
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ ...final, id: 1, radiusX: 5, radiusY: 5, force: 1 }],
      });
      await page.waitForTimeout(30);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } finally {
      await cdp.detach().catch(() => undefined);
    }
    return;
  }

  const targetHandle = await target.elementHandle();
  if (!targetHandle) throw new Error('Touch drop target has no element handle.');
  try {
    await targetHandle.evaluate(
      async (targetEl, { start: from, end: to, holdMs: hold, steps: count, stepDelayMs: delay }) => {
        const hit = document.elementFromPoint(from.x, from.y);
        if (!hit) throw new Error('No element at the touch start point.');
        // Prefer the draggable wrapper over the portrait SVG inside it: it is
        // where React and dnd-kit attach the touch listeners.
        const targetElement = (hit.closest('[aria-label*="Press E to edit"]') as HTMLElement | null) ?? hit;

        // WebKit's `new Touch()` is unavailable in Playwright's build
        // (Illegal constructor), but `document.createTouch` still returns real
        // Touch objects, and `new TouchEvent` accepts a TouchList of them.
        const legacy = document as unknown as {
          createTouch: (
            view: Window,
            target: EventTarget,
            identifier: number,
            pageX: number,
            pageY: number,
            screenX: number,
            screenY: number,
          ) => Touch;
          createTouchList: (...touches: Touch[]) => TouchList;
        };
        const touchFor = (x: number, y: number) =>
          legacy.createTouch(
            window,
            targetElement,
            1,
            x + window.scrollX,
            y + window.scrollY,
            x,
            y,
          );
        const listOf = (touches: Touch[]) => legacy.createTouchList(...touches);

        const makeEvent = (type: string, touches: TouchList, changed: TouchList) => {
          try {
            return new TouchEvent(type, {
              bubbles: true,
              cancelable: true,
              composed: true,
              touches: touches as unknown as Touch[],
              targetTouches: touches as unknown as Touch[],
              changedTouches: changed as unknown as Touch[],
            });
          } catch {
            const event = new Event(type, { bubbles: true, cancelable: true, composed: true });
            Object.setPrototypeOf(event, TouchEvent.prototype);
            Object.defineProperties(event, {
              touches: { value: touches },
              targetTouches: { value: touches },
              changedTouches: { value: changed },
            });
            return event;
          }
        };

        // Dispatch every event on the original target: dnd-kit's TouchSensor
        // attaches its move/end listeners there, not on `document`.
        const fire = (type: 'touchstart' | 'touchmove' | 'touchend', touches: TouchList, changed: TouchList) => {
          const event = makeEvent(type, touches, changed) as TouchEvent;
          targetElement.dispatchEvent(event);
          return event;
        };

        const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
        const startPoint = touchFor(from.x, from.y);
        fire('touchstart', listOf([startPoint]), listOf([startPoint]));
        await wait(hold);

        for (let step = 1; step <= count; step += 1) {
          const progress = step / count;
          const point = touchFor(
            from.x + (to.x - from.x) * progress,
            from.y + (to.y - from.y) * progress,
          );
          fire('touchmove', listOf([point]), listOf([point]));
          await wait(delay);
        }

        const rect = targetEl.getBoundingClientRect();
        const final = touchFor(rect.left + rect.width / 2, rect.top + rect.height / 2);
        fire('touchmove', listOf([final]), listOf([final]));
        await wait(30);
        fire('touchend', legacy.createTouchList(), listOf([final]));
      },
      { start, end, holdMs, steps, stepDelayMs },
    );
  } finally {
    await targetHandle.dispose().catch(() => undefined);
  }
}

/** The draggable card for a friend, scoped to one tier/container section. */
export function friendCard(section: Locator, name: string): Locator {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return section.getByLabel(new RegExp(`^${escaped}\\.`)).first();
}

/** The droppable area inside a tier/Not-ranked section. */
export function dropZone(section: Locator): Locator {
  return section.locator('[data-container]').first();
}

export interface SeedMobileBoardOptions {
  boardName: string;
  title: string;
  description?: string;
  friendNames: string[];
  /** Tier name (`S`, `A`, ...) to a replacement 40-char-or-less label. */
  tierLabels?: Record<string, string>;
}

export interface SeededMobileBoard {
  boardId: string;
  userId: string;
  friendNames: string[];
}

/**
 * Create a guest-owned board with deterministic data through the real RPCs
 * (and service-role updates for long labels/descriptions that have no RPC).
 * The page is left on the board, ready for a mobile interaction.
 */
export async function seedMobileBoard(
  page: Page,
  options: SeedMobileBoardOptions,
): Promise<SeededMobileBoard> {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: /Your friends\./ }).first()).toBeVisible();
  const session = await waitForGuestSession(page);

  const boardId = await rpc<string>(page, 'create_board', {
    p_name: options.boardName,
    p_title: options.title,
    p_display_name: 'Mobile E2E owner',
  });

  if (options.tierLabels && Object.keys(options.tierLabels).length) {
    const tiers = await selectRows<{ id: string; name: string }>('tiers', { board_id: boardId });
    for (const [name, label] of Object.entries(options.tierLabels)) {
      const tier = tiers.find((candidate) => candidate.name === name);
      if (!tier) throw new Error(`No ${name} tier was created for the mobile fixture.`);
      const { error } = await admin().from('tiers').update({ label }).eq('id', tier.id);
      if (error) throw new Error(`Could not set the ${name} tier label: ${error.message}`);
    }
  }

  if (options.description) {
    const { error } = await admin().from('boards').update({ description: options.description }).eq('id', boardId);
    if (error) throw new Error(`Could not set the mobile board description: ${error.message}`);
  }

  if (options.friendNames.length) {
    await rpc(page, 'add_friends', {
      p_board: boardId,
      p_items: options.friendNames.map((name, index) => ({
        name,
        image_path: null,
        position: index + 1,
      })),
    });
  }

  await page.goto(`/b/${boardId}`);
  await waitForBoardReady(page, options.title);
  return { boardId, userId: session.userId, friendNames: options.friendNames };
}

/**
 * Assert the document itself does not scroll horizontally. Inner horizontal
 * scrollers (tier rows, the unranked tray) are expected and allowed.
 */
export async function expectNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts?.ready;
  });
  await page.waitForTimeout(50);

  const metrics = await page.evaluate(() => {
    const doc = document.documentElement;
    const limit = doc.clientWidth;
    const offenders = Array.from(document.querySelectorAll<HTMLElement>('body *'))
      .flatMap((el) => {
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return [];
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return [];
        if (rect.right <= limit + 1 && rect.left >= -1) return [];
        const className = typeof el.className === 'string' ? el.className.slice(0, 80) : '';
        return [{
          tag: el.tagName.toLowerCase(),
          className,
          left: Math.round(rect.left),
          right: Math.round(rect.right),
        }];
      })
      .slice(0, 8);
    return {
      clientWidth: limit,
      documentScrollWidth: doc.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      offenders,
    };
  });

  const detail = metrics.offenders.length
    ? ` Offscreen elements: ${JSON.stringify(metrics.offenders)}`
    : '';
  expect(
    metrics.documentScrollWidth,
    `${label}: the document scrolls horizontally (${metrics.documentScrollWidth}px > ${metrics.clientWidth}px).${detail}`,
  ).toBeLessThanOrEqual(metrics.clientWidth + 1);
  expect(
    metrics.bodyScrollWidth,
    `${label}: the body scrolls horizontally (${metrics.bodyScrollWidth}px > ${metrics.clientWidth}px).${detail}`,
  ).toBeLessThanOrEqual(metrics.clientWidth + 1);
}
