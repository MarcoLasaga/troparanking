import { createHash } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { expect, type Locator, type Page } from '@playwright/test';
import { admin, selectRows } from './admin';
import { localRuntime } from './runtime';
import { getSession } from './session';
import { rpc } from './boards';

/**
 * Access/invitation helpers for the access lane.
 *
 * Kept in its own module (instead of `e2e/support/index.ts`) so the lane does
 * not contend for a file other lanes own. Import it directly:
 * `import { ... } from './support/access'`.
 */

export type InvitableRole = 'editor' | 'viewer';

export interface InvitationRow {
  id: string;
  board_id: string;
  token_hash: string;
  role: InvitableRole;
  label: string | null;
  expires_at: string;
  revoked_at: string | null;
  use_count: number;
  max_uses: number | null;
  created_at: string;
}

export interface CreatedInvitation {
  id: string;
  token: string;
  expires_at: string;
}

export interface InvitationOptions {
  role?: InvitableRole;
  hours?: number;
  label?: string | null;
  maxUses?: number | null;
}

export interface RawResponse {
  status: number;
  ok: boolean;
  json: unknown;
  text: string;
}

/** Create an invitation through the real authenticated RPC. */
export async function createInvitationViaRpc(
  page: Page,
  boardId: string,
  options: InvitationOptions = {},
): Promise<CreatedInvitation> {
  const rows = await rpc<CreatedInvitation[]>(page, 'create_invitation', {
    p_board: boardId,
    p_role: options.role ?? 'editor',
    p_expires_hours: options.hours ?? 72,
    p_label: options.label ?? null,
    p_max_uses: options.maxUses ?? null,
  });
  const created = rows[0];
  if (!created?.token) throw new Error('create_invitation did not return a token');
  return created;
}

export async function invitationRows(boardId: string): Promise<InvitationRow[]> {
  return selectRows<InvitationRow>('board_invitations', { board_id: boardId });
}

export async function invitationRow(id: string): Promise<InvitationRow> {
  const rows = await selectRows<InvitationRow>('board_invitations', { id });
  if (!rows[0]) throw new Error(`Invitation ${id} not found`);
  return rows[0];
}

/** Service-role fixture adjustment (expiry/revocation) without going through the UI. */
export async function patchInvitation(
  id: string,
  patch: Partial<Pick<InvitationRow, 'expires_at' | 'revoked_at' | 'max_uses'>>,
): Promise<void> {
  const { error } = await admin().from('board_invitations').update(patch).eq('id', id);
  if (error) throw new Error(`Could not update invitation ${id}: ${error.message}`);
}

export async function expireInvitation(id: string): Promise<void> {
  await patchInvitation(id, { expires_at: new Date(Date.now() - 60_000).toISOString() });
}

export async function revokeInvitationAsAdmin(id: string): Promise<void> {
  await patchInvitation(id, { revoked_at: new Date().toISOString() });
}

export function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Raw request as the page's guest user, so a non-2xx response is assertable. */
export async function appRequest(page: Page, path: string, init: RequestInit = {}): Promise<RawResponse> {
  const runtime = localRuntime();
  const session = await getSession(page);
  const headers: Record<string, string> = {
    apikey: runtime.anonKey,
    ...(session ? { authorization: `Bearer ${session.accessToken}` } : {}),
  };
  if (init.body) headers['content-type'] = 'application/json';
  Object.assign(headers, init.headers ?? {});

  const response = await fetch(`${runtime.apiUrl}${path}`, { ...init, headers });
  const text = await response.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, ok: response.ok, json, text };
}

export async function rawRpc(page: Page, fn: string, args: Record<string, unknown>): Promise<RawResponse> {
  return appRequest(page, `/rest/v1/rpc/${fn}`, {
    method: 'POST',
    body: JSON.stringify(args),
  });
}

export async function rawSelect(page: Page, table: string, query = 'select=*'): Promise<RawResponse> {
  return appRequest(page, `/rest/v1/${table}?${query}`);
}

export function errorText(response: RawResponse): string {
  const body = response.json as { message?: string; details?: string; hint?: string } | null;
  return [body?.message, body?.details, body?.hint, response.text].filter(Boolean).join(' ');
}

export async function rawRedeem(page: Page, token: string, displayName: string): Promise<RawResponse> {
  return rawRpc(page, 'redeem_invitation', { p_token: token, p_display_name: displayName });
}

/** Open /join/<token>, submit a display name, and land on the board. */
export async function joinViaUi(page: Page, token: string, displayName: string): Promise<void> {
  await page.goto(`/join/${token}`);
  await expect(page.getByRole('heading', { name: 'You have been invited to a board' })).toBeVisible();
  const name = page.getByLabel('Your name');
  await name.fill(displayName);
  await page.getByRole('button', { name: 'Join board' }).click();
  await page.waitForURL(/\/b\/[0-9a-f-]{36}(?:\/)?$/i);
}

/** Open /join/<token> and assert the user-facing error instead of joining. */
export async function expectJoinError(
  page: Page,
  token: string,
  displayName: string,
  message: string,
): Promise<void> {
  await page.goto(`/join/${token}`);
  await expect(page.getByRole('heading', { name: 'You have been invited to a board' })).toBeVisible();
  await page.getByLabel('Your name').fill(displayName);
  await page.getByRole('button', { name: 'Join board' }).click();
  await expect(page.getByText(message, { exact: true })).toBeVisible();
}

export async function openShareDialog(page: Page) {
  await page.getByRole('button', { name: 'Share', exact: true }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Share this board' });
  await expect(dialog).toBeVisible();
  return dialog;
}

export async function openSettingsDialog(page: Page) {
  const desktop = page.getByRole('button', { name: 'Board settings' });
  if (await desktop.isVisible().catch(() => false)) {
    await desktop.click();
  } else {
    await page.getByRole('button', { name: 'More' }).click();
    await page.getByRole('menuitem', { name: 'Board settings' }).click();
  }
  const dialog = page.getByRole('dialog', { name: 'Board settings' });
  await expect(dialog).toBeVisible();
  return dialog;
}

/** Create an invitation through the Share dialog and return the raw token. */
export async function createInvitationViaUi(
  page: Page,
  options: InvitationOptions = {},
): Promise<{ token: string; link: string; dialog: Locator }> {
  const dialog = await openShareDialog(page);
  await dialog.getByLabel('Access').selectOption(options.role ?? 'editor');
  await dialog.getByLabel('Link expires after').selectOption(String(options.hours ?? 72));
  await dialog
    .getByLabel('Max joins')
    .selectOption(options.maxUses == null ? '' : String(options.maxUses));
  if (options.label) await dialog.getByLabel(/^Note/).fill(options.label);
  await dialog.getByRole('button', { name: 'Create invitation link' }).click();

  const field = dialog.getByLabel('Invitation link');
  await expect(field).toBeVisible();
  const link = await field.inputValue();
  const token = new URL(link).pathname.split('/').filter(Boolean).pop();
  if (!token) throw new Error(`Could not read a token from ${link}`);
  return { token, link, dialog };
}

/** Revoke a link through the Share dialog, optionally removing the people it admitted. */
export async function revokeViaUi(page: Page, label: string, removePeople: boolean): Promise<void> {
  const dialog = await openShareDialog(page);
  const row = dialog.locator('li').filter({ hasText: label });
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: 'Revoke' }).click();

  const confirm = page.getByRole('dialog', { name: 'Revoke this link?' });
  await expect(confirm).toBeVisible();
  await confirm
    .getByRole('button', { name: removePeople ? 'Revoke and remove people' : 'Revoke link' })
    .click();
  await expect(
    page.getByText(removePeople ? 'Link revoked and its members removed.' : 'Link revoked.', { exact: true }),
  ).toBeVisible();
}

/**
 * Move a card into a tier using dnd-kit's keyboard sensor. The keyboard path is
 * deterministic across viewport sizes: pointer drags need the source and target
 * on screen at once, which is not true for the bottom Unranked row on a 720px
 * desktop viewport. Space picks up, arrow keys select a droppable, Space drops.
 */
export async function dragFriendToTier(page: Page, friendName: string, tierName: string): Promise<void> {
  const card = page.locator(`[aria-label^="${friendName}. Press E to edit"]`).first();
  const target = page.locator(`section[aria-label^="${tierName} tier "] .dropzone`).first();
  await expect(card).toBeVisible();
  await card.scrollIntoViewIfNeeded();
  await card.focus();
  await page.keyboard.press('Space');
  await page.waitForTimeout(100);

  let overTarget = false;
  for (let i = 0; i < 18; i += 1) {
    await page.keyboard.press('ArrowUp');
    await page.waitForTimeout(60);
    const className = (await target.getAttribute('class')) ?? '';
    if (className.includes('outline-accent')) {
      overTarget = true;
      break;
    }
  }
  if (!overTarget) throw new Error(`Keyboard drag never reached the ${tierName} tier dropzone`);
  await page.keyboard.press('Space');
  await page.waitForTimeout(200);
}

export function cardInTier(page: Page, tierName: string, friendName: string) {
  return page.locator(`section[aria-label^="${tierName} tier "]`).getByTitle(friendName);
}

export function unrankedCard(page: Page, friendName: string) {
  return page.locator('section[aria-label="Not ranked"]').getByTitle(friendName);
}

/** Call the storage signing endpoint as the page's user. */
export async function signImage(page: Page, objectPath: string): Promise<RawResponse> {
  return appRequest(page, `/storage/v1/object/sign/friend-images/${objectPath}`, {
    method: 'POST',
    body: JSON.stringify({ expiresIn: 60 }),
  });
}

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

/** Upload a tiny PNG with the service role and return a friend row that points at it. */
export async function createFriendWithImage(
  boardId: string,
  name: string,
  filename = 'pixel.png',
): Promise<{ friendId: string; imagePath: string }> {
  const imagePath = `${boardId}/${filename}`;
  const uploaded = await admin().storage
    .from('friend-images')
    .upload(imagePath, PNG_1X1, { contentType: 'image/png', upsert: true });
  if (uploaded.error) throw new Error(`Could not upload fixture image: ${uploaded.error.message}`);

  const inserted = await admin()
    .from('friends')
    .insert({
      board_id: boardId,
      name,
      image_path: imagePath,
      tier_id: null,
      position: Date.now(),
    })
    .select('id')
    .single();
  if (inserted.error) throw new Error(`Could not insert fixture friend: ${inserted.error.message}`);
  return { friendId: (inserted.data as { id: string }).id, imagePath };
}

export interface PresenceProbe {
  status: string;
  subscribed: boolean;
  presence: Array<{ userId?: string; name?: string }>;
  trackResult: string | null;
}

/**
 * Join a private `board:<id>` Realtime channel from Node with the guest's own
 * JWT. This exercises the real Realtime Authorization socket path rather than
 * only the SQL policies.
 */
export async function probeBoardPresence(options: {
  boardId: string;
  accessToken: string;
  userId: string;
  name?: string;
  track?: boolean;
  waitMs?: number;
  timeoutMs?: number;
}): Promise<PresenceProbe> {
  const runtime = localRuntime();
  const client = createClient(runtime.apiUrl, runtime.anonKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    // Return the guest JWT from the client's auth hook. Passing only
    // realtime.setAuth() is not enough: SupabaseClient's own access-token
    // callback would otherwise replace it with the anon key on connect.
    accessToken: async () => options.accessToken,
  });
  await client.realtime.setAuth(options.accessToken);

  // Connect explicitly and wait for the socket, so the JWT is present before
  // the first channel join. Without this, a Node WebSocket can race the join.
  client.realtime.connect();
  const connectStarted = Date.now();
  while (!client.realtime.isConnected() && Date.now() - connectStarted < 5_000) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  const channel = client.channel(`board:${options.boardId}`, {
    config: { private: true, presence: { key: options.userId, enabled: true } },
  });
  // A presence listener enables the presence state machine (required for
  // presenceState()/track() and the presence read policy on private channels).
  channel.on('presence', { event: 'sync' }, () => undefined);

  const status = await new Promise<string>((resolve) => {
    const timer = setTimeout(() => resolve('TIMEOUT'), options.timeoutMs ?? 15_000);
    channel.subscribe((next) => {
      if (next === 'SUBSCRIBED' || next === 'CHANNEL_ERROR' || next === 'TIMED_OUT' || next === 'CLOSED') {
        clearTimeout(timer);
        resolve(next);
      }
    });
  });

  let presence: PresenceProbe['presence'] = [];
  let trackResult: string | null = null;
  if (status === 'SUBSCRIBED') {
    if (options.track !== false) {
      trackResult = await channel
        .track({ userId: options.userId, name: options.name ?? 'Probe', color: '#000000' })
        .catch((error: unknown) => String(error));
    }
    await new Promise((resolve) => setTimeout(resolve, options.waitMs ?? 500));
    const state = channel.presenceState<{ userId?: string; name?: string }>();
    presence = Object.values(state)
      .flat()
      .map((item) => ({ userId: item.userId, name: item.name }));
  }

  await client.removeChannel(channel);
  return { status, subscribed: status === 'SUBSCRIBED', presence, trackResult };
}
