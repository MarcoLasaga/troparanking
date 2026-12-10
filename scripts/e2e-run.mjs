#!/usr/bin/env node
/**
 * Runner used by the `test:e2e*` package scripts.
 *
 * Local mode:
 *   1. Refuses a shell configured with a hosted Supabase URL.
 *   2. Starts the local Supabase stack.
 *   3. Resets the database (migrations + seed).
 *   4. Reads API_URL / ANON_KEY / SERVICE_ROLE_KEY / MAILPIT_URL from
 *      `supabase status -o env`.
 *   5. Starts Playwright, which builds the app once and serves it through
 *      Vite's preview server (`scripts/e2e-server.mjs`).
 *
 * Deployed mode:
 *   Requires E2E_BASE_URL, skips webServer and the Supabase bootstrap, and runs
 *   Playwright against that URL.
 */
import { spawnSync } from 'node:child_process';
import fs, { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  assertLocalSupabaseUrl,
  assertNoHostedSupabaseEnv,
  mailpitUrlFrom,
  parseEnvOutput,
} from './e2e-common.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [mode = 'local', ...playwrightArgs] = process.argv.slice(2);

if (mode !== 'local' && mode !== 'deployed') {
  console.error(`Unknown E2E mode "${mode}". Expected "local" or "deployed".`);
  process.exit(2);
}

function bin(name) {
  const file = process.platform === 'win32' ? `${name}.cmd` : name;
  const local = path.join(root, 'node_modules', '.bin', file);
  return existsSync(local) ? local : file;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: 'inherit',
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} exited with ${result.status ?? 'a signal'}.`);
  }
  return result;
}

function runSupabase(args) {
  run(bin('supabase'), args);
}

function statusEnv() {
  const result = spawnSync(bin('supabase'), ['status', '-o', 'env'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error('Could not read "supabase status -o env". Is Docker running?');
  }
  return parseEnvOutput(result.stdout);
}

/**
 * A linked project writes its remote service image tags into
 * `supabase/.temp/*-version`. Those tags can be newer than the local CLI and
 * may not exist in the local registry, which breaks `supabase start` for
 * everyone who has linked the project. Hide them for the local E2E run so it
 * uses the CLI's bundled, deterministic local images, then put them back.
 */
function hideLinkedServiceVersions() {
  const tempDir = path.join(root, 'supabase', '.temp');
  if (!existsSync(tempDir)) return () => undefined;

  const backups = [];
  const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ranked-e2e-versions-'));
  for (const entry of fs.readdirSync(tempDir)) {
    if (!entry.endsWith('-version')) continue;
    const source = path.join(tempDir, entry);
    const target = path.join(backupDir, entry);
    try {
      fs.renameSync(source, target);
      backups.push({ source, target });
    } catch (error) {
      console.warn(`[e2e] could not hide ${entry}: ${String(error)}`);
    }
  }
  if (backups.length) {
    console.log(`[e2e] using bundled local service images (hid ${backups.length} linked-project version override(s)).`);
  }

  return () => {
    for (const { source, target } of backups) {
      try {
        // `supabase start` may have written a fresh version file; keep the
        // developer's linked values as the source of truth.
        if (existsSync(source)) fs.rmSync(source);
        fs.renameSync(target, source);
      } catch (error) {
        console.warn(`[e2e] could not restore ${path.basename(source)}: ${String(error)}`);
      }
    }
    try {
      fs.rmSync(backupDir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  };
}

const CLEANUP_SECRET = process.env.E2E_CLEANUP_SECRET || 'ranked-e2e-cleanup-secret';

/**
 * A fresh `supabase start` can auto-serve the functions in `supabase/functions`
 * before the storage spec starts its own runtime. Give that runtime the test
 * secret up front; otherwise every cleanup-storage call returns 403.
 */
function writeFunctionsEnv() {
  const dir = path.join(root, 'supabase', 'functions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.env'), `CLEANUP_SECRET=${CLEANUP_SECRET}\n`, 'utf8');
}

function localEnv() {
  if (process.env.E2E_BASE_URL) {
    throw new Error(
      'E2E_BASE_URL is set. Use "npm run test:e2e:deployed" for a deployed app, or unset it for the local suite.',
    );
  }
  assertNoHostedSupabaseEnv(process.env);

  writeFunctionsEnv();
  console.log('[e2e] starting local Supabase...');
  runSupabase(['start']);

  console.log('[e2e] resetting the local database...');
  runSupabase(['db', 'reset']);

  const values = statusEnv();
  const apiUrl = values.API_URL;
  const anonKey = values.ANON_KEY || values.PUBLISHABLE_KEY;
  const serviceRoleKey = values.SERVICE_ROLE_KEY || values.SECRET_KEY;
  const mailpitUrl = mailpitUrlFrom(values);

  assertLocalSupabaseUrl(apiUrl, 'API_URL');
  if (!anonKey) throw new Error('API_URL is present but the anon key is missing from "supabase status -o env".');
  if (!serviceRoleKey) {
    throw new Error('The service-role key is missing from "supabase status -o env". E2E fixtures need it in Node only.');
  }

  const env = {
    ...process.env,
    E2E_MODE: 'local',
    E2E_SUPABASE_URL: apiUrl,
    E2E_SUPABASE_ANON_KEY: anonKey,
    E2E_SUPABASE_SERVICE_ROLE_KEY: serviceRoleKey,
    E2E_MAILPIT_URL: mailpitUrl,
    E2E_DB_URL: values.DB_URL ?? '',
    E2E_CLEANUP_SECRET: CLEANUP_SECRET,
  };
  // Never let a developer's Vite variables leak into the test server.
  delete env.VITE_SUPABASE_URL;
  delete env.VITE_SUPABASE_ANON_KEY;
  delete env.E2E_BASE_URL;
  return env;
}

function deployedEnv() {
  const baseURL = process.env.E2E_BASE_URL;
  if (!baseURL) {
    throw new Error(
      'E2E_BASE_URL is required for deployed mode, e.g. E2E_BASE_URL=https://ranked.example npm run test:e2e:deployed',
    );
  }
  let parsed;
  try {
    parsed = new URL(baseURL);
  } catch {
    throw new Error(`E2E_BASE_URL is not a valid URL: ${baseURL}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('E2E_BASE_URL must use http or https.');
  }

  console.log(`[e2e] running against deployed app ${baseURL}`);
  const env = {
    ...process.env,
    E2E_MODE: 'deployed',
    E2E_BASE_URL: parsed.toString(),
  };
  // Deployed tests must not accidentally pick up a local service-role key.
  delete env.E2E_SUPABASE_URL;
  delete env.E2E_SUPABASE_ANON_KEY;
  delete env.E2E_SUPABASE_SERVICE_ROLE_KEY;
  delete env.E2E_MAILPIT_URL;
  delete env.E2E_DB_URL;
  return env;
}

let env;
const restoreVersions = mode === 'local' ? hideLinkedServiceVersions() : () => undefined;
process.on('exit', restoreVersions);
try {
  env = mode === 'local' ? localEnv() : deployedEnv();
} catch (error) {
  console.error(`[e2e] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

// The main suite is Chromium-only so a clean clone can run it after
// `npx playwright install chromium`. Explicit --project flags (including the
// mobile script) win over this default.
const hasExplicitProject = playwrightArgs.some(
  (arg) => arg === '--project' || arg.startsWith('--project='),
);
if (mode === 'local' && !hasExplicitProject) {
  playwrightArgs.push('--project=desktop-chromium', '--project=mobile-chromium');
}

const playwright = spawnSync(bin('playwright'), ['test', ...playwrightArgs], {
  cwd: root,
  stdio: 'inherit',
  env,
});
if (playwright.error) {
  console.error(`[e2e] ${playwright.error.message}`);
  process.exit(1);
}
process.exit(playwright.status ?? 1);
