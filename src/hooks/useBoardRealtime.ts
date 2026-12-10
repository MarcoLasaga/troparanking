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
  name: string;
  enabled: boolean;
  dispatch: Dispatch<BoardAction>;
  pending: MutableRefObject<Map<string, number>>;
  onResync: () => void;
}

/**
 * One Supabase Realtime channel per board: Postgres changes (tiers, friends, members, activity,
 * board row) plus Presence. INSERT/UPDATE use a board filter; DELETE events cannot be filtered
 * by Realtime, so they are applied by primary key and ignored when unknown locally.
 */
export function useBoardRealtime({ boardId, userId, name, enabled, dispatch, pending, onResync }: Options) {
  const [connection, setConnection] = useState<ConnectionState>('connecting');
  const [presence, setPresence] = useState<PresenceUser[]>([]);
  const channelRef = useRef<ReturnType<typeof supabase.channel> | null>(null);
  const nameRef = useRef(name);
  nameRef.current = name;
  const resyncRef = useRef(onResync);
  resyncRef.current = onResync;

  useEffect(() => {
    if (!enabled || !userId) return;
    let disposed = false;
    let wasConnected = false;
    let hiddenAt = 0;
    setConnection(navigator.onLine ? 'connecting' : 'offline');

    const channel = supabase.channel(`board:${boardId}`, { config: { presence: { key: userId } } });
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
        await channel.track({ userId, name: nameRef.current || 'Guest', color: colorForId(userId) });
        if (wasConnected) resyncRef.current(); // catch anything missed while disconnected
        wasConnected = true;
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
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
    void ch.track({ userId, name: name || 'Guest', color: colorForId(userId) });
  }, [name, userId]);

  return { connection, presence };
}
