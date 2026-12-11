#!/usr/bin/env node
/**
 * Local Realtime budget check for live cursors.
 *
 * Starts five Node clients on one private `board:<uuid>` channel, each sending a
 * cursor broadcast at the production cadence (120 ms), and reports sent,
 * received, and failed messages. It is a synthetic load check, not a browser
 * test: use `npm run test:e2e` (through the E2E workflow) for UI behaviour.
 *
 * Usage:
 *   node scripts/measure-live-collaboration.mjs            # 30 minutes
 *   node scripts/measure-live-collaboration.mjs 1          # smoke: 1 minute
 *
 * Requires the local Supabase stack (`npx supabase start`). Users and the board
 * are created through the service-role key and removed at the end.
 */
import { execFileSync } from 'node:child_process';
import { createClient } from '@supabase/supabase-js';

const MIN_INTERVAL_MS = 120;
const PEERS = 5;

function localRuntime() {
  let output = '';
  try {
    output = execFileSync('npx', ['supabase', 'status', '-o', 'env'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    throw new Error('Could not read local Supabase status. Run `npx supabase start` first.');
  }
  const values = {};
  for (const line of output.split('\n')) {
    const match = line.match(/^([A-Z0-9_]+)="?([^"]*)"?$/);
    if (match) values[match[1]] = match[2];
  }
  if (!values.API_URL || !values.ANON_KEY || !values.SERVICE_ROLE_KEY) {
    throw new Error('Local Supabase status did not expose API_URL, ANON_KEY and SERVICE_ROLE_KEY.');
  }
  return {
    url: values.API_URL,
    anonKey: values.ANON_KEY,
    serviceRoleKey: values.SERVICE_ROLE_KEY,
  };
}

function clientOptions(token) {
  return {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    ...(token ? { accessToken: async () => token } : {}),
  };
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs, label) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${label}.`);
    await wait(50);
  }
}

async function main() {
  const minutes = Number(process.argv[2] ?? 30);
  if (!Number.isFinite(minutes) || minutes <= 0) throw new Error('Duration must be a positive number of minutes.');
  const durationMs = minutes * 60 * 1000;
  const { url, anonKey, serviceRoleKey } = localRuntime();
  const admin = createClient(url, serviceRoleKey, clientOptions());
  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const authClients = [];
  const realtimeClients = [];
  const users = [];
  let boardId = null;
  const warnings = [];

  const originalWarn = console.warn;
  const originalError = console.error;
  console.warn = (...args) => {
    warnings.push({ level: 'warn', text: args.map(String).join(' ') });
    originalWarn(...args);
  };
  console.error = (...args) => {
    warnings.push({ level: 'error', text: args.map(String).join(' ') });
    originalError(...args);
  };

  try {
    // ---------------------------------------------------------------- fixtures
    for (let index = 0; index < PEERS; index += 1) {
      const email = `live-budget-${suffix}-${index}@example.test`;
      const created = await admin.auth.admin.createUser({
        email,
        password: `budget-${suffix}`,
        email_confirm: true,
      });
      if (created.error) throw new Error(`Could not create user ${index}: ${created.error.message}`);
      const auth = createClient(url, anonKey, clientOptions());
      authClients.push(auth);
      const signedIn = await auth.auth.signInWithPassword({ email, password: `budget-${suffix}` });
      if (signedIn.error || !signedIn.data.session) {
        throw new Error(`Could not sign in user ${index}: ${signedIn.error?.message ?? 'no session'}`);
      }
      users.push({ id: created.data.user.id, email, token: signedIn.data.session.access_token });
    }

    const ownerAuth = authClients[0];
    const board = await ownerAuth.rpc('create_board', {
      p_name: 'Live budget probe',
      p_title: 'Five-peer cursor budget',
      p_display_name: 'Peer 0',
    });
    if (board.error) throw new Error(`create_board failed: ${board.error.message}`);
    boardId = board.data;

    const members = users.slice(1).map((user, index) => ({
      board_id: boardId,
      user_id: user.id,
      role: 'editor',
      display_name: `Peer ${index + 1}`,
    }));
    const inserted = await admin.from('board_members').insert(members);
    if (inserted.error) throw new Error(`Could not add members: ${inserted.error.message}`);

    // ------------------------------------------------------------- connections
    const stats = [];
    for (const [index, user] of users.entries()) {
      const client = createClient(url, anonKey, clientOptions(user.token));
      realtimeClients.push(client);
      await client.realtime.setAuth(user.token);
      client.realtime.connect();
      await waitFor(() => client.realtime.isConnected(), 10_000, `socket ${index}`);

      const channel = client.channel(`board:${boardId}`, {
        config: { private: true, presence: { key: user.id, enabled: true }, broadcast: { self: false } },
      });
      const peer = { index, channel, sent: 0, sentOk: 0, sentFailed: 0, received: 0, errors: [] };
      channel.on('presence', { event: 'sync' }, () => undefined);
      channel.on('broadcast', { event: 'cursor' }, ({ payload }) => {
        if (payload?.v === 1) peer.received += 1;
      });
      const status = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve('TIMEOUT'), 15_000);
        channel.subscribe((next) => {
          if (next === 'SUBSCRIBED' || next === 'CHANNEL_ERROR' || next === 'TIMED_OUT' || next === 'CLOSED') {
            clearTimeout(timer);
            resolve(next);
          }
        });
      });
      if (status !== 'SUBSCRIBED') throw new Error(`Peer ${index} channel ended ${status}.`);
      const tracked = await channel.track({ userId: user.id, name: `Peer ${index}`, color: '#000000' });
      if (tracked !== 'ok') throw new Error(`Peer ${index} could not track presence: ${tracked}`);
      stats.push(peer);
    }

    // Wait until every peer sees all five presence entries before sending.
    await wait(1_000);
    const presenceCounts = stats.map((peer) => Object.keys(peer.channel.presenceState()).length);
    if (presenceCounts.some((count) => count !== PEERS)) {
      throw new Error(`Presence did not converge: ${presenceCounts.join(', ')}.`);
    }

    // ------------------------------------------------------------------- load
    const startedAt = Date.now();
    await Promise.all(stats.map((peer) => new Promise((resolve) => {
      let last = 0;
      const tick = () => {
        if (Date.now() - startedAt >= durationMs) {
          resolve();
          return;
        }
        const now = Date.now();
        if (now - last >= MIN_INTERVAL_MS) {
          last = now;
          peer.sent += 1;
          peer.channel
            .send({
              type: 'broadcast',
              event: 'cursor',
              payload: {
                v: 1,
                sid: `budget-${peer.index}`,
                uid: users[peer.index].id,
                mode: 'classic',
                ts: now,
                anchor: { kind: 'friend', id: 'probe' },
                dx: peer.index,
                dy: peer.index,
              },
            })
            .then((result) => {
              if (result === 'ok') peer.sentOk += 1;
              else {
                peer.sentFailed += 1;
                peer.errors.push(String(result));
              }
            })
            .catch((error) => {
              peer.sentFailed += 1;
              peer.errors.push(String(error));
            });
        }
        setTimeout(tick, Math.max(0, MIN_INTERVAL_MS - (Date.now() - now)));
      };
      tick();
    })));

    // Give the last frames a moment to arrive before reading counters.
    const elapsedSeconds = (Date.now() - startedAt) / 1000;
    await wait(2_000);
    const totalSent = stats.reduce((sum, peer) => sum + peer.sent, 0);
    const totalReceived = stats.reduce((sum, peer) => sum + peer.received, 0);
    const totalFailed = stats.reduce((sum, peer) => sum + peer.sentFailed, 0);
    const rateLimitWarnings = warnings.filter((warning) => /rate.?limit|too many|429/i.test(warning.text));

    console.log(JSON.stringify({
      peers: PEERS,
      elapsedSeconds: Math.round(elapsedSeconds),
      senderHz: Number((totalSent / PEERS / elapsedSeconds).toFixed(2)),
      totalSent,
      totalReceived,
      totalFailed,
      expectedDeliveries: totalSent * (PEERS - 1),
      deliveryRatio: Number((totalReceived / (totalSent * (PEERS - 1))).toFixed(4)),
      rateLimitWarnings,
      warnings: warnings.length,
      perPeer: stats.map((peer) => ({
        peer: peer.index,
        sent: peer.sent,
        sentOk: peer.sentOk,
        sentFailed: peer.sentFailed,
        received: peer.received,
        errors: peer.errors.slice(0, 3),
      })),
    }, null, 2));
  } finally {
    console.warn = originalWarn;
    console.error = originalError;
    for (const client of realtimeClients) {
      for (const channel of client.getChannels()) await client.removeChannel(channel).catch(() => undefined);
      client.realtime.disconnect();
    }
    for (const client of authClients) await client.auth.signOut().catch(() => undefined);
    if (boardId) await admin.from('boards').delete().eq('id', boardId);
    for (const user of users) await admin.auth.admin.deleteUser(user.id).catch(() => undefined);
  }
}

main().catch((error) => {
  console.error(error.stack ?? String(error));
  process.exitCode = 1;
});
