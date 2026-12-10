import { createServer, type Server } from 'node:http';
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import {
  addFriendWithoutPhotoViaUi,
  addFriendViaRpc,
  cleanupBoardAndUser,
  countRows,
  createBoardViaRpc,
  deleteUser,
  isDeployedMode,
  localRuntime,
  newGuestPage,
  selectRows,
  waitForBoardReady,
  waitForSaveSettled,
} from './support';
import {
  appRequest,
  cardInTier,
  createFriendWithImage,
  createInvitationViaRpc,
  createInvitationViaUi,
  dragFriendToTier,
  errorText,
  expireInvitation,
  expectJoinError,
  invitationRow,
  invitationRows,
  joinViaUi,
  openSettingsDialog,
  openShareDialog,
  probeBoardPresence,
  rawRedeem,
  rawRpc,
  rawSelect,
  revokeInvitationAsAdmin,
  revokeViaUi,
  signImage,
  tokenHash,
  unrankedCard,
} from './support/access';

test.beforeEach(() => {
  test.skip(isDeployedMode(), 'access-control needs local Supabase fixtures and the service-role admin client');
});

function suffix(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

async function guest(browser: Browser, contexts: BrowserContext[], displayName: string) {
  const created = await newGuestPage(browser, { displayName });
  contexts.push(created.context);
  return created;
}

async function closeContexts(contexts: BrowserContext[]): Promise<void> {
  for (const context of contexts) await context.close().catch(() => undefined);
}

async function expectNoAccess(page: Page): Promise<void> {
  await expect(
    page.getByRole('heading', {
      name: /No access to this board|This board is no longer available|You no longer have access/,
    }),
  ).toBeVisible();
}

async function friendRow(id: string): Promise<{ id: string; name: string; tier_id: string | null; image_path: string | null }> {
  const rows = await selectRows<{ id: string; name: string; tier_id: string | null; image_path: string | null }>(
    'friends',
    { id },
  );
  if (!rows[0]) throw new Error(`Friend ${id} not found`);
  return rows[0];
}

async function tierRows(boardId: string): Promise<Array<{ id: string; name: string; position: number }>> {
  return selectRows<{ id: string; name: string; position: number }>('tiers', { board_id: boardId });
}

async function boardRow(id: string): Promise<{ id: string; owner_id: string; name: string } | null> {
  const rows = await selectRows<{ id: string; owner_id: string; name: string }>('boards', { id });
  return rows[0] ?? null;
}

/** Sign a URL as a specific session without a Page (used after the page is blocked). */
async function signImageWithToken(apiUrl: string, anonKey: string, accessToken: string, objectPath: string) {
  const response = await fetch(`${apiUrl}/storage/v1/object/sign/friend-images/${objectPath}`, {
    method: 'POST',
    headers: {
      apikey: anonKey,
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ expiresIn: 60 }),
  });
  return { status: response.status, ok: response.ok, text: await response.text() };
}

test.describe('invitation lifecycle', () => {
  test('editor and viewer links join through /join, enforce roles, and show use counts', async ({ browser }) => {
    test.setTimeout(120_000);
    const s = suffix();
    const contexts: BrowserContext[] = [];
    let boardId: string | null = null;
    let ownerId: string | null = null;

    try {
      const owner = await guest(browser, contexts, `Owner ${s}`);
      ownerId = owner.session.userId;
      const editor = await guest(browser, contexts, `Global Editor ${s}`);
      const viewer = await guest(browser, contexts, `Global Viewer ${s}`);
      const editorName = `Editor ${s}`;

      boardId = await createBoardViaRpc(owner.page, {
        name: `Invite board ${s}`,
        title: `Invite question ${s}`,
        displayName: `Owner ${s}`,
      });
      await addFriendViaRpc(owner.page, boardId, `Friend ${s}`);
      await owner.page.reload();
      await waitForBoardReady(owner.page, `Invite question ${s}`);

      const editorLink = await createInvitationViaUi(owner.page, {
        role: 'editor',
        hours: 24,
        label: `Editors ${s}`,
        maxUses: 2,
      });
      await editorLink.dialog.getByRole('button', { name: 'Close' }).click();

      await joinViaUi(editor.page, editorLink.token, editorName);
      await waitForBoardReady(editor.page, `Invite question ${s}`);
      await expect(editor.page.getByRole('button', { name: 'Add friend', exact: true })).toBeVisible();

      await dragFriendToTier(editor.page, `Friend ${s}`, 'S');
      await expect(cardInTier(editor.page, 'S', `Friend ${s}`)).toBeVisible();
      await waitForSaveSettled(editor.page);

      const share = await openShareDialog(owner.page);
      const editorRow = share.locator('li').filter({ hasText: `Editors ${s}` });
      await expect(editorRow).toContainText('1 of 2 joined');
      await expect(editorRow).toContainText('Expires in 24h');
      await share.getByRole('button', { name: 'Close' }).click();

      const viewerLink = await createInvitationViaUi(owner.page, {
        role: 'viewer',
        hours: 72,
        label: `Viewers ${s}`,
      });
      await viewerLink.dialog.getByRole('button', { name: 'Close' }).click();

      await joinViaUi(viewer.page, viewerLink.token, `Viewer ${s}`);
      await waitForBoardReady(viewer.page, `Invite question ${s}`);
      await expect(
        viewer.page.getByText('You are viewing this board. Only editors can make changes.'),
      ).toBeVisible();
      await expect(viewer.page.getByRole('button', { name: 'Add friend', exact: true })).toHaveCount(0);
      await expect(viewer.page.getByRole('button', { name: 'Add tier', exact: true })).toHaveCount(0);
      await expect(viewer.page.getByRole('button', { name: /^Edit S tier$/ })).toHaveCount(0);

      const settings = await openSettingsDialog(viewer.page);
      await expect(settings.getByLabel('Board name')).toBeDisabled();
      await expect(settings.getByRole('button', { name: 'Clear rankings' })).toHaveCount(0);
      await expect(settings.getByRole('button', { name: 'Delete this board' })).toHaveCount(0);
      await expect(settings.getByRole('button', { name: 'Leave board' })).toBeVisible();
      await settings.getByRole('button', { name: 'Close' }).click();

      const viewerShare = await openShareDialog(viewer.page);
      await expect(viewerShare.getByText('Only the owner can create or revoke invitation links.')).toBeVisible();
      await viewerShare.getByRole('button', { name: 'Close' }).click();

      const friend = (await selectRows<{ id: string; name: string }>('friends', { board_id: boardId, name: `Friend ${s}` }))[0];
      const update = await rawRpc(viewer.page, 'apply_friend_layout', {
        p_board: boardId,
        p_moves: [{ id: friend.id, tier_id: null, position: 10 }],
        p_action: 'layout_applied',
        p_meta: {},
      });
      expect(update.status).toBeGreaterThanOrEqual(400);
      expect(errorText(update)).toContain('forbidden');
      expect((await friendRow(friend.id)).name).toBe(`Friend ${s}`);

      const add = await rawRpc(viewer.page, 'add_friends', {
        p_board: boardId,
        p_items: [{ name: `Viewer hack ${s}`, image_path: null, position: 1 }],
      });
      expect(add.status).toBeGreaterThanOrEqual(400);
      expect(errorText(add)).toContain('forbidden');

      // The owner sees the viewer membership in the people list and the use count.
      const viewerInvitation = (await invitationRows(boardId)).find((row) => row.label === `Viewers ${s}`);
      expect(viewerInvitation?.use_count).toBe(1);
      expect(await countRows('board_members', { board_id: boardId })).toBe(3);
    } finally {
      if (boardId) await cleanupBoardAndUser(boardId, ownerId).catch(() => undefined);
      await closeContexts(contexts);
    }
  });

  test('expired, revoked, and bogus links show the correct messages', async ({ browser }) => {
    test.setTimeout(90_000);
    const s = suffix();
    const contexts: BrowserContext[] = [];
    let boardId: string | null = null;
    let ownerId: string | null = null;

    try {
      const owner = await guest(browser, contexts, `Owner ${s}`);
      ownerId = owner.session.userId;
      const expiredGuest = await guest(browser, contexts, `Expired ${s}`);
      const revokedGuest = await guest(browser, contexts, `Revoked ${s}`);
      const bogusGuest = await guest(browser, contexts, `Bogus ${s}`);

      boardId = await createBoardViaRpc(owner.page, {
        name: `Error board ${s}`,
        title: `Error question ${s}`,
        displayName: `Owner ${s}`,
      });

      const expired = await createInvitationViaRpc(owner.page, boardId, { role: 'editor', label: 'expired' });
      const revoked = await createInvitationViaRpc(owner.page, boardId, { role: 'viewer', label: 'revoked' });
      await expireInvitation(expired.id);
      await revokeInvitationAsAdmin(revoked.id);

      await expectJoinError(
        expiredGuest.page,
        expired.token,
        `Late ${s}`,
        'This invitation link has expired. Ask the owner for a new one.',
      );
      await expectJoinError(
        revokedGuest.page,
        revoked.token,
        `Late ${s}`,
        'This invitation link was revoked by the board owner.',
      );
      await expectJoinError(
        bogusGuest.page,
        'this-token-does-not-exist-but-is-long-enough-000',
        `Late ${s}`,
        'This invitation link is not valid.',
      );

      expect(await countRows('board_members', { board_id: boardId })).toBe(1);
    } finally {
      if (boardId) await cleanupBoardAndUser(boardId, ownerId).catch(() => undefined);
      await closeContexts(contexts);
    }
  });

  test('revoke and remove people removes only that link’s members, and a member can leave', async ({ browser }) => {
    test.setTimeout(120_000);
    const s = suffix();
    const contexts: BrowserContext[] = [];
    let boardId: string | null = null;
    let ownerId: string | null = null;

    try {
      const owner = await guest(browser, contexts, `Owner ${s}`);
      ownerId = owner.session.userId;
      const groupGuest = await guest(browser, contexts, `Group ${s}`);
      const otherGuest = await guest(browser, contexts, `Other ${s}`);

      boardId = await createBoardViaRpc(owner.page, {
        name: `Remove board ${s}`,
        title: `Remove question ${s}`,
        displayName: `Owner ${s}`,
      });

      const groupInvite = await createInvitationViaRpc(owner.page, boardId, {
        role: 'editor',
        label: `Group ${s}`,
      });
      const otherInvite = await createInvitationViaRpc(owner.page, boardId, {
        role: 'viewer',
        label: `Other ${s}`,
      });

      await joinViaUi(groupGuest.page, groupInvite.token, `Group member ${s}`);
      await waitForBoardReady(groupGuest.page, `Remove question ${s}`);
      await joinViaUi(otherGuest.page, otherInvite.token, `Other member ${s}`);
      await waitForBoardReady(otherGuest.page, `Remove question ${s}`);
      expect(await countRows('board_members', { board_id: boardId })).toBe(3);

      await revokeViaUi(owner.page, `Group ${s}`, true);
      expect(await countRows('board_members', { board_id: boardId, user_id: groupGuest.session.userId })).toBe(0);
      expect(await countRows('board_members', { board_id: boardId, user_id: otherGuest.session.userId })).toBe(1);

      await groupGuest.page.goto(`/b/${boardId}`);
      await expectNoAccess(groupGuest.page);

      await otherGuest.page.reload();
      await waitForBoardReady(otherGuest.page, `Remove question ${s}`);

      const settings = await openSettingsDialog(otherGuest.page);
      await settings.getByRole('button', { name: 'Leave board' }).click();
      const confirm = otherGuest.page.getByRole('dialog', { name: 'Leave this board?' });
      await expect(confirm).toBeVisible();
      await confirm.getByRole('button', { name: 'Leave board' }).click();
      await otherGuest.page.waitForURL(/\/boards(?:\/)?$/);

      await otherGuest.page.goto(`/b/${boardId}`);
      await expectNoAccess(otherGuest.page);
      expect(await countRows('board_members', { board_id: boardId })).toBe(1);

      const removed = (await invitationRows(boardId)).find((row) => row.label === `Group ${s}`);
      expect(removed?.use_count).toBe(1);
    } finally {
      if (boardId) await cleanupBoardAndUser(boardId, ownerId).catch(() => undefined);
      await closeContexts(contexts);
    }
  });

  test('default TTL, per-link expiry, max_uses bounds, 25-link cap, and token hashing', async ({ browser }) => {
    test.setTimeout(120_000);
    const s = suffix();
    const contexts: BrowserContext[] = [];
    let boardId: string | null = null;
    let ownerId: string | null = null;

    try {
      const owner = await guest(browser, contexts, `Owner ${s}`);
      ownerId = owner.session.userId;
      boardId = await createBoardViaRpc(owner.page, {
        name: `Policy board ${s}`,
        title: `Policy question ${s}`,
        displayName: `Owner ${s}`,
      });

      const defaultInvite = await createInvitationViaRpc(owner.page, boardId, { role: 'viewer' });
      const defaultHours = (new Date(defaultInvite.expires_at).getTime() - Date.now()) / 3_600_000;
      expect(defaultHours).toBeGreaterThan(71);
      expect(defaultHours).toBeLessThan(73);

      const shortInvite = await createInvitationViaRpc(owner.page, boardId, { role: 'editor', hours: 24 });
      const shortHours = (new Date(shortInvite.expires_at).getTime() - Date.now()) / 3_600_000;
      expect(shortHours).toBeGreaterThan(23);
      expect(shortHours).toBeLessThan(25);

      const zero = await rawRpc(owner.page, 'create_invitation', {
        p_board: boardId,
        p_role: 'viewer',
        p_expires_hours: 72,
        p_max_uses: 0,
      });
      expect(zero.ok).toBe(false);
      expect(errorText(zero)).toContain('invalid_max_uses');

      const tooManyUses = await rawRpc(owner.page, 'create_invitation', {
        p_board: boardId,
        p_role: 'viewer',
        p_expires_hours: 72,
        p_max_uses: 101,
      });
      expect(tooManyUses.ok).toBe(false);
      expect(errorText(tooManyUses)).toContain('invalid_max_uses');

      // Two active invitations exist (default + 24h); fill the remaining 23 slots.
      for (let i = 0; i < 23; i += 1) {
        await createInvitationViaRpc(owner.page, boardId, {
          role: 'viewer',
          hours: 72,
          label: `fill ${i} ${s}`,
        });
      }
      expect(await invitationRows(boardId)).toHaveLength(25);

      const limit = await rawRpc(owner.page, 'create_invitation', {
        p_board: boardId,
        p_role: 'viewer',
        p_expires_hours: 72,
      });
      expect(limit.ok).toBe(false);
      expect(errorText(limit)).toContain('too_many_invitations');

      const row = await invitationRow(defaultInvite.id);
      expect(row.token_hash).toBe(tokenHash(defaultInvite.token));
      expect(row.token_hash).not.toBe(defaultInvite.token);
      expect(JSON.stringify(row)).not.toContain(defaultInvite.token);

      const exposed = await rawSelect(owner.page, 'mutation_log');
      if (exposed.ok) {
        const data = exposed.json as unknown;
        expect(Array.isArray(data) ? data : []).toEqual([]);
      }
    } finally {
      if (boardId) await cleanupBoardAndUser(boardId, ownerId).catch(() => undefined);
      await closeContexts(contexts);
    }
  });

  test('a one-use link admits exactly one of two concurrent redeems and then shows exhausted', async ({ browser }) => {
    test.setTimeout(90_000);
    const s = suffix();
    const contexts: BrowserContext[] = [];
    let boardId: string | null = null;
    let ownerId: string | null = null;

    try {
      const owner = await guest(browser, contexts, `Owner ${s}`);
      ownerId = owner.session.userId;
      const first = await guest(browser, contexts, `First ${s}`);
      const second = await guest(browser, contexts, `Second ${s}`);
      const third = await guest(browser, contexts, `Third ${s}`);

      boardId = await createBoardViaRpc(owner.page, {
        name: `One use ${s}`,
        title: `One use question ${s}`,
        displayName: `Owner ${s}`,
      });
      const invite = await createInvitationViaRpc(owner.page, boardId, {
        role: 'viewer',
        maxUses: 1,
      });

      const [a, b] = await Promise.all([
        rawRedeem(first.page, invite.token, `First ${s}`),
        rawRedeem(second.page, invite.token, `Second ${s}`),
      ]);

      const successes = [a, b].filter((result) => result.ok);
      const failures = [a, b].filter((result) => !result.ok);
      expect(successes).toHaveLength(1);
      expect(failures).toHaveLength(1);
      expect(errorText(failures[0])).toContain('invitation_exhausted');

      expect((await invitationRow(invite.id)).use_count).toBe(1);
      expect(await countRows('board_members', { board_id: boardId })).toBe(2);

      await expectJoinError(
        third.page,
        invite.token,
        `Third ${s}`,
        'This invitation link has reached its join limit. Ask the owner for a new one.',
      );
      expect((await invitationRow(invite.id)).use_count).toBe(1);
    } finally {
      if (boardId) await cleanupBoardAndUser(boardId, ownerId).catch(() => undefined);
      await closeContexts(contexts);
    }
  });

  test('a committed revoke or expiry blocks later redeems, including a revoke racing a redeem', async ({ browser }) => {
    test.setTimeout(120_000);
    const s = suffix();
    const contexts: BrowserContext[] = [];
    let boardId: string | null = null;
    let ownerId: string | null = null;

    try {
      const owner = await guest(browser, contexts, `Owner ${s}`);
      ownerId = owner.session.userId;
      const lateA = await guest(browser, contexts, `Late A ${s}`);
      const lateB = await guest(browser, contexts, `Late B ${s}`);
      const lateC = await guest(browser, contexts, `Late C ${s}`);
      const racer = await guest(browser, contexts, `Racer ${s}`);

      boardId = await createBoardViaRpc(owner.page, {
        name: `Lock board ${s}`,
        title: `Lock question ${s}`,
        displayName: `Owner ${s}`,
      });

      const revoked = await createInvitationViaRpc(owner.page, boardId, { role: 'editor' });
      await rawRpc(owner.page, 'revoke_invitation', { p_invitation: revoked.id, p_remove_members: false });

      const revokedResults = await Promise.all([
        rawRedeem(lateA.page, revoked.token, `Late A ${s}`),
        rawRedeem(lateB.page, revoked.token, `Late B ${s}`),
        rawRedeem(lateC.page, revoked.token, `Late C ${s}`),
      ]);
      for (const result of revokedResults) {
        expect(result.ok).toBe(false);
        expect(errorText(result)).toContain('invitation_revoked');
      }
      expect(await countRows('board_members', { board_id: boardId })).toBe(1);

      const expired = await createInvitationViaRpc(owner.page, boardId, { role: 'viewer' });
      await expireInvitation(expired.id);
      const expiredResult = await rawRedeem(lateA.page, expired.token, `Expired ${s}`);
      expect(expiredResult.ok).toBe(false);
      expect(errorText(expiredResult)).toContain('invitation_expired');

      // Race a revoke against a redeem; either serial order is valid, but a
      // later redeem must always fail and use_count must never exceed one.
      const racing = await createInvitationViaRpc(owner.page, boardId, { role: 'editor' });
      const [revokeResult, raceResult] = await Promise.all([
        rawRpc(owner.page, 'revoke_invitation', { p_invitation: racing.id, p_remove_members: false }),
        rawRedeem(racer.page, racing.token, `Racer ${s}`),
      ]);
      expect(revokeResult.ok).toBe(true);
      if (raceResult.ok) {
        expect(await countRows('board_members', { board_id: boardId, user_id: racer.session.userId })).toBe(1);
      } else {
        expect(errorText(raceResult)).toContain('invitation_revoked');
      }

      const afterRace = await rawRedeem(lateB.page, racing.token, `After race ${s}`);
      expect(afterRace.ok).toBe(false);
      expect(errorText(afterRace)).toContain('invitation_revoked');
      expect((await invitationRow(racing.id)).use_count).toBeLessThanOrEqual(1);
    } finally {
      if (boardId) await cleanupBoardAndUser(boardId, ownerId).catch(() => undefined);
      await closeContexts(contexts);
    }
  });

  test('/join/<token> does not leak the token through Referer and loads only local resources', async ({ browser }) => {
    test.setTimeout(90_000);
    const s = suffix();
    const contexts: BrowserContext[] = [];
    let boardId: string | null = null;
    let ownerId: string | null = null;
    let server: Server | null = null;

    try {
      const owner = await guest(browser, contexts, `Owner ${s}`);
      ownerId = owner.session.userId;
      const joiner = await guest(browser, contexts, `Joiner ${s}`);
      boardId = await createBoardViaRpc(owner.page, {
        name: `Referrer board ${s}`,
        title: `Referrer question ${s}`,
        displayName: `Owner ${s}`,
      });
      const invite = await createInvitationViaRpc(owner.page, boardId, { role: 'viewer' });

      const received: Array<{ path: string; referer?: string }> = [];
      server = createServer((request, response) => {
        received.push({ path: request.url ?? '/', referer: request.headers.referer });
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end('ok');
      });
      await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Probe server did not bind a port');
      const probeUrl = `http://127.0.0.1:${address.port}/probe`;

      const requests: string[] = [];
      joiner.page.on('request', (request) => requests.push(request.url()));

      const response = await joiner.page.goto(`/join/${invite.token}`);
      const headers = response?.headers() ?? {};
      const metaPolicy = await joiner.page.locator('meta[name="referrer"]').getAttribute('content');
      expect(metaPolicy).toBe('no-referrer');
      if (headers['referrer-policy'] !== undefined) {
        expect(headers['referrer-policy']).toBe('no-referrer');
      }

      const arrived = new Promise<{ path: string; referer?: string }>((resolve) => {
        const interval = setInterval(() => {
          const hit = received.find((entry) => entry.path === '/probe');
          if (hit) {
            clearInterval(interval);
            resolve(hit);
          }
        }, 25);
      });
      await joiner.page.evaluate((url) => {
        window.location.href = url;
      }, probeUrl);
      const probe = await arrived;
      expect(probe.referer ?? '').not.toContain(invite.token);

      const external = requests
        .map((url) => new URL(url).hostname)
        .filter((host) => !['127.0.0.1', 'localhost', '::1', '::ffff:127.0.0.1'].includes(host));
      expect(external).toEqual([]);

      const tokenSubresources = requests.filter(
        (url) => url.includes(invite.token) && !url.endsWith(`/join/${invite.token}`),
      );
      expect(tokenSubresources).toEqual([]);
    } finally {
      if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
      if (boardId) await cleanupBoardAndUser(boardId, ownerId).catch(() => undefined);
      await closeContexts(contexts);
    }
  });
});

test.describe('permission boundaries', () => {
  test('viewer writes fail through every table and RPC path', async ({ browser }) => {
    test.setTimeout(90_000);
    const s = suffix();
    const contexts: BrowserContext[] = [];
    let boardId: string | null = null;
    let ownerId: string | null = null;

    try {
      const owner = await guest(browser, contexts, `Owner ${s}`);
      ownerId = owner.session.userId;
      const viewer = await guest(browser, contexts, `Viewer ${s}`);

      boardId = await createBoardViaRpc(owner.page, {
        name: `Viewer board ${s}`,
        title: `Viewer question ${s}`,
        displayName: `Owner ${s}`,
      });
      await addFriendViaRpc(owner.page, boardId, `Viewer friend ${s}`);
      const invite = await createInvitationViaRpc(owner.page, boardId, { role: 'viewer' });
      const joined = await rawRedeem(viewer.page, invite.token, `Viewer ${s}`);
      expect(joined.ok).toBe(true);
      await viewer.page.goto(`/b/${boardId}`);
      await waitForBoardReady(viewer.page, `Viewer question ${s}`);

      const friend = (await selectRows<{ id: string; name: string }>('friends', { board_id: boardId }))[0];
      const tiers = await tierRows(boardId);
      const tier = tiers[0];

      const patchFriend = await rawRpc(viewer.page, 'add_friends', {
        p_board: boardId,
        p_items: [{ name: `Viewer inserted ${s}`, image_path: null, position: 1 }],
      });
      expect(patchFriend.status).toBeGreaterThanOrEqual(400);
      expect(errorText(patchFriend)).toContain('forbidden');

      const patchBoard = await appRequest(viewer.page, `/rest/v1/boards?id=eq.${boardId}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({ name: 'viewer rename' }),
      });
      expect(patchBoard.ok === false || (Array.isArray(patchBoard.json) && patchBoard.json.length === 0)).toBe(true);
      expect((await boardRow(boardId))?.name).toBe(`Viewer board ${s}`);

      const patchTier = await appRequest(viewer.page, `/rest/v1/tiers?id=eq.${tier.id}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({ name: 'viewer tier' }),
      });
      expect(patchTier.ok === false || (Array.isArray(patchTier.json) && patchTier.json.length === 0)).toBe(true);
      expect((await tierRows(boardId)).find((row) => row.id === tier.id)?.name).toBe(tier.name);

      const layout = await rawRpc(viewer.page, 'apply_friend_layout', {
        p_board: boardId,
        p_moves: [{ id: friend.id, tier_id: tier.id, position: 5 }],
        p_action: 'layout_applied',
        p_meta: {},
      });
      expect(layout.status).toBeGreaterThanOrEqual(400);
      expect(errorText(layout)).toContain('forbidden');
      expect((await friendRow(friend.id)).tier_id).toBeNull();

      const reorder = await rawRpc(viewer.page, 'reorder_tiers', {
        p_board: boardId,
        p_order: tiers.map((row) => row.id),
        p_expected_order: tiers.map((row) => row.id),
        p_request_id: null,
      });
      expect(reorder.status).toBeGreaterThanOrEqual(400);
      expect(errorText(reorder)).toContain('forbidden');

      const create = await rawRpc(viewer.page, 'create_invitation', {
        p_board: boardId,
        p_role: 'viewer',
        p_expires_hours: 72,
      });
      expect(create.status).toBeGreaterThanOrEqual(400);
      expect(errorText(create)).toContain('forbidden');
      expect(await countRows('board_members', { board_id: boardId })).toBe(2);
    } finally {
      if (boardId) await cleanupBoardAndUser(boardId, ownerId).catch(() => undefined);
      await closeContexts(contexts);
    }
  });

  test('a stranger with only the board UUID cannot read the board, members, activity, or images', async ({ browser }) => {
    test.setTimeout(90_000);
    const s = suffix();
    const contexts: BrowserContext[] = [];
    let boardId: string | null = null;
    let ownerId: string | null = null;

    try {
      const owner = await guest(browser, contexts, `Owner ${s}`);
      ownerId = owner.session.userId;
      const stranger = await guest(browser, contexts, `Stranger ${s}`);

      boardId = await createBoardViaRpc(owner.page, {
        name: `Private board ${s}`,
        title: `Private question ${s}`,
        displayName: `Owner ${s}`,
      });
      const image = await createFriendWithImage(boardId, `Secret friend ${s}`, `secret-${s}.png`);

      await stranger.page.goto(`/b/${boardId}`);
      await expect(stranger.page.getByRole('heading', { name: 'No access to this board' })).toBeVisible();
      await expect(stranger.page.getByText('This board does not exist, or you have not joined it. Ask the owner for an invitation link.')).toBeVisible();

      for (const table of ['boards', 'tiers', 'friends', 'board_members', 'board_activity']) {
        const result = await rawSelect(stranger.page, table, `select=*&board_id=eq.${boardId}`);
        if (table === 'boards') {
          const direct = await rawSelect(stranger.page, table, `select=*&id=eq.${boardId}`);
          expect(direct.ok).toBe(true);
          expect(direct.json).toEqual([]);
        } else {
          expect(result.ok).toBe(true);
          expect(result.json).toEqual([]);
        }
      }

      const strangerSign = await signImage(stranger.page, image.imagePath);
      expect(strangerSign.ok).toBe(false);
      const ownerSign = await signImage(owner.page, image.imagePath);
      expect(ownerSign.ok).toBe(true);
      expect(strangerSign.text).not.toContain('signedURL');
    } finally {
      if (boardId) await cleanupBoardAndUser(boardId, ownerId).catch(() => undefined);
      await closeContexts(contexts);
    }
  });

  test('an editor cannot create or read invitations, delete the board, change roles, or write protected tables', async ({ browser }) => {
    test.setTimeout(90_000);
    const s = suffix();
    const contexts: BrowserContext[] = [];
    let boardId: string | null = null;
    let ownerId: string | null = null;

    try {
      const owner = await guest(browser, contexts, `Owner ${s}`);
      ownerId = owner.session.userId;
      const editor = await guest(browser, contexts, `Editor ${s}`);
      const outsider = await guest(browser, contexts, `Outsider ${s}`);

      boardId = await createBoardViaRpc(owner.page, {
        name: `Editor board ${s}`,
        title: `Editor question ${s}`,
        displayName: `Owner ${s}`,
      });
      const invite = await createInvitationViaRpc(owner.page, boardId, { role: 'editor', label: 'editor' });
      const joined = await rawRedeem(editor.page, invite.token, `Editor ${s}`);
      expect(joined.ok).toBe(true);
      await editor.page.goto(`/b/${boardId}`);
      await waitForBoardReady(editor.page, `Editor question ${s}`);

      const invitations = await rawSelect(editor.page, 'board_invitations', `select=*&board_id=eq.${boardId}`);
      expect(invitations.ok).toBe(true);
      expect(invitations.json).toEqual([]);

      const create = await rawRpc(editor.page, 'create_invitation', {
        p_board: boardId,
        p_role: 'viewer',
        p_expires_hours: 72,
      });
      expect(create.status).toBeGreaterThanOrEqual(400);
      expect(errorText(create)).toContain('forbidden');

      const revoke = await rawRpc(editor.page, 'revoke_invitation', { p_invitation: invite.id, p_remove_members: false });
      expect(revoke.status).toBeGreaterThanOrEqual(400);
      expect(errorText(revoke)).toContain('forbidden');

      const demote = await rawRpc(editor.page, 'set_member_role', {
        p_board: boardId,
        p_user: editor.session.userId,
        p_role: 'viewer',
      });
      expect(demote.status).toBeGreaterThanOrEqual(400);
      expect(errorText(demote)).toContain('forbidden');

      const transfer = await rawRpc(editor.page, 'transfer_ownership', {
        p_board: boardId,
        p_new_owner: outsider.session.userId,
      });
      expect(transfer.status).toBeGreaterThanOrEqual(400);
      expect(errorText(transfer)).toContain('forbidden');

      const deleteBoard = await appRequest(editor.page, `/rest/v1/boards?id=eq.${boardId}`, {
        method: 'DELETE',
        headers: { Prefer: 'return=representation' },
      });
      expect(deleteBoard.ok === false || (Array.isArray(deleteBoard.json) && deleteBoard.json.length === 0)).toBe(true);
      expect(await countRows('boards', { id: boardId })).toBe(1);

      const writeMember = await appRequest(editor.page, '/rest/v1/board_members', {
        method: 'POST',
        body: JSON.stringify({
          board_id: boardId,
          user_id: outsider.session.userId,
          role: 'editor',
          display_name: 'Hacked',
        }),
      });
      expect(writeMember.ok).toBe(false);

      const writeActivity = await appRequest(editor.page, '/rest/v1/board_activity', {
        method: 'POST',
        body: JSON.stringify({ board_id: boardId, action: 'hacked' }),
      });
      expect(writeActivity.ok).toBe(false);

      // Owner-only actions still work.
      const ownerInvite = await createInvitationViaRpc(owner.page, boardId, { role: 'viewer' });
      expect(ownerInvite.token.length).toBeGreaterThan(20);
      const setRole = await rawRpc(owner.page, 'set_member_role', {
        p_board: boardId,
        p_user: editor.session.userId,
        p_role: 'viewer',
      });
      expect(setRole.ok).toBe(true);
      expect(await countRows('board_members', { board_id: boardId, user_id: editor.session.userId, role: 'viewer' })).toBe(1);
    } finally {
      if (boardId) await cleanupBoardAndUser(boardId, ownerId).catch(() => undefined);
      await closeContexts(contexts);
    }
  });

  test('cross-board tier assignments and image paths are rejected', async ({ browser }) => {
    test.setTimeout(90_000);
    const s = suffix();
    const contexts: BrowserContext[] = [];
    let boardA: string | null = null;
    let boardB: string | null = null;
    let ownerAId: string | null = null;
    let ownerBId: string | null = null;

    try {
      const ownerA = await guest(browser, contexts, `Owner A ${s}`);
      ownerAId = ownerA.session.userId;
      const ownerB = await guest(browser, contexts, `Owner B ${s}`);
      ownerBId = ownerB.session.userId;

      boardA = await createBoardViaRpc(ownerA.page, {
        name: `Board A ${s}`,
        title: `Question A ${s}`,
        displayName: `Owner A ${s}`,
      });
      boardB = await createBoardViaRpc(ownerB.page, {
        name: `Board B ${s}`,
        title: `Question B ${s}`,
        displayName: `Owner B ${s}`,
      });
      await addFriendViaRpc(ownerA.page, boardA, `Cross friend ${s}`);
      const friend = (await selectRows<{ id: string }>('friends', { board_id: boardA }))[0];
      const tierB = (await tierRows(boardB))[0];

      const crossTier = await appRequest(ownerA.page, `/rest/v1/friends?id=eq.${friend.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ tier_id: tierB.id }),
      });
      expect(crossTier.ok).toBe(false);
      expect(errorText(crossTier)).toContain('tier_not_in_board');
      expect((await friendRow(friend.id)).tier_id).toBeNull();

      const crossImage = await appRequest(ownerA.page, `/rest/v1/friends?id=eq.${friend.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ image_path: `${boardB}/stolen.png` }),
      });
      expect(crossImage.ok).toBe(false);
      expect(errorText(crossImage)).toContain('image_not_in_board');
      expect((await friendRow(friend.id)).image_path).toBeNull();
    } finally {
      if (boardA) await cleanupBoardAndUser(boardA, ownerAId).catch(() => undefined);
      if (boardB) await cleanupBoardAndUser(boardB, ownerBId).catch(() => undefined);
      await closeContexts(contexts);
    }
  });

  test('a removed member loses access on refetch and cannot sign images', async ({ browser }) => {
    test.setTimeout(90_000);
    const s = suffix();
    const contexts: BrowserContext[] = [];
    let boardId: string | null = null;
    let ownerId: string | null = null;

    try {
      const owner = await guest(browser, contexts, `Owner ${s}`);
      ownerId = owner.session.userId;
      const member = await guest(browser, contexts, `Member ${s}`);

      boardId = await createBoardViaRpc(owner.page, {
        name: `Removal board ${s}`,
        title: `Removal question ${s}`,
        displayName: `Owner ${s}`,
      });
      const image = await createFriendWithImage(boardId, `Removal friend ${s}`, `removal-${s}.png`);
      const invite = await createInvitationViaRpc(owner.page, boardId, { role: 'viewer' });
      const joined = await rawRedeem(member.page, invite.token, `Member ${s}`);
      expect(joined.ok).toBe(true);
      await member.page.goto(`/b/${boardId}`);
      await waitForBoardReady(member.page, `Removal question ${s}`);

      expect((await signImage(member.page, image.imagePath)).ok).toBe(true);

      const removed = await rawRpc(owner.page, 'remove_member', {
        p_board: boardId,
        p_user: member.session.userId,
      });
      expect(removed.ok).toBe(true);
      expect(await countRows('board_members', { board_id: boardId, user_id: member.session.userId })).toBe(0);

      // Simulate the reconnect/refetch path an already-open board uses.
      await member.page.evaluate(() => window.dispatchEvent(new Event('online')));
      await expectNoAccess(member.page);

      await member.page.reload();
      await expect(member.page.getByRole('heading', { name: 'No access to this board' })).toBeVisible();
      expect((await rawSelect(member.page, 'boards', `select=*&id=eq.${boardId}`)).json).toEqual([]);

      const runtime = localRuntime();
      const sign = await signImageWithToken(runtime.apiUrl, runtime.anonKey, member.session.accessToken, image.imagePath);
      expect(sign.ok).toBe(false);
    } finally {
      if (boardId) await cleanupBoardAndUser(boardId, ownerId).catch(() => undefined);
      await closeContexts(contexts);
    }
  });
});

test.describe('ownership', () => {
  test('ownership transfers atomically to an existing member and owner deletion is blocked until transfer', async ({ browser }) => {
    test.setTimeout(150_000);
    const s = suffix();
    const contexts: BrowserContext[] = [];
    let boardId: string | null = null;
    let doomedBoard: string | null = null;
    let targetId: string | null = null;
    let doomedTargetId: string | null = null;

    try {
      const owner = await guest(browser, contexts, `Owner ${s}`);
      const target = await guest(browser, contexts, `Target ${s}`);
      targetId = target.session.userId;
      const outsider = await guest(browser, contexts, `Outsider ${s}`);
      const doomed = await guest(browser, contexts, `Doomed ${s}`);
      const doomedTarget = await guest(browser, contexts, `Doomed target ${s}`);
      doomedTargetId = doomedTarget.session.userId;

      boardId = await createBoardViaRpc(owner.page, {
        name: `Ownership board ${s}`,
        title: `Ownership question ${s}`,
        displayName: `Owner ${s}`,
      });
      const invite = await createInvitationViaRpc(owner.page, boardId, { role: 'editor' });
      expect((await rawRedeem(target.page, invite.token, `Target ${s}`)).ok).toBe(true);
      await target.page.goto(`/b/${boardId}`);
      await waitForBoardReady(target.page, `Ownership question ${s}`);
      await owner.page.reload();
      await waitForBoardReady(owner.page, `Ownership question ${s}`);

      const nonOwner = await rawRpc(target.page, 'transfer_ownership', {
        p_board: boardId,
        p_new_owner: outsider.session.userId,
      });
      expect(nonOwner.status).toBeGreaterThanOrEqual(400);
      expect(errorText(nonOwner)).toContain('forbidden');

      const nonMember = await rawRpc(owner.page, 'transfer_ownership', {
        p_board: boardId,
        p_new_owner: outsider.session.userId,
      });
      expect(nonMember.status).toBeGreaterThanOrEqual(400);
      expect(errorText(nonMember)).toContain('target_not_member');

      const settings = await openSettingsDialog(owner.page);
      await settings.getByRole('button', { name: `Transfer ownership to Target ${s}` }).click();
      const confirm = owner.page.getByRole('dialog', { name: `Make Target ${s} the owner?` });
      await expect(confirm).toBeVisible();
      await confirm.getByRole('button', { name: 'Transfer ownership' }).click();
      await expect(owner.page.getByText('Ownership transferred.', { exact: true })).toBeVisible();
      await settings.getByRole('button', { name: 'Close' }).click();

      const board = await boardRow(boardId);
      expect(board?.owner_id).toBe(targetId);
      expect(await countRows('board_members', { board_id: boardId, role: 'owner' })).toBe(1);
      expect(await countRows('board_members', { board_id: boardId, user_id: targetId, role: 'owner' })).toBe(1);
      expect(await countRows('board_members', { board_id: boardId, user_id: owner.session.userId, role: 'editor' })).toBe(1);
      expect(
        await countRows('board_activity', { board_id: boardId, action: 'ownership_transferred' }),
      ).toBe(1);

      await owner.page.reload();
      await waitForBoardReady(owner.page, `Ownership question ${s}`);
      const oldOwnerSettings = await openSettingsDialog(owner.page);
      await expect(oldOwnerSettings.getByRole('button', { name: 'Delete this board' })).toHaveCount(0);
      await expect(oldOwnerSettings.getByRole('button', { name: 'Leave board' })).toBeVisible();
      await oldOwnerSettings.getByRole('button', { name: 'Close' }).click();

      await target.page.reload();
      await waitForBoardReady(target.page, `Ownership question ${s}`);
      const newOwnerSettings = await openSettingsDialog(target.page);
      await expect(newOwnerSettings.getByRole('button', { name: 'Delete this board' })).toBeVisible();
      await newOwnerSettings.getByRole('button', { name: 'Close' }).click();

      // Account deletion: an owner with a board is RESTRICTed, then allowed after transfer.
      doomedBoard = await createBoardViaRpc(doomed.page, {
        name: `Doomed board ${s}`,
        title: `Doomed question ${s}`,
        displayName: `Doomed ${s}`,
      });
      const doomedInvite = await createInvitationViaRpc(doomed.page, doomedBoard, { role: 'editor' });
      expect((await rawRedeem(doomedTarget.page, doomedInvite.token, `Doomed target ${s}`)).ok).toBe(true);

      await expect(deleteUser(doomed.session.userId)).rejects.toThrow();
      expect(await countRows('boards', { id: doomedBoard })).toBe(1);

      expect(
        (await rawRpc(doomed.page, 'transfer_ownership', {
          p_board: doomedBoard,
          p_new_owner: doomedTargetId,
        })).ok,
      ).toBe(true);
      await deleteUser(doomed.session.userId);
      expect(await countRows('boards', { id: doomedBoard })).toBe(1);
      expect((await boardRow(doomedBoard))?.owner_id).toBe(doomedTargetId);
    } finally {
      if (boardId) await cleanupBoardAndUser(boardId, targetId).catch(() => undefined);
      if (doomedBoard) await cleanupBoardAndUser(doomedBoard, doomedTargetId).catch(() => undefined);
      await closeContexts(contexts);
    }
  });
});

test.describe('presence privacy', () => {
  test('members see each other’s board display name and row changes, while outsiders cannot join presence', async ({ browser }) => {
    test.setTimeout(150_000);
    const s = suffix();
    const contexts: BrowserContext[] = [];
    let boardA: string | null = null;
    let boardB: string | null = null;
    let ownerAId: string | null = null;
    let ownerBId: string | null = null;

    try {
      const ownerA = await guest(browser, contexts, `Owner A ${s}`);
      ownerAId = ownerA.session.userId;
      const ownerB = await guest(browser, contexts, `Owner B ${s}`);
      ownerBId = ownerB.session.userId;
      const editor = await guest(browser, contexts, `Global Editor ${s}`);
      const outsider = await guest(browser, contexts, `Outsider ${s}`);
      const boardName = `Board name ${s}`;
      const globalName = `Global Editor ${s}`;

      boardA = await createBoardViaRpc(ownerA.page, {
        name: `Presence board A ${s}`,
        title: `Presence question A ${s}`,
        displayName: `Owner A ${s}`,
      });
      boardB = await createBoardViaRpc(ownerB.page, {
        name: `Presence board B ${s}`,
        title: `Presence question B ${s}`,
        displayName: `Owner B ${s}`,
      });

      const invite = await createInvitationViaRpc(ownerA.page, boardA, { role: 'editor' });
      expect((await rawRedeem(editor.page, invite.token, boardName)).ok).toBe(true);
      await editor.page.goto(`/b/${boardA}`);
      await waitForBoardReady(editor.page, `Presence question A ${s}`);
      await ownerA.page.reload();
      await waitForBoardReady(ownerA.page, `Presence question A ${s}`);

      const presenceStack = ownerA.page.locator('[aria-label*="people viewing"]').first();
      await expect(presenceStack).toBeVisible({ timeout: 20_000 });
      await expect
        .poll(async () => (await presenceStack.getAttribute('title')) ?? '', {
          message: 'waiting for both members to appear in presence',
          timeout: 20_000,
        })
        .toContain(boardName);
      const presenceTitle = (await presenceStack.getAttribute('title')) ?? '';
      expect(presenceTitle).toContain(boardName);
      expect(presenceTitle).not.toContain(globalName);
      await expect(presenceStack).toHaveAttribute('aria-label', /2 people viewing/);

      const friendName = `Live friend ${s}`;
      await addFriendWithoutPhotoViaUi(editor.page, friendName);
      await expect(unrankedCard(ownerA.page, friendName)).toBeVisible({ timeout: 15_000 });

      const ownerProbe = await probeBoardPresence({
        boardId: boardA,
        accessToken: ownerA.session.accessToken,
        userId: ownerA.session.userId,
        track: false,
      });
      expect(ownerProbe.subscribed, `owner presence probe ended ${ownerProbe.status}`).toBe(true);

      const outsiderProbe = await probeBoardPresence({
        boardId: boardA,
        accessToken: outsider.session.accessToken,
        userId: outsider.session.userId,
        name: `Mallory ${s}`,
      });
      expect(outsiderProbe.subscribed).toBe(false);
      expect(outsiderProbe.presence).toEqual([]);

      const otherBoardProbe = await probeBoardPresence({
        boardId: boardA,
        accessToken: ownerB.session.accessToken,
        userId: ownerB.session.userId,
        name: `Other board ${s}`,
      });
      expect(otherBoardProbe.subscribed).toBe(false);
      expect(otherBoardProbe.presence).toEqual([]);

      const ownBoardProbe = await probeBoardPresence({
        boardId: boardB,
        accessToken: ownerB.session.accessToken,
        userId: ownerB.session.userId,
        name: `Other board ${s}`,
      });
      expect(ownBoardProbe.subscribed).toBe(true);
      expect(ownBoardProbe.trackResult).toBe('ok');

      const removed = await rawRpc(ownerA.page, 'remove_member', {
        p_board: boardA,
        p_user: editor.session.userId,
      });
      expect(removed.ok).toBe(true);
      const removedProbe = await probeBoardPresence({
        boardId: boardA,
        accessToken: editor.session.accessToken,
        userId: editor.session.userId,
        name: boardName,
      });
      expect(removedProbe.subscribed).toBe(false);
      expect(removedProbe.presence).toEqual([]);

      await editor.page.reload();
      await expectNoAccess(editor.page);
    } finally {
      if (boardA) await cleanupBoardAndUser(boardA, ownerAId).catch(() => undefined);
      if (boardB) await cleanupBoardAndUser(boardB, ownerBId).catch(() => undefined);
      await closeContexts(contexts);
    }
  });
});
