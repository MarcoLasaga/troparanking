import { expect, test } from '@playwright/test';
import { admin } from './support/admin';
import { isDeployedMode, rpc, waitForBoardReady } from './support';
import {
  appUpdateBoard,
  appUpdateFriend,
  applyLayoutAs,
  dragCardOnto,
  dragCardToTier,
  expectCardInTier,
  expectEventually,
  getBoardAs,
  getFriendsAs,
  getTiersAs,
  moveFriendAs,
  nextRequestFailure,
  openEditorPair,
  openFriendDialog,
  openTierDialog,
  patchBoardAs,
  patchTierAs,
  reloadPair,
  reorderTiersAs,
  settleOfflineAttempt,
  toolbar,
  waitForSaveState,
  type ConcurrencyFriend,
  type ConcurrencyTier,
  type EditorPair,
} from './support/concurrency';

/**
 * Board concurrency (D7 = A).
 *
 * Two independent browser contexts share one board on the real local Supabase
 * stack. There are no mocked endpoints: races use the real versioned PATCH/RPC
 * calls, and the UI assertions exercise BoardContext's real save/conflict path.
 *
 * Offline windows are used to hold one client on a known stale version while
 * the other commits. Chromium makes failed fetches deterministic, and the
 * client's own retry then reaches the server with the stale precondition.
 */
test.describe('board concurrency', () => {
  test.skip(isDeployedMode(), 'This spec needs the local Supabase stack and its service-role fixtures.');
  test.setTimeout(150_000);

  async function addFriends(
    pair: EditorPair,
    entries: Array<{ name: string; position: number }>,
  ): Promise<ConcurrencyFriend[]> {
    await rpc(pair.owner.page, 'add_friends', {
      p_board: pair.boardId,
      p_items: entries.map((entry) => ({
        name: entry.name,
        image_path: null,
        position: entry.position,
      })),
    });
    const rows = await getFriendsAs(pair.owner.page, pair.boardId);
    return entries.map((entry) => {
      const row = rows.find((candidate) => candidate.name === entry.name);
      if (!row) throw new Error(`friend "${entry.name}" was not created`);
      return row;
    });
  }

  async function tierNamed(pair: EditorPair, name: string): Promise<ConcurrencyTier> {
    const tiers = await getTiersAs(pair.owner.page, pair.boardId);
    const tier = tiers.find((candidate) => candidate.name === name);
    if (!tier) throw new Error(`tier ${name} is missing`);
    return tier;
  }

  async function friendNamed(pair: EditorPair, name: string): Promise<ConcurrencyFriend> {
    const friends = await getFriendsAs(pair.owner.page, pair.boardId);
    const friend = friends.find((candidate) => candidate.name === name);
    if (!friend) throw new Error(`friend ${name} is missing`);
    return friend;
  }

  test('a stale friend save is rejected and the editor can load the newer row', async ({ browser }) => {
    const pair = await openEditorPair(browser, 'stale friend');
    try {
      const name = `Shared ${pair.suffix}`;
      await addFriends(pair, [{ name, position: 1000 }]);
      await reloadPair(pair);
      await expectCardInTier(pair.owner.page, name, null);
      await expectCardInTier(pair.editor.page, name, null);

      const ownerDialog = await openFriendDialog(pair.owner.page, name);
      const editorDialog = await openFriendDialog(pair.editor.page, name);

      const ownerName = `Owner edit ${pair.suffix}`;
      const editorName = `Editor edit ${pair.suffix}`;
      await editorDialog.getByLabel('Name', { exact: true }).fill(editorName);
      await ownerDialog.getByLabel('Name', { exact: true }).fill(ownerName);
      await ownerDialog.getByRole('button', { name: 'Save changes' }).click();
      await expect(ownerDialog).toBeHidden();

      // The editor's dialog still holds the version it opened; the realtime row
      // update makes that visible before the rejected save.
      await expect(editorDialog.getByRole('alert')).toContainText(/Someone else edited this friend/);
      await editorDialog.getByRole('button', { name: 'Save changes' }).click();
      await expect(
        pair.editor.page.getByText(
          'Someone else changed this friend while you were editing. Reopen it to see the latest version.',
        ),
      ).toBeVisible();

      // The conflict handler reloads the bundle, so "Load their version" shows
      // the winner's value, not the editor's rejected draft.
      await editorDialog.getByRole('button', { name: 'Load their version' }).click();
      await expect(editorDialog.getByLabel('Name', { exact: true })).toHaveValue(ownerName);
      await editorDialog.getByRole('button', { name: 'Cancel' }).click();

      const stored = await friendNamed(pair, ownerName);
      expect(stored.name).toBe(ownerName);
      await expectCardInTier(pair.editor.page, ownerName, null);
      await expectCardInTier(pair.owner.page, ownerName, null);
    } finally {
      await pair.close();
    }
  });

  test('stale title and subtitle saves are rejected; the newer metadata survives reload', async ({ browser }) => {
    const pair = await openEditorPair(browser, 'stale metadata');
    try {
      const before = await getBoardAs(pair.editor.page, pair.boardId);
      const ownerTitle = `Owner title ${pair.suffix}`;
      const ownerSubtitle = `Owner subtitle ${pair.suffix}`;
      const editorTitle = `Editor title ${pair.suffix}`;

      await pair.editor.page.getByRole('button', { name: 'Edit comparison title' }).click();
      const titleInput = pair.editor.page.getByLabel('comparison title');
      await titleInput.fill(editorTitle);

      // Freeze the editor on the version it read, let the owner commit, then
      // send the editor's stale write. The first offline attempt fails; the
      // client retry reaches the server with the old expected version.
      await pair.editor.context.setOffline(true);
      await patchBoardAs(
        pair.owner.page,
        pair.boardId,
        { title: ownerTitle, description: ownerSubtitle },
        before.version,
      );
      const failed = nextRequestFailure(pair.editor.page, '/rest/v1/boards?', 'PATCH');
      await titleInput.press('Enter');
      await settleOfflineAttempt(pair.editor.page, failed);
      await pair.editor.context.setOffline(false);

      await expect(
        pair.editor.page.getByText(/Someone else changed this board while you were editing/),
      ).toBeVisible({ timeout: 20_000 });

      const after = await getBoardAs(pair.owner.page, pair.boardId);
      expect(after.title).toBe(ownerTitle);
      expect(after.description).toBe(ownerSubtitle);
      expect(after.version).toBe(before.version + 1);

      await pair.editor.page.reload();
      await waitForBoardReady(pair.editor.page, ownerTitle);
      await expect(pair.editor.page.locator('h1')).toContainText(ownerTitle);
      await expect(pair.editor.page.getByRole('button', { name: 'Edit subtitle' })).toContainText(
        ownerSubtitle,
      );
    } finally {
      await pair.close();
    }
  });

  test('two editors moving different cards keep both moves', async ({ browser }) => {
    const pair = await openEditorPair(browser, 'independent moves');
    try {
      const first = `First ${pair.suffix}`;
      const second = `Second ${pair.suffix}`;
      await addFriends(pair, [
        { name: first, position: 1000 },
        { name: second, position: 2000 },
      ]);
      await reloadPair(pair);

      await dragCardToTier(pair.owner.page, first, 'S');
      await expectCardInTier(pair.owner.page, first, 'S');
      await waitForSaveState(pair.owner.page, 'saved');

      await dragCardToTier(pair.editor.page, second, 'A');
      await expectCardInTier(pair.editor.page, second, 'A');
      await waitForSaveState(pair.editor.page, 'saved');

      // Both independent row updates are on the server; neither client
      // overwrote the other (moves are last-writer-wins per card, not per board).
      const stored = await expectEventually(
        () => getFriendsAs(pair.owner.page, pair.boardId),
        (rows) =>
          rows.find((row) => row.name === first)?.tier_id !== null &&
          rows.find((row) => row.name === second)?.tier_id !== null,
        'both card moves reached the server',
      );
      const firstRow = stored.find((row) => row.name === first);
      const secondRow = stored.find((row) => row.name === second);
      const s = await tierNamed(pair, 'S');
      const a = await tierNamed(pair, 'A');
      expect(firstRow?.tier_id).toBe(s.id);
      expect(secondRow?.tier_id).toBe(a.id);

      await reloadPair(pair);
      await expectCardInTier(pair.owner.page, first, 'S');
      await expectCardInTier(pair.owner.page, second, 'A');
      await expectCardInTier(pair.editor.page, first, 'S');
      await expectCardInTier(pair.editor.page, second, 'A');
    } finally {
      await pair.close();
    }
  });

  test('a failed offline move followed by a remote move does not restore the stale card', async ({ browser }) => {
    const pair = await openEditorPair(browser, 'offline move');
    try {
      const name = `Offline ${pair.suffix}`;
      const [friend] = await addFriends(pair, [{ name, position: 1000 }]);
      const s = await tierNamed(pair, 'S');
      await applyLayoutAs(pair.owner.page, pair.boardId, [
        { id: friend.id, tier_id: s.id, position: 1024 },
      ]);
      await reloadPair(pair);
      await expectCardInTier(pair.editor.page, name, 'S');

      await pair.editor.context.setOffline(true);
      await dragCardToTier(pair.editor.page, name, 'A');
      // The optimistic move rolls back after the retries are exhausted.
      await waitForSaveState(pair.editor.page, 'error', 30_000);
      await expectCardInTier(pair.editor.page, name, 'S');

      // The other client ranked the same card while the editor was offline.
      await dragCardToTier(pair.owner.page, name, 'D');
      await expectCardInTier(pair.owner.page, name, 'D');
      await waitForSaveState(pair.owner.page, 'saved');

      // Reconnecting resyncs to the server row: the stale rollback must not
      // win over the confirmed remote move.
      await pair.editor.context.setOffline(false);
      await expectCardInTier(pair.editor.page, name, 'D', 30_000);
      // The transient "Not saved" indicator is cleared by the code lane's D2
      // resync fix, not by this branch; the confirmed row is what matters here.

      const stored = await friendNamed(pair, name);
      const d = await tierNamed(pair, 'D');
      expect(stored.tier_id).toBe(d.id);

      await reloadPair(pair);
      await expectCardInTier(pair.owner.page, name, 'D');
      await expectCardInTier(pair.editor.page, name, 'D');
    } finally {
      await pair.close();
    }
  });

  test('a move concurrent with auto-respacing preserves both intents', async ({ browser }) => {
    const pair = await openEditorPair(browser, 'respace');
    try {
      const one = `Respace one ${pair.suffix}`;
      const two = `Respace two ${pair.suffix}`;
      const three = `Respace three ${pair.suffix}`;
      const mover = `Respace mover ${pair.suffix}`;
      const rows = await addFriends(pair, [
        { name: one, position: 1000 },
        { name: two, position: 2000 },
        { name: three, position: 3000 },
        { name: mover, position: 4000 },
      ]);
      const byName = new Map(rows.map((row) => [row.name, row]));
      const s = await tierNamed(pair, 'S');

      // A very tight gap makes the client call respace_tier before inserting
      // the mover between the first and second cards.
      await applyLayoutAs(pair.owner.page, pair.boardId, [
        { id: byName.get(one)!.id, tier_id: s.id, position: 1 },
        { id: byName.get(two)!.id, tier_id: s.id, position: 1.0001 },
        { id: byName.get(three)!.id, tier_id: s.id, position: 1.0002 },
        { id: byName.get(mover)!.id, tier_id: null, position: 10_000 },
      ]);
      await reloadPair(pair);
      await expectCardInTier(pair.editor.page, mover, null);

      const respace = pair.editor.page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' && response.url().includes('/rpc/respace_tier'),
      );

      // Concurrently: the editor inserts into the tight gap (auto-respace),
      // the owner moves the third card out of that same container. Whichever
      // lock order the server picks, neither intent may be erased.
      const drag = dragCardOnto(pair.editor.page, mover, two, 'before');
      const remoteMove = moveFriendAs(pair.owner.page, byName.get(three)!.id, null, 20_000);
      await Promise.all([drag, remoteMove]);

      // The request is what proves the client exercised the locked RPC rather
      // than a stale client-side rewrite.
      await respace;

      const stored = await expectEventually(
        () => getFriendsAs(pair.owner.page, pair.boardId),
        (friends) =>
          friends.find((row) => row.name === mover)?.tier_id !== null &&
          friends.find((row) => row.name === three)?.tier_id === null,
        'the concurrent move and insert both reached the server',
      );
      const inS = stored
        .filter((row) => row.tier_id === s.id)
        .sort((a, b) => a.position - b.position);
      expect(inS.map((row) => row.name)).toEqual([one, mover, two]);
      expect(Math.abs((inS[1]?.position ?? 0) - (inS[0]?.position ?? 0))).toBeGreaterThan(0.0005);
      expect(Math.abs((inS[2]?.position ?? 0) - (inS[1]?.position ?? 0))).toBeGreaterThan(0.0005);

      const movedOut = stored.find((row) => row.name === three);
      expect(movedOut?.position).toBe(20_000);
      await waitForSaveState(pair.editor.page, 'saved');

      await reloadPair(pair);
      await expectCardInTier(pair.editor.page, mover, 'S');
      await expectCardInTier(pair.editor.page, three, null);
    } finally {
      await pair.close();
    }
  });

  test('a tier reorder with a stale precondition is rejected and surfaced', async ({ browser }) => {
    const pair = await openEditorPair(browser, 'stale reorder');
    try {
      const baseline = (await getTiersAs(pair.owner.page, pair.boardId)).map((tier) => tier.id);
      const dialog = await openTierDialog(pair.editor.page, 'B');

      // Hold the editor's precondition while the owner reorders, then let the
      // client retry reach the server with the stale expected order.
      await pair.editor.context.setOffline(true);
      const reversed = [...baseline].reverse();
      await reorderTiersAs(pair.owner.page, pair.boardId, reversed, baseline);
      const failed = nextRequestFailure(pair.editor.page, '/rpc/reorder_tiers', 'POST');
      await dialog.getByRole('button', { name: 'Move up' }).click();
      await settleOfflineAttempt(pair.editor.page, failed);
      await pair.editor.context.setOffline(false);

      await expect(
        pair.editor.page.getByText('Someone else reordered the tiers. Refresh and try again.'),
      ).toBeVisible({ timeout: 20_000 });

      const stored = await getTiersAs(pair.owner.page, pair.boardId);
      expect(stored.map((tier) => tier.id)).toEqual(reversed);

      // The successful reload puts the winner's order back in the UI.
      await expect
        .poll(
          async () =>
            pair.editor.page
              .locator('main section[aria-label*=" tier "]')
              .first()
              .getAttribute('aria-label'),
          { message: 'waiting for the editor to render the owner order' },
        )
        .toMatch(/^F tier /);
      await dialog.getByRole('button', { name: 'Close' }).click();

      // A direct reorder based on the pre-race order is rejected too, and the
      // stored positions are unchanged.
      let error = '';
      try {
        await reorderTiersAs(pair.editor.page, pair.boardId, baseline, baseline);
      } catch (e) {
        error = String(e);
      }
      expect(error).toContain('tier_order_conflict');
      expect((await getTiersAs(pair.owner.page, pair.boardId)).map((tier) => tier.id)).toEqual(
        reversed,
      );
    } finally {
      await pair.close();
    }
  });

  test('undo and redo of a tier edit round-trip when no remote edit intervened', async ({ browser }) => {
    const pair = await openEditorPair(browser, 'undo happy path');
    try {
      const edited = 'UNDO ME';
      const dialog = await openTierDialog(pair.editor.page, 'B');
      await dialog.getByLabel('Label').fill(edited);
      await dialog.getByRole('button', { name: 'Save changes' }).click();
      await expect(dialog).toBeHidden();
      await waitForSaveState(pair.editor.page, 'saved');
      await expect(pair.editor.page.locator('section[aria-label="B tier UNDO ME"]')).toBeVisible();

      await expect(toolbar.undo(pair.editor.page)).toBeEnabled();
      await toolbar.undo(pair.editor.page).click();
      await expect(pair.editor.page.locator('section[aria-label="B tier SOLID"]')).toBeVisible();
      await expect(toolbar.redo(pair.editor.page)).toBeEnabled();

      await toolbar.redo(pair.editor.page).click();
      await expect(pair.editor.page.locator('section[aria-label="B tier UNDO ME"]')).toBeVisible();
      await waitForSaveState(pair.editor.page, 'saved');
    } finally {
      await pair.close();
    }
  });

  test('a stale undo is rejected and surfaced without overwriting the remote edit', async ({ browser }) => {
    const pair = await openEditorPair(browser, 'stale undo');
    try {
      const edited = 'FIRST';
      const dialog = await openTierDialog(pair.editor.page, 'B');
      await dialog.getByLabel('Label').fill(edited);
      await dialog.getByRole('button', { name: 'Save changes' }).click();
      await expect(dialog).toBeHidden();
      await waitForSaveState(pair.editor.page, 'saved');

      const tier = await tierNamed(pair, 'B');
      expect(tier.label).toBe(edited);

      // Freeze the editor, let the owner commit a newer tier edit, then undo.
      await pair.editor.context.setOffline(true);
      await patchTierAs(pair.owner.page, tier.id, { label: 'REMOTE' }, tier.version);
      const failed = nextRequestFailure(pair.editor.page, '/rest/v1/tiers?', 'PATCH');
      await toolbar.undo(pair.editor.page).click();
      await settleOfflineAttempt(pair.editor.page, failed);
      await pair.editor.context.setOffline(false);

      await expect(
        pair.editor.page.getByText('Someone else changed this tier. Your edit was not applied.'),
      ).toBeVisible({ timeout: 20_000 });

      const stored = await tierNamed(pair, 'B');
      expect(stored.label).toBe('REMOTE');
      expect(stored.version).toBe(tier.version + 1);
    } finally {
      await pair.close();
    }
  });

  test.fixme('a failed undo keeps its history entry (D4: BoardContext.undo pops before the write)', async ({
    browser,
  }) => {
    const pair = await openEditorPair(browser, 'undo history');
    try {
      const edited = 'FIRST';
      const dialog = await openTierDialog(pair.editor.page, 'B');
      await dialog.getByLabel('Label').fill(edited);
      await dialog.getByRole('button', { name: 'Save changes' }).click();
      await expect(dialog).toBeHidden();
      await waitForSaveState(pair.editor.page, 'saved');

      const tier = await tierNamed(pair, 'B');
      await pair.editor.context.setOffline(true);
      await patchTierAs(pair.owner.page, tier.id, { label: 'REMOTE' }, tier.version);
      const failed = nextRequestFailure(pair.editor.page, '/rest/v1/tiers?', 'PATCH');
      await toolbar.undo(pair.editor.page).click();
      await settleOfflineAttempt(pair.editor.page, failed);
      await pair.editor.context.setOffline(false);

      await expect(
        pair.editor.page.getByText('Someone else changed this tier. Your edit was not applied.'),
      ).toBeVisible({ timeout: 20_000 });

      // Repro: BoardContext.undo() does `const e = undoStack.pop()` before the
      // await and never pushes it back on failure, so the stack is empty.
      // Failing assertion observed on 489fcd9: undo is disabled after one
      // rejected undo.
      await expect(toolbar.undo(pair.editor.page)).toBeEnabled();
    } finally {
      await pair.close();
    }
  });

  test.fixme('undo after a remote tier edit is rejected (D3: it applies with the latest version)', async ({
    browser,
  }) => {
    const pair = await openEditorPair(browser, 'undo vs remote');
    try {
      const edited = 'FIRST';
      const dialog = await openTierDialog(pair.editor.page, 'B');
      await dialog.getByLabel('Label').fill(edited);
      await dialog.getByRole('button', { name: 'Save changes' }).click();
      await expect(dialog).toBeHidden();
      await waitForSaveState(pair.editor.page, 'saved');

      const tier = await tierNamed(pair, 'B');
      // The editor is online and receives the remote edit before undoing.
      await patchTierAs(pair.owner.page, tier.id, { label: 'REMOTE' }, tier.version);
      await expect(
        pair.editor.page.locator('section[aria-label="B tier REMOTE"]'),
      ).toBeVisible({ timeout: 15_000 });

      await toolbar.undo(pair.editor.page).click();

      // Repro: BoardContext.updateTier's undo closure reads `latest.version`
      // from the just-updated state and writes with it, so the undo overwrites
      // the newer remote label instead of conflicting. Observed on 489fcd9:
      // no toast, the B row went back to SOLID, and Undo became disabled while
      // Redo became enabled. Expected a surfaced conflict and label REMOTE.
      await expect(
        pair.editor.page.getByText('Someone else changed this tier. Your edit was not applied.'),
      ).toBeVisible({ timeout: 5_000 });
      await expect.poll(async () => (await tierNamed(pair, 'B')).label).toBe('REMOTE');
    } finally {
      await pair.close();
    }
  });

  test('a retried versioned write whose values already landed does not false-conflict', async ({ browser }) => {
    const pair = await openEditorPair(browser, 'retry');
    try {
      const name = `Retried ${pair.suffix}`;
      const [friend] = await addFriends(pair, [{ name, position: 1000 }]);
      const board = await getBoardAs(pair.editor.page, pair.boardId);
      const boardTitle = `Agreed board ${pair.suffix}`;

      // First write commits; the "retry" repeats the same values with the old
      // expected version. The app re-reads and accepts its own committed value.
      const first = await appUpdateBoard(pair.editor.page, pair.boardId, { title: boardTitle }, board.version);
      expect(first.ok).toBe(true);
      if (!first.ok) throw new Error(first.message);
      expect(first.value.version).toBe(board.version + 1);

      const retry = await appUpdateBoard(pair.editor.page, pair.boardId, { title: boardTitle }, board.version);
      expect(retry.ok).toBe(true);
      if (!retry.ok) throw new Error(retry.message);
      expect(retry.value.version).toBe(board.version + 1);

      const staleDifferent = await appUpdateBoard(
        pair.editor.page,
        pair.boardId,
        { title: `Not agreed ${pair.suffix}` },
        board.version,
      );
      expect(staleDifferent.ok).toBe(false);
      if (staleDifferent.ok) throw new Error('a genuinely stale write was accepted');
      expect(staleDifferent.code).toBe('conflict');

      const storedBoard = await getBoardAs(pair.owner.page, pair.boardId);
      expect(storedBoard.title).toBe(boardTitle);
      expect(storedBoard.version).toBe(board.version + 1);

      // Same recovery on the friend row: the second identical update is a
      // success even though its expected version is now stale.
      const agreed = `Agreed friend ${pair.suffix}`;
      const firstFriend = await appUpdateFriend(pair.editor.page, friend.id, { name: agreed }, friend.version);
      expect(firstFriend.ok).toBe(true);
      if (!firstFriend.ok) throw new Error(firstFriend.message);
      expect(firstFriend.value.version).toBe(friend.version + 1);

      const retryFriend = await appUpdateFriend(pair.editor.page, friend.id, { name: agreed }, friend.version);
      expect(retryFriend.ok).toBe(true);
      if (!retryFriend.ok) throw new Error(retryFriend.message);
      expect(retryFriend.value.version).toBe(friend.version + 1);

      const staleFriend = await appUpdateFriend(
        pair.editor.page,
        friend.id,
        { name: `Not agreed ${pair.suffix}` },
        friend.version,
      );
      expect(staleFriend.ok).toBe(false);
      if (staleFriend.ok) throw new Error('a genuinely stale friend write was accepted');
      expect(staleFriend.code).toBe('conflict');

      expect((await friendNamed(pair, agreed)).version).toBe(friend.version + 1);
    } finally {
      await pair.close();
    }
  });

  test('boards.version bumps only when visible metadata changes', async ({ browser }) => {
    const pair = await openEditorPair(browser, 'board version');
    try {
      const start = await getBoardAs(pair.editor.page, pair.boardId);
      expect(start.version).toBe(1);

      // A no-op update returns the row without bumping the token.
      const noop = await patchBoardAs(
        pair.editor.page,
        pair.boardId,
        { title: start.title, description: start.description },
        start.version,
      );
      expect(noop[0]?.version).toBe(start.version);

      const retitled = await patchBoardAs(
        pair.editor.page,
        pair.boardId,
        { title: `Versioned title ${pair.suffix}` },
        start.version,
      );
      expect(retitled[0]?.version).toBe(start.version + 1);

      const described = await patchBoardAs(
        pair.editor.page,
        pair.boardId,
        { description: `Versioned subtitle ${pair.suffix}` },
        start.version + 1,
      );
      expect(described[0]?.version).toBe(start.version + 2);

      const settings = await patchBoardAs(
        pair.editor.page,
        pair.boardId,
        { settings: { view: 'classic' } },
        start.version + 2,
      );
      expect(settings[0]?.version).toBe(start.version + 3);

      // Moving a card is a friend-row write; it must not bump the board token.
      const [friend] = await addFriends(pair, [{ name: `Moved ${pair.suffix}`, position: 5000 }]);
      const s = await tierNamed(pair, 'S');
      await applyLayoutAs(pair.owner.page, pair.boardId, [
        { id: friend.id, tier_id: s.id, position: 1024 },
      ]);
      expect((await getBoardAs(pair.editor.page, pair.boardId)).version).toBe(start.version + 3);

      // The updated_at guard may refresh the timestamp, but not the version.
      const { error } = await admin()
        .from('boards')
        .update({ updated_at: '2000-01-01T00:00:00.000Z' })
        .eq('id', pair.boardId);
      expect(error).toBeNull();
      const after = await getBoardAs(pair.editor.page, pair.boardId);
      expect(after.version).toBe(start.version + 3);
      expect(Date.parse(after.updated_at)).toBeGreaterThan(Date.parse('2020-01-01T00:00:00.000Z'));
    } finally {
      await pair.close();
    }
  });
});
