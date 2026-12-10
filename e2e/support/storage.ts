import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, type TestInfo } from '@playwright/test';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { admin } from './admin';
import { rpc } from './boards';
import { getSession } from './session';
import { localRuntime } from './runtime';

/**
 * Local-only Storage helpers for `e2e/images.spec.ts`.
 *
 * The browser-facing assertions go through the real app. These helpers cover
 * the parts a browser cannot observe: service-role object inspection, queue
 * rows (the table is deliberately not readable through PostgREST), role-scoped
 * uploads, and a local run of the real `cleanup-storage` Edge Function.
 *
 * `psql` and `E2E_DB_URL` are local-suite prerequisites (the same ones
 * `npm run test:sql` uses). Deployed mode never imports these helpers.
 */

export const BUCKET = 'friend-images';
export const MAX_EDGE = 900;
export const MAX_STORED_BYTES = 5 * 1024 * 1024;
/** Shared with the locally served Edge Function through a temporary env file. */
export const CLEANUP_SECRET = process.env.E2E_CLEANUP_SECRET || 'ranked-e2e-cleanup-secret';

export interface CleanupRow {
  id: number;
  bucket_id: string;
  board_id: string | null;
  object_path: string;
  reason: string;
  attempts: number;
  last_error: string | null;
  available_at: string;
  claimed_at: string | null;
  processed_at: string | null;
  created_at: string;
}

export interface ImageFixture {
  name: string;
  mimeType: string;
  buffer: Buffer;
  width: number;
  height: number;
}

export interface ImageFixtures {
  large: ImageFixture;
  jpeg: ImageFixture;
  png: ImageFixture;
  webp: ImageFixture;
  marker: ImageFixture;
  text: { name: string; mimeType: string; buffer: Buffer };
}

function decodeDataUrl(dataUrl: string): Buffer {
  const comma = dataUrl.indexOf(',');
  if (comma < 0) throw new Error('Unexpected canvas data URL');
  return Buffer.from(dataUrl.slice(comma + 1), 'base64');
}

/**
 * Generate real, non-trivial images in the browser. The oversized source is
 * 1600x1200 so the resize path has real work to do; the others exercise the
 * three accepted encodings.
 */
export async function makeImageFixtures(page: Page): Promise<ImageFixtures> {
  const dataUrls = await page.evaluate(() => {
    const draw = (width: number, height: number) => {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('canvas 2d context unavailable');
      const gradient = ctx.createLinearGradient(0, 0, width, height);
      gradient.addColorStop(0, '#0b1f33');
      gradient.addColorStop(0.45, '#2d6f8e');
      gradient.addColorStop(1, '#e8c56a');
      ctx.fillStyle = gradient;
      ctx.fillRect(0, 0, width, height);
      ctx.fillStyle = 'rgba(255,255,255,0.85)';
      for (let i = 0; i < 12; i += 1) {
        const r = Math.max(8, Math.round(width * 0.035));
        ctx.beginPath();
        ctx.arc((i * width) / 12 + r, height * (0.2 + (i % 4) * 0.18), r, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.fillStyle = '#ffffff';
      ctx.font = `bold ${Math.max(24, Math.round(height / 6))}px sans-serif`;
      ctx.fillText('RANKED', width * 0.08, height * 0.72);
      return canvas;
    };
    const to = (canvas: HTMLCanvasElement, type: string, quality?: number) =>
      canvas.toDataURL(type, quality);
    const solid = (width: number, height: number, color: string) => {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('canvas 2d context unavailable');
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, width, height);
      return canvas;
    };
    return {
      large: to(draw(1600, 1200), 'image/png'),
      jpeg: to(draw(640, 480), 'image/jpeg', 0.9),
      png: to(draw(240, 300), 'image/png'),
      webp: to(draw(480, 320), 'image/webp', 0.9),
      // A colour no other fixture contains, so an exported PNG can be searched
      // for this exact picture (used for a below-the-fold card).
      marker: to(solid(640, 480, '#d21e9b'), 'image/png'),
    };
  });

  if (!dataUrls.webp.startsWith('data:image/webp')) {
    throw new Error('This Chromium build cannot encode WebP for the E2E fixture.');
  }

  return {
    large: {
      name: 'oversized-source.png',
      mimeType: 'image/png',
      buffer: decodeDataUrl(dataUrls.large),
      width: 1600,
      height: 1200,
    },
    jpeg: {
      name: 'friend-photo.jpg',
      mimeType: 'image/jpeg',
      buffer: decodeDataUrl(dataUrls.jpeg),
      width: 640,
      height: 480,
    },
    png: {
      name: 'tiny-portrait.png',
      mimeType: 'image/png',
      buffer: decodeDataUrl(dataUrls.png),
      width: 240,
      height: 300,
    },
    webp: {
      name: 'iceberg.webp',
      mimeType: 'image/webp',
      buffer: decodeDataUrl(dataUrls.webp),
      width: 480,
      height: 320,
    },
    marker: {
      name: 'marker-magenta.png',
      mimeType: 'image/png',
      buffer: decodeDataUrl(dataUrls.marker),
      width: 640,
      height: 480,
    },
    text: {
      name: 'notes.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('not an image\n', 'utf8'),
    },
  };
}

export async function pageToken(page: Page): Promise<string> {
  const session = await getSession(page);
  if (!session) throw new Error('The page has no guest session.');
  return session.accessToken;
}

export function newImagePath(boardId: string, ext: string): string {
  return `${boardId}/${randomUUID()}.${ext}`;
}

/** Upload with the caller's own JWT, mirroring the browser's x-upsert retry. */
export async function uploadAsToken(
  token: string,
  path: string,
  body: Buffer,
  contentType: string,
  upsert = true,
): Promise<void> {
  const runtime = localRuntime();
  const form = new FormData();
  form.append('cacheControl', '3600');
  const bytes = body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer;
  form.append('', new Blob([bytes], { type: contentType }), path.split('/').pop() ?? 'image');
  const response = await fetch(`${runtime.apiUrl}/storage/v1/object/${BUCKET}/${path}`, {
    method: 'POST',
    headers: {
      apikey: runtime.anonKey,
      authorization: `Bearer ${token}`,
      ...(upsert ? { 'x-upsert': 'true' } : {}),
    },
    body: form,
  });
  if (!response.ok) {
    throw new Error(`Storage upload failed (${response.status}): ${await response.text()}`);
  }
}

export async function uploadAsAdmin(
  path: string,
  body: Buffer,
  contentType: string,
): Promise<void> {
  const { error } = await admin().storage.from(BUCKET).upload(path, body, {
    contentType,
    upsert: true,
  });
  if (error) throw new Error(`Service-role upload failed: ${error.message}`);
}

export interface SignResult {
  path: string | null;
  signedUrl: string | null;
  error: string | null;
}

/** Sign paths with a specific token; per-path failures come back as `error`. */
export async function signWithToken(token: string, paths: string[], seconds = 120): Promise<SignResult[]> {
  const runtime = localRuntime();
  const response = await fetch(`${runtime.apiUrl}/storage/v1/object/sign/${BUCKET}`, {
    method: 'POST',
    headers: {
      apikey: runtime.anonKey,
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ expiresIn: seconds, paths }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`Sign request failed (${response.status}): ${text}`);
  const rows = JSON.parse(text) as Array<{ path?: string; signedURL?: string | null; error?: string | null }>;
  return rows.map((row) => ({
    path: row.path ?? null,
    error: row.error ?? null,
    signedUrl: row.signedURL
      ? `${runtime.apiUrl}/storage/v1${row.signedURL}`
      : null,
  }));
}

export interface SignedFetch {
  status: number;
  contentType: string | null;
  body: Buffer;
}

export async function fetchSigned(url: string): Promise<SignedFetch> {
  const response = await fetch(url);
  return {
    status: response.status,
    contentType: response.headers.get('content-type'),
    body: Buffer.from(await response.arrayBuffer()),
  };
}

/** Load a signed URL through an <img> so the test sees real decoded pixels. */
export async function imageSizeInPage(page: Page, url: string): Promise<{ width: number; height: number }> {
  return page.evaluate(async (src) => {
    const image = new Image();
    image.crossOrigin = 'anonymous';
    image.src = src;
    await image.decode();
    return { width: image.naturalWidth, height: image.naturalHeight };
  }, url);
}

export async function objectNames(boardId: string): Promise<string[]> {
  const { data, error } = await admin().storage.from(BUCKET).list(boardId, {
    limit: 100,
    sortBy: { column: 'name', order: 'asc' },
  });
  if (error) throw new Error(`Storage list failed: ${error.message}`);
  return (data ?? []).map((object) => object.name);
}

export async function objectBytes(path: string): Promise<Buffer | null> {
  const { data, error } = await admin().storage.from(BUCKET).download(path);
  if (error || !data) return null;
  return Buffer.from(await data.arrayBuffer());
}

export async function objectExists(path: string): Promise<boolean> {
  return (await objectBytes(path)) !== null;
}

/**
 * Direct Storage DELETE with a caller's JWT. The API returns 400/403 for
 * browser roles after migration 14; supabase-js hides that as an empty result,
 * so the raw status is the assertion that matters.
 */
export async function deleteAsToken(
  token: string,
  path: string,
): Promise<{ status: number; ok: boolean; body: string }> {
  const runtime = localRuntime();
  const response = await fetch(`${runtime.apiUrl}/storage/v1/object/${BUCKET}/${path}`, {
    method: 'DELETE',
    headers: { apikey: runtime.anonKey, authorization: `Bearer ${token}` },
  });
  return { status: response.status, ok: response.ok, body: await response.text() };
}

function assertUuid(value: string): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    throw new Error(`Refusing to interpolate a non-UUID into SQL: ${value}`);
  }
}

function psqlJson(query: string): unknown {
  const dbUrl = localRuntime().dbUrl;
  if (!dbUrl) {
    throw new Error('E2E_DB_URL is missing; the local E2E runner must provide the Postgres URL.');
  }
  const output = execFileSync('psql', ['-X', '-q', '-t', '-A', dbUrl, '-v', 'ON_ERROR_STOP=1', '-c', query], {
    encoding: 'utf8',
    env: { ...process.env, PGCONNECT_TIMEOUT: '10' },
    timeout: 20_000,
  });
  return JSON.parse(output.trim() || '[]');
}

/** All cleanup-queue rows for a board, including processed and claimed ones. */
export async function queueRows(boardId: string): Promise<CleanupRow[]> {
  assertUuid(boardId);
  return psqlJson(
    `select coalesce(json_agg(row_to_json(q)), '[]'::json) from (
       select id, bucket_id, board_id, object_path, reason, attempts, last_error,
              available_at, claimed_at, processed_at, created_at
         from public.storage_cleanup_queue
        where board_id = '${boardId}'
        order by id
     ) q;`,
  ) as CleanupRow[];
}

export async function waitForQueueRows(
  boardId: string,
  predicate: (row: CleanupRow) => boolean,
  want = 1,
  timeout = 30_000,
): Promise<CleanupRow[]> {
  const deadline = Date.now() + timeout;
  let rows: CleanupRow[] = [];
  while (Date.now() < deadline) {
    rows = (await queueRows(boardId)).filter(predicate);
    if (rows.length >= want) return rows;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Expected ${want} cleanup row(s) for board ${boardId}, found ${rows.length}.`);
}

export async function waitForQueueEmpty(boardId: string, timeout = 20_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const pending = (await queueRows(boardId)).filter((row) => !row.processed_at);
    if (!pending.length) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Cleanup queue for ${boardId} still has pending rows.`);
}

export interface CleanupWorkerResult {
  processed: number;
  deleted: number;
  skipped: number;
  failed: number;
  reconciled?: number;
}

export interface CleanupFunctionResponse {
  status: number;
  body: string;
  result: (CleanupWorkerResult & { reconciled: number }) | null;
}

/** POST to the locally served `cleanup-storage` Edge Function. */
export async function invokeCleanupFunction(): Promise<CleanupFunctionResponse> {
  const runtime = localRuntime();
  const response = await fetch(`${runtime.apiUrl}/functions/v1/cleanup-storage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-cleanup-secret': CLEANUP_SECRET },
    body: '{}',
  });
  const body = await response.text();
  let result: CleanupFunctionResponse['result'] = null;
  try {
    result = JSON.parse(body) as CleanupFunctionResponse['result'];
  } catch {
    result = null;
  }
  return { status: response.status, body, result };
}

let stopWorker: (() => Promise<void>) | null = null;

/**
 * Start the real cleanup worker, exactly as the issue asks:
 * `supabase functions serve cleanup-storage` with a test CLEANUP_SECRET.
 *
 * `supabase start` does not serve Edge Functions, so this spec starts the
 * runtime itself. Prerequisites: the Supabase CLI and Docker (both already
 * required by `npm run test:e2e`) and the CLI's `edge-runtime` image, which is
 * pulled on first use. If a worker is already listening with the same secret,
 * it is reused. The server is stopped in `afterAll`; it is safe to run inside
 * the serialized E2E lock because only one stack exists.
 */
export async function startCleanupWorker(): Promise<void> {
  if (stopWorker) return;

  const probe = await invokeCleanupFunction().catch(() => null);
  if (probe?.status === 200) return;
  // 503/502/404 means Kong has no edge-runtime container yet; start one.
  if (probe?.status === 403) {
    throw new Error(
      'A cleanup-storage function server is already listening but rejected the test secret. ' +
        'Stop it (or set E2E_CLEANUP_SECRET to its secret) and rerun.',
    );
  }

  const envFile = path.join(os.tmpdir(), `ranked-e2e-cleanup-${process.pid}.env`);
  await writeFile(envFile, `CLEANUP_SECRET=${CLEANUP_SECRET}\n`, { mode: 0o600 });
  const localBin = path.resolve(process.cwd(), 'node_modules', '.bin', 'supabase');
  const cli = existsSync(localBin) ? localBin : 'supabase';
  const child = spawn(
    cli,
    ['functions', 'serve', 'cleanup-storage', '--no-verify-jwt', '--env-file', envFile],
    { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let output = '';
  let exited: number | null | undefined;
  child.stdout?.on('data', (chunk) => { output = (output + String(chunk)).slice(-8000); });
  child.stderr?.on('data', (chunk) => { output = (output + String(chunk)).slice(-8000); });
  child.on('exit', (code) => { exited = code; });

  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (exited !== undefined) {
      await rm(envFile, { force: true });
      throw new Error(`cleanup-storage function server exited (${exited}). Output:\n${output}`);
    }
    const response = await invokeCleanupFunction().catch(() => null);
    if (response?.status === 200) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const ready = await invokeCleanupFunction().catch(() => null);
  if (ready?.status !== 200) {
    child.kill('SIGKILL');
    await rm(envFile, { force: true });
    throw new Error(
      `cleanup-storage function server did not become ready in 120s. ` +
        `Prerequisite: the Supabase CLI and Docker must be able to serve Edge Functions. Output:\n${output}`,
    );
  }

  stopWorker = async () => {
    if (exited === undefined) {
      child.kill('SIGINT');
      const stopDeadline = Date.now() + 15_000;
      while (exited === undefined && Date.now() < stopDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      if (exited === undefined) child.kill('SIGKILL');
    }
    await rm(envFile, { force: true });
    stopWorker = null;
  };
}

export async function stopCleanupWorker(): Promise<void> {
  await stopWorker?.();
  stopWorker = null;
}

/**
 * Invoke the real worker until a pass processes nothing, so every pending row
 * is drained. This exercises the Deno function (secret check, claim with
 * SKIP LOCKED, reference re-check, Storage delete, completion, backoff).
 */
export async function runCleanupWorker(maxPasses = 20): Promise<CleanupWorkerResult> {
  const total: CleanupWorkerResult = { processed: 0, deleted: 0, skipped: 0, failed: 0 };
  for (let pass = 0; pass < maxPasses; pass += 1) {
    const response = await invokeCleanupFunction();
    if (response.status !== 200 || !response.result) {
      throw new Error(`cleanup-storage failed (HTTP ${response.status}): ${response.body}`);
    }
    total.processed += response.result.processed;
    total.deleted += response.result.deleted;
    total.skipped += response.result.skipped;
    total.failed += response.result.failed;
    total.reconciled = (total.reconciled ?? 0) + response.result.reconciled;
    if (response.result.processed === 0) return total;
  }
  throw new Error(`cleanup worker did not go idle after ${maxPasses} invocations: ${JSON.stringify(total)}`);
}

/** Best-effort worker drain used by test cleanup; never fails a test. */
export async function drainCleanupQuietly(): Promise<void> {
  try {
    await runCleanupWorker();
  } catch (error) {
    console.warn(`[e2e] cleanup worker drain failed: ${String(error)}`);
  }
}

export interface AddedFriend {
  id: string;
  name: string;
  path: string;
}

/** Upload real objects and add the matching friends in one idempotent RPC. */
export async function addFriendsWithImages(
  page: Page,
  boardId: string,
  count: number,
  options: { prefix: string; fixture: ImageFixture; ext?: string },
): Promise<AddedFriend[]> {
  const token = await pageToken(page);
  const ext = options.ext ?? (options.fixture.mimeType === 'image/png' ? 'png' : 'jpg');
  const items: Array<{ name: string; image_path: string; position: number }> = [];
  const wanted: Array<{ name: string; path: string }> = [];

  for (let i = 0; i < count; i += 1) {
    const name = `${options.prefix} ${String(i + 1).padStart(2, '0')}`;
    const path = newImagePath(boardId, ext);
    await uploadAsToken(token, path, options.fixture.buffer, options.fixture.mimeType);
    items.push({ name, image_path: path, position: i + 1 });
    wanted.push({ name, path });
  }

  const rows = await rpc<Array<{ id: string; name: string }>>(page, 'add_friends', {
    p_board: boardId,
    p_items: items,
    p_request_id: randomUUID(),
  });
  const byName = new Map(rows.map((row) => [row.name, row.id]));
  return wanted.map((item) => ({ ...item, id: byName.get(item.name) ?? '' }));
}

/** Place every friend into a tier (round-robin) so exports do not skip them. */
export async function rankFriendsAcrossTiers(page: Page, boardId: string): Promise<void> {
  const tiers = await admin()
    .from('tiers')
    .select('id')
    .eq('board_id', boardId)
    .order('position');
  if (tiers.error) throw new Error(`Tier read failed: ${tiers.error.message}`);
  const tierIds = (tiers.data ?? []).map((row: { id: string }) => row.id);
  if (!tierIds.length) return;

  const friends = await admin()
    .from('friends')
    .select('id, name')
    .eq('board_id', boardId)
    .order('position');
  if (friends.error) throw new Error(`Friend read failed: ${friends.error.message}`);
  const rows = (friends.data ?? []) as Array<{ id: string; name: string }>;

  const moves = rows.map((friend, index) => ({
    id: friend.id,
    tier_id: tierIds[index % tierIds.length],
    position: index + 1,
  }));

  await rpc(page, 'apply_friend_layout', {
    p_board: boardId,
    p_moves: moves,
    p_action: 'layout_applied',
    p_meta: {},
    p_request_id: randomUUID(),
  });
}

/** Scroll through the page so `loading="lazy"` images request their signed URLs. */
export async function loadLazyImages(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const step = Math.max(200, Math.floor(window.innerHeight / 2));
    for (let y = 0; y <= document.body.scrollHeight; y += step) {
      window.scrollTo(0, y);
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    window.scrollTo(0, 0);
    await Promise.all(Array.from(document.images).map((image) => {
      if (image.complete && image.naturalWidth > 0) return Promise.resolve();
      return new Promise<void>((resolve) => {
        image.addEventListener('load', () => resolve(), { once: true });
        image.addEventListener('error', () => resolve(), { once: true });
        // A card can be clipped/hidden; do not hang forever on it.
        setTimeout(resolve, 5_000);
      });
    }));
  });
}

export async function countOffscreenImages(page: Page): Promise<number> {
  return page.evaluate(() => Array.from(document.querySelectorAll('main img')).filter((image) => {
    const rect = image.getBoundingClientRect();
    return rect.bottom > window.innerHeight || rect.right > window.innerWidth;
  }).length);
}

/** Trigger the app's PNG export and return the downloaded bytes. */
export async function exportBoardPng(page: Page, testInfo: TestInfo, label: string): Promise<Buffer> {
  const downloadPromise = page.waitForEvent('download', { timeout: 90_000 });
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: /Export current view as PNG|Export as PNG/ }).click();
  const download = await downloadPromise;
  const file = testInfo.outputPath(`${label}.png`);
  await download.saveAs(file);
  return readFileSync(file);
}

export function assertValidPng(buffer: Buffer): { width: number; height: number } {
  expect(buffer.subarray(0, 8).toString('hex'), 'PNG signature').toBe('89504e470d0a1a0a');
  expect(buffer.toString('ascii', 12, 16), 'PNG IHDR chunk').toBe('IHDR');
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  expect(width, 'exported PNG width').toBeGreaterThan(100);
  expect(height, 'exported PNG height').toBeGreaterThan(100);
  expect(buffer.length, 'exported PNG is not a blank stub').toBeGreaterThan(10_000);
  return { width, height };
}

/**
 * Decode an exported PNG in the browser and count pixels near `rgb`. The
 * marker fixture is a solid colour no other fixture uses, so a non-trivial
 * count proves that specific below-the-fold picture is inside the export and
 * that the canvas was not left blank by a CORS/taint failure.
 */
export async function countPngColor(
  page: Page,
  buffer: Buffer,
  rgb: [number, number, number],
  tolerance = 26,
): Promise<number> {
  return page.evaluate(
    async ({ base64, rgb, tolerance }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${base64}`;
      await image.decode();
      const scale = Math.min(1, 1000 / Math.max(image.width, image.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(image.width * scale));
      canvas.height = Math.max(1, Math.round(image.height * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('canvas 2d context unavailable');
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
      let count = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (
          Math.abs(data[i] - rgb[0]) <= tolerance
          && Math.abs(data[i + 1] - rgb[1]) <= tolerance
          && Math.abs(data[i + 2] - rgb[2]) <= tolerance
        ) {
          count += 1;
        }
      }
      return count;
    },
    { base64: buffer.toString('base64'), rgb, tolerance },
  );
}

/** True when the card with this title is entirely below the viewport. */
export async function isBelowTheFold(page: Page, name: string): Promise<boolean> {
  return page.evaluate((title) => {
    const element = Array.from(document.querySelectorAll('main [title]'))
      .find((candidate) => candidate.getAttribute('title') === title);
    if (!element) return false;
    return element.getBoundingClientRect().top > window.innerHeight;
  }, name);
}

/** Patch a friend row with a caller's JWT, returning the PostgREST result. */
export async function patchFriendAsToken(
  token: string,
  friendId: string,
  patch: Record<string, unknown>,
  expectedVersion?: number,
): Promise<{ status: number; rows: unknown[]; text: string }> {
  const runtime = localRuntime();
  const version = expectedVersion === undefined ? '' : `&version=eq.${expectedVersion}`;
  const response = await fetch(`${runtime.apiUrl}/rest/v1/friends?id=eq.${friendId}${version}`, {
    method: 'PATCH',
    headers: {
      apikey: runtime.anonKey,
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      prefer: 'return=representation',
    },
    body: JSON.stringify(patch),
  });
  const text = await response.text();
  let rows: unknown[] = [];
  try {
    const parsed = text ? JSON.parse(text) : [];
    rows = Array.isArray(parsed) ? parsed : [];
  } catch {
    rows = [];
  }
  return { status: response.status, rows, text };
}

/** Create a guest client for a signed-in token (used for role-scoped writes). */
export function clientForToken(token: string): SupabaseClient {
  const runtime = localRuntime();
  return createClient(runtime.apiUrl, runtime.anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
}
