import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject } from 'react';
import { supabase } from '@/lib/supabase';
import { colorForId } from '@/lib/colors';
import { isLiveCollaborationEnabled } from '@/lib/liveCollaboration';
import type {
  Activity, Board, ConnectionState, CursorAnchor, CursorInput, CursorMsg, DragInput, DragMsg,
  Friend, Member, PresenceUser, RemoteCursor, RemoteDrag, Tier,
} from '@/types';
import { resetEphemeral, updateEphemeral } from './ephemeralStore';
import type { BoardAction } from './boardReducer';

interface ChangePayload<T> {
  eventType: 'INSERT' | 'UPDATE' | 'DELETE';
  new: T;
  old: { id?: string | number };
}

/**
 * The only part of the RealtimeChannel surface used by the Postgres change listeners.
 * Broadcast send/receive go through the typed `broadcast` adapter below instead.
 */
interface PostgresChangesChannel {
  on: (type: 'postgres_changes', filter: Record<string, unknown>, cb: (payload: never) => void) => unknown;
}

interface Options {
  boardId: string;
  userId: string | null;
  /** Board membership display_name; presence must match board_members, not the global profile. */
  presenceName: string;
  enabled: boolean;
  dispatch: Dispatch<BoardAction>;
  pending: MutableRefObject<Map<string, number>>;
  onResync: () => void;
}

const CURSOR_TTL_MS = 5000;
const DRAG_TTL_MS = 10000;
const SWEEP_MS = 1000;
const DRAG_QUEUE_LIMIT = 32;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function parseAnchor(value: unknown): CursorAnchor | null {
  if (!isRecord(value)) return null;
  if (value.kind !== 'friend' && value.kind !== 'tier') return null;
  if (typeof value.id !== 'string' || !value.id) return null;
  return { kind: value.kind, id: value.id };
}

/** Payloads are client-authored and untrusted; keep only well-formed cursor messages. */
function parseCursor(value: unknown): CursorMsg | null {
  if (!isRecord(value)) return null;
  const { v, sid, uid, mode, ts, anchor, dx, dy, x, y } = value;
  if (v !== 1 || typeof sid !== 'string' || !sid) return null;
  if (typeof uid !== 'string' || !uid) return null;
  if (mode !== 'classic' && mode !== 'iceberg') return null;
  if (!isFiniteNumber(ts)) return null;
  const parsedAnchor = parseAnchor(anchor);
  if (anchor !== undefined && !parsedAnchor) return null;
  if ([dx, dy, x, y].some((n) => n !== undefined && !isFiniteNumber(n))) return null;
  if (!parsedAnchor && !(isFiniteNumber(x) && isFiniteNumber(y))) return null;
  return {
    v: 1, sid, uid, mode, ts,
    ...(parsedAnchor ? { anchor: parsedAnchor } : {}),
    ...(isFiniteNumber(dx) ? { dx } : {}),
    ...(isFiniteNumber(dy) ? { dy } : {}),
    ...(isFiniteNumber(x) ? { x } : {}),
    ...(isFiniteNumber(y) ? { y } : {}),
  };
}

/** Drag payloads are untrusted too; invalid phases or ids are dropped before rendering. */
function parseDrag(value: unknown): DragMsg | null {
  if (!isRecord(value)) return null;
  const { v, sid, uid, phase, friendId, container } = value;
  if (v !== 1 || typeof sid !== 'string' || !sid) return null;
  if (typeof uid !== 'string' || !uid) return null;
  if (phase !== 'start' && phase !== 'over' && phase !== 'end' && phase !== 'cancel') return null;
  if (typeof friendId !== 'string' || !friendId) return null;
  if (container !== undefined && typeof container !== 'string') return null;
  return { v: 1, sid, uid, phase, friendId, ...(container !== undefined ? { container } : {}) };
}

function newSessionId(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/**
 * One Supabase Realtime channel per board: Postgres changes (tiers, friends, members, activity,
 * board row) plus Presence plus ephemeral cursor/drag broadcasts.
 *
 * INSERT/UPDATE use a board filter; DELETE events cannot be filtered by Realtime, so they are
 * applied by primary key and ignored when unknown locally.
 *
 * The channel is private, so presence read/track and broadcast read/write are authorized by the
 * realtime.messages RLS policies against the board membership in its topic. Realtime caches that
 * authorization for the connection; a new JWT or a reconnect re-runs it (see the presence docs).
 *
 * Cursor/drag traffic is cosmetic: neither goes through the mutation/optimistic/undo path, and
 * the presence list (not the payload) is the only source of a viewer's name and color.
 */
export function useBoardRealtime({ boardId, userId, presenceName, enabled, dispatch, pending, onResync }: Options) {
  const [connection, setConnection] = useState<ConnectionState>('connecting');
  const [presence, setPresence] = useState<PresenceUser[]>([]);
  const channelRef = useRef<ReturnType<typeof supabase.channel> | null>(null);
  const presenceUidsRef = useRef<Set<string>>(new Set());
  const sendRef = useRef<{
    cursor?: (input: CursorInput) => void;
    drag?: (input: DragInput) => void;
  }>({});
  const presenceNameRef = useRef(presenceName);
  presenceNameRef.current = presenceName;
  const resyncRef = useRef(onResync);
  resyncRef.current = onResync;

  useEffect(() => {
    if (!enabled || !userId) return;
    let disposed = false;
    let hiddenAt = 0;
    // Checked once per subscription; toggling either switch requires a reload.
    const liveEnabled = isLiveCollaborationEnabled();
    resetEphemeral();
    setConnection(navigator.onLine ? 'connecting' : 'offline');

    // Keep Realtime's JWT in step with the auth session. setAuth() with no argument
    // reads the current token through supabase-js and re-authorizes joined channels;
    // call it before subscribing, on token rotation, and on reconnect. Passing the
    // session token from the auth callback avoids reading the auth lock re-entrantly.
    const refreshAuth = (token?: string | null) => {
      void supabase.realtime.setAuth(token).catch(() => undefined);
    };
    refreshAuth();
    const { data: authSub } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === 'TOKEN_REFRESHED' || event === 'SIGNED_IN') refreshAuth(session?.access_token);
    });

    const channel = supabase.channel(`board:${boardId}`, {
      config: { private: true, presence: { key: userId }, broadcast: { self: false } },
    });
    channelRef.current = channel;
    const pg = channel as unknown as PostgresChangesChannel;
    const filter = `board_id=eq.${boardId}`;

    const listen = <T,>(table: string, event: 'INSERT' | 'UPDATE' | 'DELETE', cb: (p: ChangePayload<T>) => void, f?: string) => {
      const cfg: Record<string, unknown> = { event, schema: 'public', table };
      if (f) cfg.filter = f;
      pg.on('postgres_changes', cfg, cb as (p: never) => void);
    };

    // tiers
    (['INSERT', 'UPDATE'] as const).forEach((ev) =>
      listen<Tier>('tiers', ev, (p) => dispatch({ type: 'tier', tier: p.new }), filter));
    listen<Tier>('tiers', 'DELETE', (p) => p.old.id && dispatch({ type: 'tierRemoved', id: String(p.old.id) }));

    // friends (skip updates for rows we are mid-flight on; the server response will win)
    (['INSERT', 'UPDATE'] as const).forEach((ev) =>
      listen<Friend>('friends', ev, (p) => {
        if (ev === 'UPDATE' && (pending.current.get(p.new.id) ?? 0) > 0) return;
        dispatch({ type: 'friend', friend: p.new });
      }, filter));
    listen<Friend>('friends', 'DELETE', (p) => p.old.id && dispatch({ type: 'friendRemoved', id: String(p.old.id) }));

    // members
    (['INSERT', 'UPDATE'] as const).forEach((ev) =>
      listen<Member>('board_members', ev, (p) => dispatch({ type: 'member', member: p.new }), filter));
    listen<Member>('board_members', 'DELETE', (p) => p.old.id && dispatch({ type: 'memberRemoved', id: String(p.old.id) }));

    // board row + activity
    listen<Board>('boards', 'UPDATE', (p) => dispatch({ type: 'board', board: p.new }), `id=eq.${boardId}`);
    listen<Board>('boards', 'DELETE', (p) => {
      if (p.old.id === boardId) dispatch({ type: 'failed', message: 'This board was deleted by its owner.', kind: 'notfound' });
    });
    listen<Activity>('board_activity', 'INSERT', (p) => dispatch({ type: 'activity', item: p.new }), filter);

    // -------------------------------------------------- ephemeral transport
    const sid = newSessionId();
    let subscribed = false;
    let queuedCursor: CursorMsg | null = null;
    const queuedDrags: DragMsg[] = [];

    const canSend = () => !disposed && !document.hidden && navigator.onLine;
    const dropQueued = () => {
      queuedCursor = null;
      queuedDrags.length = 0;
    };

    const send = (event: 'cursor', payload: CursorMsg) =>
      void channel.send({ type: 'broadcast', event, payload }).catch(() => undefined);
    const sendDragMsg = (payload: DragMsg) =>
      void channel.send({ type: 'broadcast', event: 'drag', payload }).catch(() => undefined);

    const pushCursor = (msg: CursorMsg) => {
      if (!canSend()) return;
      if (!subscribed) { queuedCursor = msg; return; }
      send('cursor', msg);
    };

    const pushDrag = (msg: DragMsg) => {
      if (!canSend()) return;
      if (!subscribed) {
        queuedDrags.push(msg);
        if (queuedDrags.length > DRAG_QUEUE_LIMIT) queuedDrags.shift();
        return;
      }
      sendDragMsg(msg);
    };

    const flushQueued = () => {
      if (!canSend()) { dropQueued(); return; }
      const cursor = queuedCursor;
      queuedCursor = null;
      if (cursor) send('cursor', cursor);
      for (const msg of queuedDrags.splice(0)) sendDragMsg(msg);
    };

    sendRef.current = liveEnabled
      ? {
        cursor: (input) => pushCursor({ ...input, v: 1, sid, uid: userId, ts: Date.now() }),
        drag: (input) => pushDrag({ ...input, v: 1, sid, uid: userId }),
      }
      : {};

    // Presence is the source of identity for cursors and drags. Any user that has left
    // is pruned immediately so a closed tab cannot leave a ghost cursor behind.
    const applyPresence = () => {
      const state = channel.presenceState<{ userId?: string; name?: string; color?: string }>();
      const users: PresenceUser[] = [];
      const uids = new Set<string>();
      for (const key of Object.keys(state)) {
        const meta = state[key]?.[0];
        const uid = meta?.userId ?? key;
        uids.add(uid);
        if (meta) users.push({ userId: uid, name: meta.name || 'Guest', color: meta.color || colorForId(uid) });
      }
      presenceUidsRef.current = uids;
      if (disposed) return;
      setPresence(users.sort((a, b) => a.name.localeCompare(b.name)));
      updateEphemeral((prev) => {
        const cursors = prev.cursors.filter((c) => uids.has(c.uid));
        const remoteDrags = prev.remoteDrags.filter((d) => uids.has(d.uid));
        if (cursors.length === prev.cursors.length && remoteDrags.length === prev.remoteDrags.length) return prev;
        return { cursors, remoteDrags };
      });
    };

    channel.on('presence', { event: 'sync' }, applyPresence);
    channel.on('presence', { event: 'leave' }, applyPresence);

    if (liveEnabled) {
      channel.on<CursorMsg>('broadcast', { event: 'cursor' }, ({ payload }) => {
        if (disposed) return;
        const msg = parseCursor(payload);
        if (!msg) return;
        if (Date.now() - msg.ts > CURSOR_TTL_MS) return;
        // Before the first presence sync we accept the frame; the sync/leave prune removes
        // any uid that is not actually present, and renderers resolve identity from presence.
        if (presenceUidsRef.current.size > 0 && !presenceUidsRef.current.has(msg.uid)) return;
        const next: RemoteCursor = { ...msg, receivedAt: Date.now() };
        updateEphemeral((prev) => {
          const index = prev.cursors.findIndex((c) => c.uid === msg.uid);
          if (index < 0) return { ...prev, cursors: [...prev.cursors, next] };
          if (msg.ts < prev.cursors[index].ts) return prev;
          const cursors = prev.cursors.slice();
          cursors[index] = next;
          return { ...prev, cursors };
        });
      });

      channel.on<DragMsg>('broadcast', { event: 'drag' }, ({ payload }) => {
        if (disposed) return;
        const msg = parseDrag(payload);
        if (!msg) return;
        if (presenceUidsRef.current.size > 0 && !presenceUidsRef.current.has(msg.uid)) return;
        if (msg.phase === 'end' || msg.phase === 'cancel') {
          updateEphemeral((prev) => {
            const remoteDrags = prev.remoteDrags.filter((d) => d.uid !== msg.uid);
            return remoteDrags.length === prev.remoteDrags.length ? prev : { ...prev, remoteDrags };
          });
          return;
        }
        const next: RemoteDrag = { ...msg, receivedAt: Date.now() };
        updateEphemeral((prev) => {
          const index = prev.remoteDrags.findIndex((d) => d.uid === msg.uid);
          if (index < 0) return { ...prev, remoteDrags: [...prev.remoteDrags, next] };
          const remoteDrags = prev.remoteDrags.slice();
          remoteDrags[index] = next;
          return { ...prev, remoteDrags };
        });
      });
    }

    // TTL sweep: cursors expire after 5 s of silence, drags after 10 s. Notify the
    // overlay store only when an entry actually expires. Disabled with the layer.
    const sweep = liveEnabled ? window.setInterval(() => {
      if (disposed) return;
      const now = Date.now();
      updateEphemeral((prev) => {
        const cursors = prev.cursors.filter((c) => now - c.receivedAt < CURSOR_TTL_MS);
        const remoteDrags = prev.remoteDrags.filter((d) => now - d.receivedAt < DRAG_TTL_MS);
        if (cursors.length === prev.cursors.length && remoteDrags.length === prev.remoteDrags.length) return prev;
        return { cursors, remoteDrags };
      });
    }, SWEEP_MS) : 0;

    channel.subscribe(async (status) => {
      if (disposed) return;
      if (status === 'SUBSCRIBED') {
        setConnection('connected');
        await channel.track({ userId, name: presenceNameRef.current || 'Guest', color: colorForId(userId) });
        subscribed = true;
        flushQueued();
        // A resubscribe means the local board was reloaded from scratch below; cursors
        // and drags from before the gap are no longer meaningful.
        resetEphemeral();
        // A peer can join (or edit) between the initial bundle fetch and this
        // subscription becoming live. Fetch once on every (re)subscribe so
        // events missed during that window are recovered, not just after an
        // explicit disconnect.
        resyncRef.current();
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
        subscribed = false;
        dropQueued();
        resetEphemeral();
        // Re-authorize on reconnect with the newest token before the channel rejoins.
        refreshAuth();
        setConnection(navigator.onLine ? 'reconnecting' : 'offline');
      }
    });

    const onOffline = () => {
      dropQueued();
      setConnection('offline');
    };
    const onOnline = () => {
      // Peers may have moved or left while we were offline; never resurrect old previews.
      resetEphemeral();
      setConnection(channel.state === 'joined' ? 'connected' : 'reconnecting');
      resyncRef.current();
    };
    const onVisibility = () => {
      if (document.hidden) {
        hiddenAt = Date.now();
        dropQueued();
        return;
      }
      if (hiddenAt && Date.now() - hiddenAt > 60000) resyncRef.current();
      if (channel.state !== 'joined' && navigator.onLine) setConnection('reconnecting');
    };
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      disposed = true;
      subscribed = false;
      dropQueued();
      window.clearInterval(sweep);
      sendRef.current = {};
      authSub.subscription.unsubscribe();
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisibility);
      channelRef.current = null;
      presenceUidsRef.current = new Set();
      supabase.removeChannel(channel);
      setPresence([]);
      resetEphemeral();
    };
  }, [boardId, userId, enabled, dispatch, pending]);

  // keep the name shown to other viewers current
  useEffect(() => {
    const ch = channelRef.current;
    if (!ch || !userId || ch.state !== 'joined') return;
    void ch.track({ userId, name: presenceName || 'Guest', color: colorForId(userId) });
  }, [presenceName, userId]);

  const sendCursor = useCallback((input: CursorInput) => {
    sendRef.current.cursor?.(input);
  }, []);
  const sendDrag = useCallback((input: DragInput) => {
    sendRef.current.drag?.(input);
  }, []);

  return { connection, presence, sendCursor, sendDrag };
}
