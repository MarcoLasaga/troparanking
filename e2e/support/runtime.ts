/**
 * The Node-side runtime for the E2E suite.
 *
 * Credentials arrive from `scripts/e2e-run.mjs`, which reads
 * `supabase status -o env` after starting the local stack. They are never
 * written into `src/`, never prefixed with VITE_, and never included in the
 * Vite bundle.
 */
export interface LocalRuntime {
  apiUrl: string;
  anonKey: string;
  serviceRoleKey: string;
  mailpitUrl: string;
  dbUrl: string | null;
}

export function isLocalMode(): boolean {
  return !isDeployedMode();
}

export function isDeployedMode(): boolean {
  return process.env.E2E_MODE === 'deployed' || !!process.env.E2E_BASE_URL;
}

export function baseURL(): string {
  const url = process.env.E2E_BASE_URL;
  if (url) return url.replace(/\/$/, '');
  const port = process.env.E2E_PORT || '5173';
  return `http://127.0.0.1:${port}`;
}

export function localRuntime(): LocalRuntime {
  if (isDeployedMode()) {
    throw new Error(
      'This helper needs the local Supabase stack. Local-only helpers are unavailable in deployed mode (E2E_BASE_URL is set).',
    );
  }

  const apiUrl = process.env.E2E_SUPABASE_URL;
  const anonKey = process.env.E2E_SUPABASE_ANON_KEY;
  const serviceRoleKey = process.env.E2E_SUPABASE_SERVICE_ROLE_KEY;

  if (!apiUrl || !anonKey || !serviceRoleKey) {
    throw new Error(
      'Local E2E runtime is not configured. Run the suite through "npm run test:e2e" instead of calling Playwright directly.',
    );
  }

  const host = new URL(apiUrl).hostname;
  if (!(host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.localhost'))) {
    throw new Error(
      `Refusing to use E2E_SUPABASE_URL=${apiUrl}. The local suite only talks to a local Supabase stack.`,
    );
  }

  return {
    apiUrl,
    anonKey,
    serviceRoleKey,
    mailpitUrl: (process.env.E2E_MAILPIT_URL ?? 'http://127.0.0.1:54324').replace(/\/$/, ''),
    dbUrl: process.env.E2E_DB_URL || null,
  };
}
