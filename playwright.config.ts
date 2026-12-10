import { defineConfig, devices, type Project } from '@playwright/test';

/**
 * Two modes:
 *
 * - local (default): `scripts/e2e-run.mjs` boots and resets local Supabase,
 *   then Playwright starts Vite through `scripts/e2e-server.mjs`.
 * - deployed: set `E2E_BASE_URL` (the `test:e2e:deployed` script does this) and
 *   Playwright skips the local web server and points at that URL.
 *
 * Add new specs under `e2e/`; they automatically run on every configured
 * project. Do not duplicate browser/project setup here when adding a spec.
 */
const localPort = Number(process.env.E2E_PORT || 5173);
const localBaseURL = `http://127.0.0.1:${localPort}`;
const deployedBaseURL = process.env.E2E_BASE_URL;
const isDeployed = process.env.E2E_MODE === 'deployed' || !!deployedBaseURL;

if (isDeployed && !deployedBaseURL) {
  throw new Error('E2E_MODE=deployed requires E2E_BASE_URL.');
}

// Desktop specs assume a desktop-width board and mouse drags; the mobile spec
// exercises touch, small-screen layout, theme and reduced motion. Keeping the
// two sets on their own projects avoids running every desktop scenario at
// 390 px and makes the mobile projects cheap.
const localProjects: Project[] = [
  {
    name: 'desktop-chromium',
    testIgnore: /mobile\.spec\.ts/,
    use: { ...devices['Desktop Chrome'], baseURL: localBaseURL },
  },
  {
    name: 'mobile-chromium',
    testMatch: /mobile\.spec\.ts/,
    use: { ...devices['Pixel 7'], hasTouch: true, baseURL: localBaseURL },
  },
  {
    name: 'mobile-webkit',
    testMatch: /mobile\.spec\.ts/,
    use: { ...devices['iPhone 14'], hasTouch: true, baseURL: localBaseURL },
  },
];

// The Vite server only needs the URL and anon key. Keep the service-role key in
// the Playwright test process, not in the dev-server process.
const webServerEnv: Record<string, string> = { E2E_MODE: 'local' };
for (const [key, value] of Object.entries(process.env)) {
  if (
    value === undefined ||
    key === 'E2E_SUPABASE_SERVICE_ROLE_KEY' ||
    key === 'VITE_SUPABASE_URL' ||
    key === 'VITE_SUPABASE_ANON_KEY'
  ) {
    continue;
  }
  webServerEnv[key] = value;
}

const deployedProjects: Project[] = [
  {
    name: 'deployed-desktop-chromium',
    testIgnore: /mobile\.spec\.ts/,
    use: { ...devices['Desktop Chrome'], baseURL: deployedBaseURL },
  },
  {
    name: 'deployed-mobile-chromium',
    testMatch: /mobile\.spec\.ts/,
    use: { ...devices['Pixel 7'], hasTouch: true, baseURL: deployedBaseURL },
  },
];

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 2 : undefined,
  timeout: 45_000,
  expect: { timeout: 10_000 },
  outputDir: 'test-results',
  reporter: [
    [process.env.CI ? 'line' : 'list'],
    ['html', { outputFolder: 'playwright-report', open: 'never' }],
  ],
  globalSetup: './e2e/global-setup.ts',
  use: {
    baseURL: isDeployed ? deployedBaseURL : localBaseURL,
    // Tracing and video are the two biggest fixed costs in a suite that runs
    // one browser context per test. Record them only for retries, where CI
    // (`retries: 2`) still captures a full trace/video of the failing attempt.
    // Set E2E_TRACE=1 for a local `retain-on-failure` run when debugging.
    trace: process.env.E2E_TRACE === '1' ? 'retain-on-failure' : 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'on-first-retry',
  },
  projects: isDeployed ? deployedProjects : localProjects,
  webServer: isDeployed
    ? undefined
    : {
        command: 'node scripts/e2e-server.mjs',
        url: localBaseURL,
        reuseExistingServer: false,
        timeout: 180_000,
        stdout: 'pipe',
        stderr: 'pipe',
        env: webServerEnv,
      },
});
