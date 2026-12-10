import type { Locator, Page } from '@playwright/test';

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
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  if (!box) throw new Error('Touch target is not visible or has no bounding box.');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/**
 * Drag with touch input.
 *
 * Chromium uses the DevTools protocol (`Input.dispatchTouchEvent`), which is a
 * real trusted touch gesture. WebKit has no equivalent CDP API, so it uses
 * synthetic TouchEvent dispatch; dnd-kit's touch listeners consume those the
 * same way in tests.
 */
export async function touchDrag(
  page: Page,
  source: Locator,
  target: Locator,
  options: TouchDragOptions = {},
): Promise<void> {
  const start = await centerOf(source);
  const end = await centerOf(target);
  const holdMs = options.holdMs ?? 260;
  const steps = options.steps ?? 12;
  const stepDelayMs = options.stepDelayMs ?? 20;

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

      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } finally {
      await cdp.detach().catch(() => undefined);
    }
    return;
  }

  await page.evaluate(
    async ({ start: from, end: to, holdMs: hold, steps: count, stepDelayMs: delay }) => {
      const targetElement = document.elementFromPoint(from.x, from.y);
      if (!targetElement) throw new Error('No element at the touch start point.');

      const touch = (x: number, y: number) =>
        new Touch({
          identifier: 1,
          target: targetElement,
          clientX: x,
          clientY: y,
          pageX: x + window.scrollX,
          pageY: y + window.scrollY,
          screenX: x,
          screenY: y,
          radiusX: 5,
          radiusY: 5,
          force: 1,
        });

      const fire = (type: 'touchstart' | 'touchmove' | 'touchend', touches: Touch[], changed: Touch[]) => {
        const event = new TouchEvent(type, {
          bubbles: true,
          cancelable: true,
          composed: true,
          touches,
          targetTouches: touches,
          changedTouches: changed,
        });
        const receiver = type === 'touchstart' ? targetElement : document;
        receiver.dispatchEvent(event);
      };

      const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
      fire('touchstart', [touch(from.x, from.y)], [touch(from.x, from.y)]);
      await wait(hold);

      for (let step = 1; step <= count; step += 1) {
        const progress = step / count;
        const point = touch(from.x + (to.x - from.x) * progress, from.y + (to.y - from.y) * progress);
        fire('touchmove', [point], [point]);
        await wait(delay);
      }

      fire('touchend', [], [touch(to.x, to.y)]);
    },
    { start, end, holdMs, steps, stepDelayMs },
  );
}
