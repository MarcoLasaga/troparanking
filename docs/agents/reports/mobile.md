# Mobile lane report (#9)

Branch: `verify/mobile-touch`
Base: `489fcd9`
Date: 2026-12-10

## What landed

- `e2e/mobile.spec.ts` — five mobile-emulation tests covering the #9 acceptance criteria.
- `e2e/support/mobile.ts` — lane-local fixture, overflow, and touch helpers.
- `src/components/layout/SiteHeader.tsx`, `src/components/layout/Toolbar.tsx`,
  `src/pages/BoardsPage.tsx` — 320 px layout fixes (details below).

The Playwright config is untouched. The spec runs on the existing
`mobile-chromium` (Pixel 7, `hasTouch: true`) and `mobile-webkit` (iPhone 14)
projects.

## Coverage

`e2e/mobile.spec.ts`:

1. **Real touch drag + persistence.** Press-and-hold for 260 ms, then move a card
   Not ranked → F → D → Not ranked → F. Each move settles through the real
   Supabase write path, and the final tier survives a reload. A completed drag
   does not open the edit dialog; a subsequent `tap()` does, with the friend's
   name loaded.
   - Chromium uses CDP `Input.dispatchTouchEvent` (`touchStart`/`touchMove`/
     `touchEnd`), i.e. trusted touch input.
   - WebKit uses synthetic `TouchEvent`s built from `document.createTouch` /
     `document.createTouchList`, dispatched to the draggable wrapper. This is the
     only available route because WebKit has no CDP. Playwright's WebKit build
     has no usable `new Touch()` constructor (it throws `Illegal constructor`).
2. **No horizontal document overflow at 320 px and 390 px** on: landing, boards
   list, Classic board with long friend/tier/board names, Iceberg, Add friends,
   Share, Settings, Tier, Friend and Activity surfaces, and the mobile dock.
   Inner horizontal scrollers (tier rows, unranked tray) are allowed; the
   document and body must not scroll sideways.
3. **Dock behaviour.** Add friend, Add tier, Classic/Iceberg tabs, Undo,
   Activity and More (Board settings, Export as PNG) are exposed. Adding a
   friend and a tier succeeds, mode switching works, a drag can be undone, and
   the activity panel opens, closes, and leaves the page interactive.
4. **Theme.** Emulated `prefers-color-scheme: dark` initializes the dark class,
   `color-scheme: dark`, and `theme-color: #111111`. An explicit light toggle
   persists across reload (even with the dark system preference); the explicit
   dark toggle persists too, and `color-scheme` / `theme-color` follow.
5. **Reduced motion.** Emulated `reducedMotion: 'reduce'` yields ~0.001 ms
   computed transition/animation durations, hides `.bubble` elements, keeps
   layout free of horizontal overflow, and still permits a touch drag in the
   iceberg view.

Fixtures are created through the real `create_board` / `add_friends` RPCs with
the guest JWT; the service-role client is used only to set long labels and the
description before the page loads. Every fixture is deleted (board and guest
user) in `finally`.

## Defects found and fixed

- **Mobile dock overflowed below ~430 px.** The full Classic/Iceberg labels plus
  the "Add" text made the fixed dock wider than a 320 px phone. The dock now
  uses icon-only mode tabs with `sr-only` labels below `sm`, hides the "Add"
  label below 360 px, and tightens its padding/gaps. Accessible names are
  unchanged (`Add`, `Classic`, `Iceberg`, `Add tier`, `Undo`, `Activity`,
  `More`).
- **`SiteHeader` overflowed at 320 px.** "Your boards" + "Sign in" + the boards
  page's "New board" button did not fit. At `<sm` the header shows a compact
  "Boards" label and a sign-in icon, and the boards page renders "New board" as
  an icon button. Text labels and accessible names are preserved at `sm` and
  above.
- **Shared `e2e/support/touch.ts` has a WebKit bug (not edited here).** It
  dispatches `touchmove`/`touchend` on `document`, but dnd-kit's `TouchSensor`
  attaches those listeners to the element that received `touchstart`. The
  WebKit drag therefore cannot activate with that helper. `e2e/support/mobile.ts`
  keeps every synthetic event on the draggable wrapper instead. This is a
  follow-up for the shared helper.
- **Playwright WebKit has no usable `new Touch()`.** It throws
  `Illegal constructor`, so the first WebKit drag attempt (`new Touch(...)`)
  failed before dispatching. The lane helper now builds real `Touch` objects with
  `document.createTouch` and passes a `TouchList` to `new TouchEvent`, which
  WebKit accepts. A standalone WebKit probe confirmed the resulting event has
  `touches.length === 1`, correct `clientX`/`clientY`, and `instanceof
  TouchEvent === true`.
- **Post-load `page.setViewportSize` can hang on `isMobile` WebKit.** The
  overflow test now creates a fresh device context at 320 px and 390 px before
  navigation instead of resizing a loaded iPhone page. Interaction tests use the
  project's native viewport (iPhone 14 is 390×664 in Playwright, not 390×844),
  and choose the F/D tiers that stay visible at that height.

## Validation

Fast checks run in the lane worktree on 2026-12-10:

| Command | Result |
|---|---|
| `npm run typecheck` | pass |
| `npm run typecheck:e2e` | pass |
| `npm run build` | pass (2063 modules, Vite 5.4.21) |

Browser evidence collected before the repo moved to CI-only E2E:

| Run | Result |
|---|---|
| full mobile spec, both projects, before WebKit host deps | **mobile-chromium 5 passed / 0 failed**; mobile-webkit could not launch (`libicudata.so.74`) |
| focused WebKit drag, after WebKit host deps | WebKit launched; `new Touch` failed with `Illegal constructor`; plain-object `TouchEvent` reached the card but dnd-kit did not activate |
| standalone WebKit probe | `document.createTouch` + `new TouchEvent({ touches: TouchList })` works; correct client coordinates and `instanceof TouchEvent` |

The final WebKit helper (`document.createTouch`/`TouchList`, dispatch on the
draggable wrapper) and the per-width overflow contexts were written after the
Repo's `AGENTS.md` changed to **CI-only browser coverage**, so they have not been
re-run end-to-end locally. No `supabase stop` was run and no other spec was
executed.

## CI requirement (important)

`.github/workflows/e2e.yml` currently installs **Chromium only** and runs
`npm run test:e2e`, which defaults to `desktop-chromium` + `mobile-chromium`.
That means the new CI-only policy would never run `mobile-webkit`. Before this
lane can be called verified, the workflow needs either:

- `npx playwright install --with-deps chromium webkit`, plus a Playwright step
  with `--project=mobile-chromium --project=mobile-webkit e2e/mobile.spec.ts`;
  or
- a `workflow_dispatch` input / separate job that runs the same two projects.

Until that exists, WebKit coverage is implemented in the spec but not exercised
by CI.

## Follow-ups

- Add `mobile-webkit` to the E2E workflow (see above) and confirm all five tests
  there.
- Fix `e2e/support/touch.ts` so its WebKit path dispatches on the touchstart
  target and uses a real `TouchList`, then collapse the duplicated drag helper
  in `e2e/support/mobile.ts`.
- Physical-device checks remain manual (see below). Do not treat emulator
  results as hardware coverage.

## What remains a physical-device manual check

- Real finger/thumb ergonomics of the 200 ms press-and-hold, including accidental
  scroll vs. drag on iOS Safari and Android Chrome.
- Native overscroll/rubber-banding at the board edges and inside the sticky
  unranked tray.
- Safe-area insets on notched devices (the dock uses
  `env(safe-area-inset-bottom)`; only a real device reports a non-zero value).
- Browser chrome collapsing/expanding, virtual keyboard behaviour in the friend
  and tier dialogs, and share-sheet availability.
- Actual GPU/animation smoothness and battery impact of the iceberg scene.
- Address-bar/`theme-color` behaviour and system dark-mode changes while the tab
  is open.
- VoiceOver/TalkBack gestures for picking up and moving a card.

## Doc text for #16

Suggested `docs/TESTING.md` addition (adjust headings to the file's style):

> ### Mobile emulation vs. physical devices
>
> `e2e/mobile.spec.ts` runs on the `mobile-chromium` (Pixel 7) and
> `mobile-webkit` (iPhone 14) projects. Touch is not mocked with mouse events:
> Chromium uses CDP `Input.dispatchTouchEvent`, and WebKit dispatches synthetic
> `TouchEvent`s built from `document.createTouch` / `document.createTouchList`
> (Playwright's WebKit build has no usable `new Touch()` constructor). The suite
> covers press-and-hold drag between tiers, drag persistence after reload,
> tap-vs-drag, no horizontal document overflow at 320 px and 390 px, the mobile
> dock and activity panel, system dark mode plus persisted theme toggles, and
> reduced motion.
>
> Browser coverage is CI-only for agent work: do not run `test:e2e*` locally
> while another lane is working. The E2E workflow must install **both** Chromium
> and WebKit and pass `--project=mobile-chromium --project=mobile-webkit` for
> `e2e/mobile.spec.ts`; the default `npm run test:e2e` invocation does not cover
> WebKit. Do not silently skip the WebKit project when a host cannot launch it.
>
> This is emulation, not hardware coverage. Emulators do not reproduce real
> finger ergonomics, iOS/Android overscroll, notch safe areas, virtual-keyboard
> resize, browser-chrome collapse, native share sheets, screen-reader gestures,
> or GPU/battery behaviour. Before calling a release mobile-verified, run the
> five-minute journey once on a physical iPhone (Safari) and Android phone
> (Chrome), including a press-and-hold drag, the activity panel, a theme toggle,
> and reduced motion. Record the device, OS version, browser version, and result
> in the release notes. Do not claim physical-device coverage from this spec.
