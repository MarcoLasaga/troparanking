import { expect } from '@playwright/test';
import { isLocalMode } from './support/runtime';

/**
 * Fails early with an actionable message when the suite is launched without the
 * local runtime environment, or when a local run is pointed at a hosted project.
 */
export default async function globalSetup() {
  if (!isLocalMode()) {
    console.log('[e2e] deployed mode: local Supabase fixtures and webServer are skipped.');
    return;
  }

  const url = process.env.E2E_SUPABASE_URL;
  const anonKey = process.env.E2E_SUPABASE_ANON_KEY;
  const serviceRoleKey = process.env.E2E_SUPABASE_SERVICE_ROLE_KEY;

  if (!url || !anonKey || !serviceRoleKey) {
    throw new Error(
      'Local E2E environment is missing. Run "npm run test:e2e" (or another test:e2e* script) so the runner can start Supabase and pass its credentials to the tests.',
    );
  }

  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    throw new Error(`E2E_SUPABASE_URL is not a valid URL: ${url}`);
  }
  const loopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.localhost');
  expect(
    loopback,
    `Refusing to run the local E2E suite against ${host}. Only a local Supabase stack is allowed; use test:e2e:deployed for a deployed app.`,
  ).toBe(true);
}
