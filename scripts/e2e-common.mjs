/**
 * Shared, Node-only helpers for the Playwright harness.
 *
 * These scripts deliberately never read the repository-root `.env`. The local
 * suite gets its credentials from `supabase status -o env` and hands them to
 * Vite through generated environment variables.
 */

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export function isLoopbackHost(hostname) {
  return LOOPBACK_HOSTS.has(hostname) || hostname.endsWith('.localhost');
}

/** Throws unless `value` is an http(s) URL that points at the local machine. */
export function assertLocalSupabaseUrl(value, label = 'Supabase URL') {
  if (!value) throw new Error(`${label} is missing. Start the local Supabase stack first.`);
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label} is not a valid URL: ${value}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${label} must use http or https: ${value}`);
  }
  if (!isLoopbackHost(url.hostname)) {
    throw new Error(
      `${label} points at a hosted host (${url.hostname}). The local E2E suite only runs against a local Supabase stack. ` +
        'Use "npm run test:e2e:deployed" for a deployed app.',
    );
  }
  return url;
}

/**
 * Refuse to run the local suite when the shell is configured for a hosted
 * Supabase project. The suite itself does not read these variables, but a guard
 * keeps a stray `export` from making a local run feel like it touched prod.
 */
export function assertNoHostedSupabaseEnv(env = process.env) {
  const names = [
    'VITE_SUPABASE_URL',
    'SUPABASE_URL',
    'API_URL',
    'E2E_SUPABASE_URL',
    'NEXT_PUBLIC_SUPABASE_URL',
  ];
  for (const name of names) {
    const value = env[name];
    if (!value) continue;
    let host;
    try {
      host = new URL(value).hostname;
    } catch {
      continue;
    }
    if (!isLoopbackHost(host)) {
      throw new Error(
        `${name}=${value} looks like a hosted Supabase URL. The local E2E suite refuses to run against it. ` +
          'Unset it (the suite uses "supabase status -o env") or use "npm run test:e2e:deployed".',
      );
    }
  }
}

/** Parse the `KEY="value"` output of `supabase status -o env`. */
export function parseEnvOutput(output) {
  const values = {};
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    values[match[1]] = value;
  }
  return values;
}

/**
 * `supabase status` has used both MAILPIT_URL and INBUCKET_URL across CLI
 * versions. Keep the Mailpit default as a last resort.
 */
export function mailpitUrlFrom(values) {
  return values.MAILPIT_URL || values.INBUCKET_URL || 'http://127.0.0.1:54324';
}
