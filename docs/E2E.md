# End-to-end tests (Playwright + local Supabase)

The committed E2E suite proves the browser app works against the **real local
Supabase stack** — Postgres, RLS, Auth, Storage, Realtime and Mailpit — instead
of the old mocked HTTP API. Each test gets its own guest user and its own board,
and fixtures are cleaned up through the service-role client in Node.

## Prerequisites

- Node.js 22+ (CI uses Node 22). The Node-side Realtime helpers need a native
  `WebSocket`; Node 20 does not provide one.
- Docker running locally. The Supabase CLI starts Postgres, Auth, Storage,
  Realtime, Studio, Mailpit and the API inside Docker.
- The Supabase CLI is already a dev dependency (`supabase`), installed by
  `npm ci`.
- Playwright browsers:

```bash
npm ci
npx playwright install --with-deps chromium
```

Install WebKit as well when you run the mobile-WebKit project or UI mode:

```bash
npx playwright install --with-deps chromium webkit
```

## CI first

Agent work defers the browser suite to the GitHub Actions `E2E` workflow
(`.github/workflows/e2e.yml`), which runs Playwright against its own local Supabase on
the runner. Do not start the local stack on a development machine just to validate a
task. Push the branch and either open a draft PR or dispatch the workflow:

```bash
gh workflow run e2e.yml --ref <branch>
gh run list --workflow e2e.yml --branch <branch> --limit 1
gh run watch <run-id>
```

The workflow runs a fast `verify` job (secrets check, app build, app and e2e
typecheck) and then a two-shard `playwright` matrix. Each shard boots its own
local Supabase and runs half of the tests; add entries to the `shard` matrix in
`.github/workflows/e2e.yml` to split further. Failure artifacts are uploaded per
shard as `playwright-report-<n>`.

The commands below are for manual human debugging and for reproducing a CI failure when
that is genuinely needed.

## Quick start

```bash
npm run test:e2e
```

That command:

1. Refuses to run if the shell points at a hosted Supabase URL.
2. Runs `supabase start`.
3. Runs `supabase db reset`, applying `supabase/migrations/*` and then
   `supabase/seed.sql`.
4. Reads `API_URL`, `ANON_KEY`, `SERVICE_ROLE_KEY` and `MAILPIT_URL` from
   `supabase status -o env`.
5. Starts Playwright. Playwright starts `scripts/e2e-server.mjs`, which builds
   the app once into `.e2e/dist` and serves that build through Vite's preview
   server with a generated env directory, then runs the suite on
   `desktop-chromium` and `mobile-chromium`. Desktop specs run only on the
   desktop project; `mobile.spec.ts` runs on the mobile projects. The CI
   workflow runs all three projects, including `mobile-webkit`.

The preview server is deliberate: serving a production build avoids the dev
server's on-demand module transform on every page load, which dominates a suite
that opens a fresh browser context per test. The build adds a few seconds per
run; set `E2E_SKIP_BUILD=1` to reuse the existing `.e2e/dist` while iterating
(the suite may then be stale relative to `src/`).

The local stack is left running between runs for speed. Stop it with:

```bash
npx supabase stop
```

If the repo has been linked to a hosted project, `supabase/.temp/*-version` may
pin local service images that do not exist in the local registry. The runner
temporarily hides those overrides for the test run (so `supabase start` uses the
CLI's bundled images) and restores them afterwards.

## Commands

| Command | What it does |
| --- | --- |
| `npm run test:e2e` | Full local stack + desktop Chromium and mobile Chromium (Pixel 7). |
| `npm run test:e2e:ui` | Local stack + Playwright UI mode (Chromium projects by default). Install WebKit and pass `--project=mobile-webkit` to use that project. |
| `npm run test:e2e:mobile` | Local stack + `mobile-chromium` and `mobile-webkit` projects. |
| `npm run test:e2e:deployed` | Runs against `E2E_BASE_URL`; no local Supabase, no Vite webServer. |
| `npm run typecheck:e2e` | Typechecks `e2e/` and `playwright.config.ts`. |
| `npm run typecheck` / `npm run build` | Unchanged app checks; `e2e/` is excluded from the app build. |

Pass normal Playwright flags after the script, for example:

```bash
npm run test:e2e -- --grep "smoke" --headed
npm run test:e2e -- --debug
npm run test:e2e -- --project=desktop-chromium
```

Tracing and video are recorded on first retry only (CI retries twice), so a
passing suite pays no recording cost. Use `E2E_TRACE=1 npm run test:e2e -- ...`
when you want a trace for a local run that is not retried.

### Deployed mode

```bash
E2E_BASE_URL=https://ranked.example npm run test:e2e:deployed
```

Deployed mode uses the supplied URL for `baseURL`, skips `webServer`, and does
not start Supabase. It exposes two projects:
`deployed-desktop-chromium` and `deployed-mobile-chromium`.

Local-only helpers (`localRuntime()`, `admin()`, `selectRows()`, `countRows()`,
`cleanupBoardAndUser()`, Mailpit access and RPC fixture helpers) throw in
deployed mode. Specs that need those helpers should either skip themselves with
`test.skip(isDeployedMode(), 'needs local Supabase fixtures')` or use the UI
helpers instead.

## Environment isolation and security

The suite deliberately does **not** read the repository-root `.env`.

- `scripts/e2e-run.mjs` gets credentials only from `supabase status -o env`
  after starting the local stack.
- `scripts/e2e-server.mjs` writes only `VITE_SUPABASE_URL` and
  `VITE_SUPABASE_ANON_KEY` into `.e2e/vite-env/.env`, passes that directory to
  the build as `envDir`, and serves the resulting `.e2e/dist` build. A
  developer's `.env`, `.env.local` or `.env.e2e` is not loaded.
- The service-role key lives only in the Node test process
  (`E2E_SUPABASE_SERVICE_ROLE_KEY`). It is imported by `e2e/support/admin.ts`,
  never by `src/`, is not `VITE_`-prefixed, and is not bundled.
- `scripts/e2e-run.mjs` and `e2e/global-setup.ts` refuse to run the local suite
  when a Supabase URL points at a non-loopback host. Use
  `test:e2e:deployed` for a deployed app.
- `supabase db reset` means tests never depend on ambient seed state. The
  existing `supabase/seed.sql` only inserts a board when an auth user already
  exists, so tests create their own users and boards.

The generated `.e2e/`, `playwright-report/` and `test-results/` directories are
gitignored.

## Projects

| Project | Device | Touch | Used by |
| --- | --- | --- | --- |
| `desktop-chromium` | Desktop Chrome | no | `test:e2e` |
| `mobile-chromium` | Pixel 7 | yes | `test:e2e`, `test:e2e:mobile` |
| `mobile-webkit` | iPhone 14 (WebKit) | yes | `test:e2e:mobile` |
| `deployed-desktop-chromium` | Desktop Chrome | no | `test:e2e:deployed` |
| `deployed-mobile-chromium` | Pixel 7 | yes | `test:e2e:deployed` |

Add new specs under `e2e/`; they run on every selected project automatically.
Do not edit `playwright.config.ts` just to add a spec.

## Writing a test

Every test should create its own guest and clean up any data it creates.

```ts
import { expect, test } from '@playwright/test';
import {
  cleanupBoardAndUser,
  countRows,
  createBoardViaUi,
  isLocalMode,
  newGuestPage,
  waitForBoardReady,
} from './support';

test('a friend survives reload', async ({ browser }) => {
  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const guest = await newGuestPage(browser, { displayName: `Owner ${suffix}` });
  const { page } = guest;
  let boardId: string | null = null;

  try {
    boardId = await createBoardViaUi(page, {
      name: `Board ${suffix}`,
      title: `Question ${suffix}`,
      displayName: `Owner ${suffix}`,
    });

    // ... exercise the UI ...

    if (isLocalMode()) {
      expect(await countRows('tiers', { board_id: boardId })).toBe(6);
    }

    await page.reload();
    await waitForBoardReady(page, `Question ${suffix}`);
  } finally {
    if (isLocalMode()) await cleanupBoardAndUser(boardId, guest.session.userId);
    await guest.context.close();
  }
});
```

Guidelines:

- Use a unique suffix in every board/friend/account name. Tests run in parallel
  and in random order.
- Create data through the UI when the UI is under test; use `createBoardViaRpc`
  and `addFriendViaRpc` when you only need a fixture quickly.
- Call `waitForSaveSettled(page)` before reloading or asserting in SQL.
- Clean up with `cleanupBoardAndUser` in local mode. In deployed mode, use
  `deleteBoardViaUi` or make the spec read-only.
- Do not add `SERVICE_ROLE` anywhere in `src/`; CI fails if you do.

## Helpers (`e2e/support/`)

### Guests and sessions

```ts
const guest = await newGuestPage(browser, { displayName: 'Maya' });
guest.page;                 // Page
guest.context;              // isolated BrowserContext
guest.session.userId;       // auth user id for SQL assertions / cleanup
await getSession(page);     // read the stored Supabase session
```

Each context has its own localStorage, so each `newGuestPage` is an isolated
anonymous user. In local mode the anonymous user and its session are created
through the Auth API in Node and seeded into localStorage, which avoids a
sign-in round trip per test. The helper still asserts that the app read the
seeded session, so a supabase-js storage-key change fails loudly instead of
silently creating a second guest. Deployed mode uses the app's own sign-in flow.

### Boards

```ts
createBoardViaUi(page, { name, title, displayName });
createBoardViaRpc(page, { name, title, displayName });
addFriendWithoutPhotoViaUi(page, 'Alex');
addFriendViaRpc(page, boardId, 'Alex');
waitForBoardReady(page, title);
boardIdFromUrl(page);
rpc(page, 'create_invitation', { p_board: boardId, p_role: 'editor', p_expires_hours: 24, p_label: 'e2e' });
```

`rpc` uses the page's own guest JWT against PostgREST, so database permissions
and RLS are still exercised.

### Two browser contexts

```ts
const collab = await openCollaborationBoard(browser, {
  name: 'Team board',
  title: 'Who is S tier?',
  ownerName: 'Owner',
  editorName: 'Editor',
});

collab.boardId;
collab.ownerPage;
collab.editorPage;
await collab.close();
```

The owner creates the board through RPC, the editor redeems an invitation
through RPC, and both open the board.

### Save indicator

```ts
await waitForSaveSettled(page);
```

Waits for `data-testid="save-state"` to report `data-state="saved"`, and fails
if the board reports `error`. This is the stable signal for “the optimistic UI
has been confirmed by Supabase”.

### SQL assertions and cleanup

`e2e/support/admin.ts` uses the service-role client from Node:

```ts
const rows = await selectRows<{ name: string }>('tiers', { board_id: boardId });
const friendCount = await countRows('friends', { board_id: boardId, name: 'Alex' });
await cleanupBoardAndUser(boardId, userId);
```

The client talks to the same Postgres instance as the browser, but bypasses RLS
so tests can assert persisted state. It is Node-only.

### Mailpit

```ts
import { clearMailpit, mailpitMessages, waitForMailpitMessage } from './support';

await clearMailpit();
// trigger an auth action that sends mail in the UI...
const message = await waitForMailpitMessage((m) =>
  m.To.some((to) => to.Address === 'person@example.com'),
);
```

`MAILPIT_URL` comes from `supabase status`. Mailpit's HTTP API is used directly;
no extra client is needed.

### Touch input

```ts
import { touchDrag } from './support';

await touchDrag(page, friendCard, targetTierDropZone);
```

Chromium uses the DevTools protocol for a trusted touch gesture (including the
200 ms press-and-hold that dnd-kit's TouchSensor requires). WebKit falls back to
synthetic `TouchEvent` dispatch because it has no CDP equivalent.

## Debugging

- `npm run test:e2e:ui` opens Playwright UI mode. The first run may take a while
  because it starts Supabase and resets the database.
- Failed tests retain traces, screenshots and video under `test-results/`.
  Open the HTML report with:

  ```bash
  npx playwright show-report
  ```

- Run a single spec or test:

  ```bash
  npm run test:e2e -- e2e/smoke.spec.ts
  npm run test:e2e -- --grep "reload persists"
  ```

- Inspect the local stack:

  ```bash
  npx supabase status
  psql "$(npx supabase status -o env | grep '^DB_URL=' | cut -d= -f2- | tr -d '\"')"
  ```

## CI

`.github/workflows/e2e.yml` runs on pull requests (and `main` pushes). It uses a
clean Ubuntu runner with Docker, installs Chromium, runs the app build and
typecheck, then runs `npm run test:e2e`. On failure it uploads
`playwright-report/` and `test-results/` (traces, screenshots, video). It uses
no hosted Supabase secrets.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `Cannot connect to the Docker daemon` | Start Docker Desktop / the Docker daemon. |
| Port `54321`, `54322` or `5173` already in use | Stop the other Supabase stack or dev server. The E2E Vite server uses `strictPort` and will not reuse a developer server. To use another Vite port, run `E2E_PORT=5180 npm run test:e2e`. |
| `Local E2E environment is missing` | Run through `npm run test:e2e`, not `npx playwright test` directly. |
| `E2E_BASE_URL is set` | Unset it for local runs, or use `npm run test:e2e:deployed`. |
| Hosted Supabase URL error | The local suite refuses non-loopback Supabase URLs. Use deployed mode or unset the variable. |
| Browser executable missing | `npx playwright install --with-deps chromium` (and `webkit` for the WebKit project). |
| Stale data after schema changes | `npm run test:e2e` always runs `supabase db reset`; you can also run it manually. |
