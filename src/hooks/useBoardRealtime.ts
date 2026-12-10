import { useEffect, useRef, useState, type Dispatch, type MutableRefObject } from 'react';
import { supabase } from '@/lib/supabase';
import { colorForId } from '@/lib/colors';
import type { Activity, Board, ConnectionState, Friend, Member, PresenceUser, Tier } from '@/types';
import type { BoardAction } from './boardReducer';

interface ChangePayload<T> {
  eventType: 'INSERT' | 'UPDATE' | 'DELETE';
  new: T;
  old: { id?: string | number };
}

interface LooseChannel {
  on: (type: string, filter: Record<string, unknown>, cb: (payload: never) => void) => LooseChannel;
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

/**
 * One Supabase Realtime channel per board: Postgres changes (tiers, friends, members, activity,
 * board row) plus Presence. INSERT/UPDATE use a board filter; DELETE events cannot be filtered
 * by Realtime, so they are applied by primary key and ignored when unknown locally.
 *
 * The channel is private, so presence read/track is authorized by the realtime.messages RLS
 * policies against the board membership in its topic. Realtime caches that authorization for
 * the connection; a new JWT or a reconnect re-runs it (see the presence privacy docs).
 */
export function useBoardRealtime({ boardId, userId, presenceName, enabled, dispatch, pending, onResync }: Options) {
  const [connection, setConnection] = useState<ConnectionState>('connecting');
  const [presence, setPresence] = useState<PresenceUser[]>([]);
  const channelRef = useRef<ReturnType<typeof supabase.channel> | null>(null);
  const presenceNameRef = useRef(presenceName);
  presenceNameRef.current = presenceName;
  const resyncRef = useRef(onResync);
  resyncRef.current = onResync;

  useEffect(() => {
    if (!enabled || !userId) return;
    let disposed = false;
    let hiddenAt = 0;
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
      config: { private: true, presence: { key: userId } },
    });
    channelRef.current = channel;
    const loose = channel as unknown as LooseChannel;
    const filter = `board_id=eq.${boardId}`;

    const listen = <T,>(table: string, event: 'INSERT' | 'UPDATE' | 'DELETE', cb: (p: ChangePayload<T>) => void, f?: string) => {
      const cfg: Record<string, unknown> = { event, schema: 'public', table };
      if (f) cfg.filter = f;
      loose.on('postgres_changes', cfg, cb as (p: never) => void);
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

    channel.on('presence', { event: 'sync' }, () => {
      const state = channel.presenceState<{ userId: string; name: string; color: string }>();
      const users: PresenceUser[] = [];
      for (const key of Object.keys(state)) {
        const meta = state[key]?.[0];
        if (meta) users.push({ userId: meta.userId ?? key, name: meta.name || 'Guest', color: meta.color });
      }
      if (!disposed) setPresence(users.sort((a, b) => a.name.localeCompare(b.name)));
    });

    channel.subscribe(async (status) => {
      if (disposed) return;
      if (status === 'SUBSCRIBED') {
        setConnection('connected');
        await channel.track({ userId, name: presenceNameRef.current || 'Guest', color: colorForId(userId) });
        // A peer can join (or edit) between the initial bundle fetch and this
        // subscription becoming live. Fetch once on every (re)subscribe so
        // events missed during that window are recovered, not just after an
        // explicit disconnect.
        resyncRef.current();
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
        // Re-authorize on reconnect with the newest token before the channel rejoins.
        refreshAuth();
        setConnection(navigator.onLine ? 'reconnecting' : 'offline');
      }
    });

    const onOffline = () => setConnection('offline');
    const onOnline = () => {
      setConnection(channel.state === 'joined' ? 'connected' : 'reconnecting');
      resyncRef.current();
    };
    const onVisibility = () => {
      if (document.hidden) { hiddenAt = Date.now(); return; }
      if (hiddenAt && Date.now() - hiddenAt > 60000) resyncRef.current();
      if (channel.state !== 'joined' && navigator.onLine) setConnection('reconnecting');
    };
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      disposed = true;
      authSub.subscription.unsubscribe();
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisibility);
      channelRef.current = null;
      supabase.removeChannel(channel);
      setPresence([]);
    };
  }, [boardId, userId, enabled, dispatch, pending]);

  // keep the name shown to other viewers current
  useEffect(() => {
    const ch = channelRef.current;
    if (!ch || !userId || ch.state !== 'joined') return;
    void ch.track({ userId, name: presenceName || 'Guest', color: colorForId(userId) });
  }, [presenceName, userId]);

  return { connection, presence };
}
