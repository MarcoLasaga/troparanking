import {
  createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState, type ReactNode,
} from 'react';
import * as api from '@/lib/api';
import { AppError, toAppError } from '@/lib/errors';
import { withRetry } from '@/lib/retry';
import { newRequestId } from '@/lib/request';
import { gapTooSmall, positionBetween, POSITION_STEP } from '@/lib/position';
import { newImagePath, prepareImage, uploadImage } from '@/lib/images';
import type {
  ConnectionState, CursorInput, DragInput, Friend, LayoutMove, PresenceUser, RemoteCursor,
  RemoteDrag, Role, SaveState, Tier,
} from '@/types';
import { useAuth } from './useAuth';
import { useToast } from '@/components/ui/Toast';
import { boardReducer, initialBoardState, type BoardState } from './boardReducer';
import { useBoardRealtime } from './useBoardRealtime';
import { useSignedUrls } from './useSignedUrls';

export interface UploadItemState {
  state: 'queued' | 'preparing' | 'uploading' | 'done' | 'error';
  progress: number;
  error?: string;
}

interface HistoryEntry { undo: () => Promise<void>; redo: () => Promise<void>; }

export interface BoardActions {
  placeFriend: (friendId: string, tierId: string | null, index: number) => Promise<void>;
  addFriends: (files: File[], onItem: (index: number, s: UploadItemState) => void, names?: string[]) => Promise<number>;
  addFriendByName: (name: string) => Promise<void>;
  updateFriend: (id: string, patch: { name?: string; description?: string }, expectedVersion: number) => Promise<void>;
  replaceFriendImage: (id: string, file: File, onProgress?: (f: number) => void) => Promise<Friend | undefined>;
  removeFriend: (id: string) => Promise<void>;
  addTier: (t: { name: string; label: string; color: string }) => Promise<void>;
  updateTier: (id: string, patch: Partial<Pick<Tier, 'name' | 'label' | 'color'>>) => Promise<void>;
  removeTier: (id: string) => Promise<void>;
  moveTier: (id: string, direction: -1 | 1) => Promise<void>;
  updateBoard: (patch: Partial<{ name: string; title: string; description: string }>) => Promise<void>;
  randomizeUnranked: () => Promise<void>;
  clearRankings: () => Promise<void>;
  undo: () => Promise<void>;
  redo: () => Promise<void>;
  resync: () => Promise<void>;
}

interface BoardCtx {
  boardId: string;
  state: BoardState;
  loading: boolean;
  role: Role | null;
  canEdit: boolean;
  isOwner: boolean;
  tiers: Tier[];
  friendsByTier: Map<string | null, Friend[]>;
  friendCount: number;
  imageUrl: (path: string | null) => string | undefined;
  refreshImage: (path: string) => void;
  connection: ConnectionState;
  save: SaveState;
  presence: PresenceUser[];
  cursors: RemoteCursor[];
  remoteDrags: RemoteDrag[];
  sendCursor: (input: CursorInput) => void;
  sendDrag: (input: DragInput) => void;
  canUndo: boolean;
  canRedo: boolean;
  activityHasMore: boolean;
  activityLoading: boolean;
  loadMoreActivity: () => Promise<void>;
  actions: BoardActions;
}

const Ctx = createContext<BoardCtx | null>(null);

export function BoardProvider({ boardId, children }: { boardId: string; children: ReactNode }) {
  const { user, displayName } = useAuth();
  const toast = useToast();
  const [state, dispatch] = useReducer(boardReducer, initialBoardState);
  const stateRef = useRef(state);
  stateRef.current = state;
  // Versions only increase on the server, so a pending optimistic row (which
  // keeps the old version) can never lower this.
  const boardVersion = useRef<number | null>(null);
  if (state.board && state.board.version > (boardVersion.current ?? 0)) {
    boardVersion.current = state.board.version;
  }
  // Metadata writes are serialised per client so two quick edits use the
  // version produced by the first one instead of conflicting with themselves.
  const boardWrite = useRef<Promise<void>>(Promise.resolve());
  const pending = useRef(new Map<string, number>());
  const [save, setSave] = useState<SaveState>('saved');
  const inflight = useRef(0);
  const lastFailed = useRef(false);
  const lastFailureTransient = useRef(false);
  // Increments whenever a write starts. A load captures it so a successful
  // resync cannot overwrite a write that began (or failed) while it was loading.
  const writeEpoch = useRef(0);
  const undoStack = useRef<HistoryEntry[]>([]);
  const redoStack = useRef<HistoryEntry[]>([]);
  const [activityHasMore, setActivityHasMore] = useState(true);
  const [activityLoading, setActivityLoading] = useState(false);
  const [, bump] = useReducer((x: number) => x + 1, 0);

  // ---------------------------------------------------------------- loading
  const load = useCallback(async (clearSave = false) => {
    const epoch = writeEpoch.current;
    try {
      const bundle = await withRetry(() => api.fetchBoardBundle(boardId));
      dispatch({ type: 'loaded', bundle });
      setActivityHasMore(bundle.activity.length >= api.ACTIVITY_PAGE_SIZE);
      // A successful reconnect/resync means the board now reflects the server.
      // Only clear a transient (network) failure: a server-rejected write is a
      // genuine failure and should stay visible. Never overwrite a write that
      // started, failed, or is still in flight while this fetch was running.
      if (
        clearSave
        && writeEpoch.current === epoch
        && inflight.current === 0
        && (!lastFailed.current || lastFailureTransient.current)
      ) {
        lastFailed.current = false;
        lastFailureTransient.current = false;
        setSave('saved');
      }
    } catch (e) {
      const err = toAppError(e);
      const accessLost = err.code === 'notfound' || err.code === 'permission';
      if (accessLost || stateRef.current.status !== 'ready') {
        dispatch({ type: 'failed', message: err.message, kind: accessLost ? 'notfound' : 'other' });
      }
    }
  }, [boardId]);

  useEffect(() => {
    dispatch({ type: 'reset' });
    undoStack.current = [];
    redoStack.current = [];
    setActivityHasMore(true);
    setActivityLoading(false);
    boardVersion.current = null;
    boardWrite.current = Promise.resolve();
    lastFailed.current = false;
    lastFailureTransient.current = false;
    setSave('saved');
    void load();
  }, [boardId, load]);

  const selfMember = useMemo(
    () => state.members.find((m) => m.user_id === user?.id) ?? null,
    [state.members, user?.id],
  );

  const {
    connection, presence, cursors, remoteDrags, sendCursor, sendDrag, resetEphemeral,
  } = useBoardRealtime({
    boardId, userId: user?.id ?? null, presenceName: selfMember?.display_name ?? displayName,
    enabled: state.status === 'ready', dispatch, pending, onResync: () => void load(true),
  });

  // ---------------------------------------------------------------- derived
  const role = useMemo<Role | null>(
    () => selfMember?.role ?? null,
    [selfMember],
  );
  const canEdit = role === 'owner' || role === 'editor';

  const friendsByTier = useMemo(() => {
    const map = new Map<string | null, Friend[]>();
    map.set(null, []);
    state.tiers.forEach((t) => map.set(t.id, []));
    for (const f of Object.values(state.friends)) {
      const key = f.tier_id && map.has(f.tier_id) ? f.tier_id : null;
      map.get(key)!.push(f);
    }
    map.forEach((list) => list.sort((a, b) => a.position - b.position || a.created_at.localeCompare(b.created_at)));
    return map;
  }, [state.tiers, state.friends]);
  const byTierRef = useRef(friendsByTier);
  byTierRef.current = friendsByTier;

  const paths = useMemo(
    () => Object.values(state.friends).map((f) => f.image_path).filter((p): p is string => !!p),
    [state.friends],
  );
  const { urls, refresh } = useSignedUrls(paths);
  const imageUrl = useCallback((p: string | null) => (p ? urls[p] : undefined), [urls]);

  // ---------------------------------------------------------- save tracking
  const track = useCallback(async <T,>(p: Promise<T>): Promise<T> => {
    writeEpoch.current += 1;
    inflight.current += 1;
    setSave('saving');
    try {
      const r = await p;
      lastFailed.current = false;
      lastFailureTransient.current = false;
      return r;
    } catch (e) {
      lastFailed.current = true;
      lastFailureTransient.current = toAppError(e).code === 'network';
      throw e;
    } finally {
      inflight.current -= 1;
      if (inflight.current === 0) setSave(lastFailed.current ? 'error' : 'saved');
    }
  }, []);

  const mark = (ids: string[], delta: 1 | -1) =>
    ids.forEach((id) => pending.current.set(id, Math.max(0, (pending.current.get(id) ?? 0) + delta)));

  const fail = useCallback((e: unknown, fallback?: string) => {
    const err = toAppError(e);
    toast.push(err.code === 'network' ? 'Not saved. You appear to be offline.' : fallback ?? err.message, 'error');
    if (err.code === 'conflict' || err.code === 'notfound') void load();
  }, [toast, load]);

  const record = (entry: HistoryEntry) => {
    undoStack.current.push(entry);
    if (undoStack.current.length > 50) undoStack.current.shift();
    redoStack.current = [];
    bump();
  };

  // ------------------------------------------------------ activity paging
  const loadMoreActivity = useCallback(async () => {
    if (activityLoading || !activityHasMore) return;
    const loaded = stateRef.current.activity;
    const oldest = loaded[loaded.length - 1];
    if (!oldest) {
      setActivityHasMore(false);
      return;
    }
    setActivityLoading(true);
    try {
      const items = await withRetry(() => api.fetchActivity(boardId, oldest.id));
      dispatch({ type: 'activityPage', items });
      setActivityHasMore(items.length >= api.ACTIVITY_PAGE_SIZE);
    } catch (e) {
      fail(e);
    } finally {
      setActivityLoading(false);
    }
  }, [boardId, activityLoading, activityHasMore, fail]);

  // --------------------------------------------------------- raw mutations
  const rawMove = useCallback(async (id: string, tierId: string | null, position: number) => {
    const cur = stateRef.current.friends[id];
    if (!cur) return;
    mark([id], 1);
    dispatch({ type: 'friend', friend: { ...cur, tier_id: tierId, position }, force: true });
    try {
      const row = await track(withRetry(() => api.moveFriendRow(id, tierId, position)));
      dispatch({ type: 'friend', friend: row });
    } catch (e) {
      dispatch({ type: 'friend', friend: cur, force: true });
      throw e;
    } finally {
      mark([id], -1);
    }
  }, [track]);

  const rawLayout = useCallback(async (moves: LayoutMove[], action: string | null, meta: Record<string, unknown> = {}) => {
    if (!moves.length) return;
    const s = stateRef.current;
    const snapshot = moves.map((m) => s.friends[m.id]).filter((f): f is Friend => !!f);
    const ids = snapshot.map((f) => f.id);
    const byId = new Map(moves.map((m) => [m.id, m]));
    mark(ids, 1);
    dispatch({
      type: 'friends', force: true,
      friends: snapshot.map((f) => ({ ...f, tier_id: byId.get(f.id)!.tier_id, position: byId.get(f.id)!.position })),
    });
    try {
      const requestId = newRequestId();
      await track(withRetry(() => api.applyLayout(boardId, moves, action, meta, requestId)));
    } catch (e) {
      dispatch({ type: 'friends', friends: snapshot, force: true });
      throw e;
    } finally {
      mark(ids, -1);
    }
  }, [boardId, track]);

  // --------------------------------------------------------------- actions
  const placeFriend = useCallback(async (friendId: string, tierId: string | null, index: number) => {
    const f = stateRef.current.friends[friendId];
    if (!f) return;
    const list = (byTierRef.current.get(tierId) ?? []).filter((x) => x.id !== friendId);
    const i = Math.max(0, Math.min(index, list.length));
    if (f.tier_id === tierId) {
      const curIdx = (byTierRef.current.get(tierId) ?? []).findIndex((x) => x.id === friendId);
      if (curIdx === i) return;
    }
    const before = { tier_id: f.tier_id, position: f.position };
    try {
      let prev = list[i - 1]?.position;
      let next = list[i]?.position;
      if (gapTooSmall(prev, next)) {
        // Positions have been halved too many times. Re-space on the server,
        // which locks this container and computes positions from current data;
        // a concurrent move is therefore included or delayed, never erased.
        const rows = await track(withRetry(() => api.respaceTier(boardId, tierId, newRequestId())));
        dispatch({ type: 'friends', friends: rows });
        const fresh = rows
          .filter((x) => x.id !== friendId)
          .sort((a, b) => a.position - b.position || a.created_at.localeCompare(b.created_at));
        const target = Math.max(0, Math.min(index, fresh.length));
        prev = fresh[target - 1]?.position;
        next = fresh[target]?.position;
      }
      const position = positionBetween(prev, next);
      await rawMove(friendId, tierId, position);
      record({
        undo: () => rawMove(friendId, before.tier_id, before.position),
        redo: () => rawMove(friendId, tierId, position),
      });
    } catch (e) {
      fail(e);
    }
  }, [boardId, track, rawMove, fail]);

  const addFriends: BoardActions['addFriends'] = useCallback(async (files, onItem, names) => {
    const uploaded: Array<{ name: string; image_path: string }> = [];
    files.forEach((_, i) => onItem(i, { state: 'queued', progress: 0 }));

    // Best-effort pre-check. The database caps are authoritative; this only
    // stops a batch that is already known not to fit before uploading files.
    const quota = await api.getBoardQuota(boardId).catch(() => null);
    let friendRoom = quota ? Math.max(0, quota.friend_limit - quota.friend_count) : files.length;
    let storageRoom = quota ? Math.max(0, quota.storage_limit - quota.storage_bytes) : Number.POSITIVE_INFINITY;
    let friendWarned = false;
    let storageWarned = false;

    const queue = files.map((file, index) => ({ file, index }));
    const worker = async () => {
      for (let job = queue.shift(); job; job = queue.shift()) {
        const { file, index } = job;
        let reserved = false;
        let reservedBytes = 0;
        // Set once a destination exists. The upload can write the object and
        // then fail or lose its response, so the path may need cleanup even
        // though this file never reached the friend batch.
        let path: string | null = null;
        try {
          if (quota && friendRoom <= 0) {
            if (!friendWarned) {
              toast.push('This board already has the maximum of 500 friends. Remove someone before adding more.', 'error');
              friendWarned = true;
            }
            onItem(index, { state: 'error', progress: 0, error: 'This board is full (500 friends).' });
            continue;
          }
          onItem(index, { state: 'preparing', progress: 0 });
          const img = await prepareImage(file);
          if (quota && img.blob.size > storageRoom) {
            if (!storageWarned) {
              toast.push('This board has reached its 250 MB image limit. Remove some pictures before adding more.', 'error');
              storageWarned = true;
            }
            onItem(index, { state: 'error', progress: 0, error: 'This picture would exceed the 250 MB board limit.' });
            continue;
          }
          if (quota) {
            friendRoom -= 1;
            storageRoom -= img.blob.size;
            reserved = true;
            reservedBytes = img.blob.size;
          }
          const uploadPath = newImagePath(boardId, img.ext);
          path = uploadPath;
          onItem(index, { state: 'uploading', progress: 0 });
          await withRetry(() => uploadImage(uploadPath, img.blob, (p) => onItem(index, { state: 'uploading', progress: p })), 2);
          uploaded.push({ name: names?.[index]?.trim() || friendNameFromFile(file.name), image_path: uploadPath });
          onItem(index, { state: 'done', progress: 1 });
        } catch (e) {
          if (reserved) {
            friendRoom += 1;
            storageRoom += reservedBytes;
          }
          // Never delete from the browser. Queue the path when the object may
          // already exist; the worker re-checks references before deleting.
          if (path) void api.requestStorageCleanup(boardId, [path]).catch(() => undefined);
          onItem(index, { state: 'error', progress: 0, error: toAppError(e).message });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, files.length) }, worker));
    if (!uploaded.length) return 0;

    const unranked = byTierRef.current.get(null) ?? [];
    const base = unranked.length ? unranked[unranked.length - 1].position : 0;
    const items = uploaded.map((u, i) => ({ ...u, position: base + (i + 1) * POSITION_STEP }));
    const requestId = newRequestId();
    try {
      const rows = await track(withRetry(() => api.addFriends(boardId, items, requestId)));
      dispatch({ type: 'friends', friends: rows });
      return rows.length;
    } catch (e) {
      // A retry may have committed rows before the response was lost. Queue the
      // uploads instead of deleting them; the worker skips referenced paths.
      void api.requestStorageCleanup(boardId, uploaded.map((u) => u.image_path)).catch(() => undefined);
      fail(e);
      return 0;
    }
  }, [boardId, track, fail, toast]);

  const addFriendByName: BoardActions['addFriendByName'] = useCallback(async (name) => {
    if (Object.keys(stateRef.current.friends).length >= 500) {
      const err = new AppError('limit', 'This board already has the maximum of 500 friends. Remove someone before adding more.');
      toast.push(err.message, 'error');
      throw err;
    }
    const unranked = byTierRef.current.get(null) ?? [];
    const base = unranked.length ? unranked[unranked.length - 1].position : 0;
    const requestId = newRequestId();
    try {
      const rows = await track(withRetry(() => api.addFriends(boardId, [{ name, image_path: null, position: base + POSITION_STEP }], requestId)));
      dispatch({ type: 'friends', friends: rows });
    } catch (e) {
      fail(e);
      throw e;
    }
  }, [boardId, track, fail, toast]);

  /** expectedVersion is the version the person started editing from, so a concurrent edit is never overwritten silently. */
  const updateFriend: BoardActions['updateFriend'] = useCallback(async (id, patch, expectedVersion) => {
    try {
      const row = await track(withRetry(() => api.updateFriendRow(id, patch, expectedVersion)));
      dispatch({ type: 'friend', friend: row });
    } catch (e) {
      fail(e);
      throw e;
    }
  }, [track, fail]);

  const replaceFriendImage: BoardActions['replaceFriendImage'] = useCallback(async (id, file, onProgress) => {
    const cur = stateRef.current.friends[id];
    if (!cur) return;
    const img = await prepareImage(file);
    const path = newImagePath(boardId, img.ext);
    try {
      await track(uploadImage(path, img.blob, onProgress));
      const row = await track(withRetry(() => api.updateFriendRow(id, { image_path: path }, cur.version)));
      dispatch({ type: 'friend', friend: row });
      return row;
    } catch (e) {
      void api.requestStorageCleanup(boardId, [path]).catch(() => undefined);
      fail(e);
      throw e;
    }
  }, [boardId, track, fail]);

  const removeFriend: BoardActions['removeFriend'] = useCallback(async (id) => {
    const cur = stateRef.current.friends[id];
    if (!cur) return;
    try {
      await track(withRetry(() => api.deleteFriendRow(id)));
      dispatch({ type: 'friendRemoved', id });
    } catch (e) {
      fail(e);
      throw e;
    }
  }, [track, fail]);

  const addTier: BoardActions['addTier'] = useCallback(async (t) => {
    if (stateRef.current.tiers.length >= 30) {
      const err = new AppError('limit', 'This board already has the maximum of 30 tiers. Delete a tier before adding another.');
      toast.push(err.message, 'error');
      throw err;
    }
    const tiers = stateRef.current.tiers;
    const position = (tiers[tiers.length - 1]?.position ?? 0) + 1;
    const requestId = newRequestId();
    try {
      const row = await track(withRetry(() => api.insertTier({ board_id: boardId, ...t, position }, requestId)));
      dispatch({ type: 'tier', tier: row });
    } catch (e) {
      fail(e);
      throw e;
    }
  }, [boardId, track, fail, toast]);

  const updateTier: BoardActions['updateTier'] = useCallback(async (id, patch) => {
    const cur = stateRef.current.tiers.find((t) => t.id === id);
    if (!cur) return;
    const before = { name: cur.name, label: cur.label, color: cur.color };
    dispatch({ type: 'tier', tier: { ...cur, ...patch }, force: true });
    try {
      const row = await track(withRetry(() => api.updateTier(id, patch, cur.version)));
      dispatch({ type: 'tier', tier: row });
      // The version this entry last wrote. Undo/redo send that exact
      // expectation: if another client edited the tier in between, the version
      // no longer matches and the write conflicts instead of silently
      // overwriting the newer remote value.
      let expected = row.version;
      const apply = async (p: typeof before, expectedVersion: number) => {
        const latest = stateRef.current.tiers.find((t) => t.id === id) ?? row;
        dispatch({ type: 'tier', tier: { ...latest, ...p }, force: true });
        try {
          const r = await track(withRetry(() => api.updateTier(id, p, expectedVersion)));
          dispatch({ type: 'tier', tier: r });
          return r;
        } catch (e) {
          // Surface the version that is actually on the client after a rejected
          // write, rather than leaving the optimistic label in place.
          dispatch({ type: 'tier', tier: latest, force: true });
          throw e;
        }
      };
      record({
        undo: async () => { expected = (await apply(before, expected)).version; },
        redo: async () => { expected = (await apply({ ...before, ...patch }, expected)).version; },
      });
    } catch (e) {
      dispatch({ type: 'tier', tier: cur, force: true });
      fail(e);
      throw e;
    }
  }, [track, fail]);

  const removeTier: BoardActions['removeTier'] = useCallback(async (id) => {
    const s = stateRef.current;
    const affected = Object.values(s.friends).filter((f) => f.tier_id === id);
    try {
      await track(withRetry(() => api.deleteTier(id)));
      dispatch({ type: 'friends', force: true, friends: affected.map((f) => ({ ...f, tier_id: null })) });
      dispatch({ type: 'tierRemoved', id });
      // a deleted tier cannot be restored with the same id, so history is cleared to stay correct
      undoStack.current = [];
      redoStack.current = [];
      bump();
    } catch (e) {
      fail(e);
      throw e;
    }
  }, [track, fail]);

  const moveTier: BoardActions['moveTier'] = useCallback(async (id, direction) => {
    const tiers = stateRef.current.tiers;
    const i = tiers.findIndex((t) => t.id === id);
    const j = i + direction;
    if (i < 0 || j < 0 || j >= tiers.length) return;
    const order = tiers.map((t) => t.id);
    [order[i], order[j]] = [order[j], order[i]];
    const prevOrder = tiers.map((t) => t.id);
    const apply = async (ids: string[]) => {
      // The order the server must still hold for this write to be safe. A
      // concurrent reorder changes it and makes this call conflict.
      const expected = stateRef.current.tiers.map((t) => t.id);
      ids.forEach((tid, idx) => {
        const t = stateRef.current.tiers.find((x) => x.id === tid);
        if (t) dispatch({ type: 'tier', tier: { ...t, position: idx + 1 }, force: true });
      });
      const requestId = newRequestId();
      await track(withRetry(() => api.reorderTiers(boardId, ids, expected, requestId)));
    };
    try {
      await apply(order);
      record({ undo: () => apply(prevOrder), redo: () => apply(order) });
    } catch (e) {
      void load();
      fail(e);
    }
  }, [boardId, track, load, fail]);

  const updateBoard: BoardActions['updateBoard'] = useCallback((patch) => {
    const run = async () => {
      const cur = stateRef.current.board;
      if (!cur) return;
      const expected = boardVersion.current ?? cur.version;
      dispatch({ type: 'board', board: { ...cur, ...patch, updated_at: new Date(Date.parse(cur.updated_at) + 1).toISOString() } });
      try {
        const row = await track(withRetry(() => api.updateBoard(boardId, patch, expected)));
        boardVersion.current = row.version;
        dispatch({ type: 'board', board: row });
      } catch (e) {
        dispatch({ type: 'board', board: { ...cur, updated_at: new Date(Date.parse(cur.updated_at) + 2).toISOString() } });
        fail(e);
        throw e;
      }
    };
    // Serialise this client's own metadata edits; a conflict is then always
    // caused by another client, never by our own two rapid edits.
    boardWrite.current = boardWrite.current.then(run, run);
    return boardWrite.current;
  }, [boardId, track, fail]);

  const randomizeUnranked: BoardActions['randomizeUnranked'] = useCallback(async () => {
    const s = stateRef.current;
    const pool = [...(byTierRef.current.get(null) ?? [])];
    if (!pool.length || !s.tiers.length) {
      toast.push(pool.length ? 'Add a tier first.' : 'There are no unranked friends to randomize.', 'info');
      return;
    }
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    const tail = new Map<string, number>();
    s.tiers.forEach((t) => {
      const list = byTierRef.current.get(t.id) ?? [];
      tail.set(t.id, list.length ? list[list.length - 1].position : 0);
    });
    const moves: LayoutMove[] = pool.map((f) => {
      const t = s.tiers[Math.floor(Math.random() * s.tiers.length)];
      const pos = (tail.get(t.id) ?? 0) + POSITION_STEP;
      tail.set(t.id, pos);
      return { id: f.id, tier_id: t.id, position: pos };
    });
    const prev: LayoutMove[] = pool.map((f) => ({ id: f.id, tier_id: null, position: f.position }));
    try {
      await rawLayout(moves, 'layout_applied');
      record({ undo: () => rawLayout(prev, 'layout_applied'), redo: () => rawLayout(moves, 'layout_applied') });
    } catch (e) {
      fail(e);
    }
  }, [rawLayout, toast, fail]);

  const clearRankings: BoardActions['clearRankings'] = useCallback(async () => {
    const s = stateRef.current;
    const ranked = s.tiers.flatMap((t) => byTierRef.current.get(t.id) ?? []);
    if (!ranked.length) return;
    const unranked = byTierRef.current.get(null) ?? [];
    const base = unranked.length ? unranked[unranked.length - 1].position : 0;
    const moves: LayoutMove[] = ranked.map((f, i) => ({ id: f.id, tier_id: null, position: base + (i + 1) * POSITION_STEP }));
    const prev: LayoutMove[] = ranked.map((f) => ({ id: f.id, tier_id: f.tier_id, position: f.position }));
    try {
      await rawLayout(moves, 'layout_applied');
      record({ undo: () => rawLayout(prev, 'layout_applied'), redo: () => rawLayout(moves, 'layout_applied') });
    } catch (e) {
      fail(e);
    }
  }, [rawLayout, fail]);

  const undo = useCallback(async () => {
    const e = undoStack.current.pop();
    if (!e) return;
    bump();
    try { await e.undo(); redoStack.current.push(e); } catch (err) { undoStack.current.push(e); fail(err); }
    bump();
  }, [fail]);

  const redo = useCallback(async () => {
    const e = redoStack.current.pop();
    if (!e) return;
    bump();
    try { await e.redo(); undoStack.current.push(e); } catch (err) { redoStack.current.push(e); fail(err); }
    bump();
  }, [fail]);

  const actions = useMemo<BoardActions>(() => ({
    placeFriend, addFriends, addFriendByName, updateFriend, replaceFriendImage, removeFriend, addTier, updateTier, removeTier, moveTier,
    updateBoard, randomizeUnranked, clearRankings, undo, redo,
    resync: () => { resetEphemeral(); return load(true); },
  }), [placeFriend, addFriends, addFriendByName, updateFriend, replaceFriendImage, removeFriend, addTier, updateTier, removeTier, moveTier,
    updateBoard, randomizeUnranked, clearRankings, undo, redo, load, resetEphemeral]);

  const value: BoardCtx = {
    boardId, state, loading: state.status === 'loading', role, canEdit, isOwner: role === 'owner',
    tiers: state.tiers, friendsByTier, friendCount: Object.keys(state.friends).length,
    imageUrl, refreshImage: refresh, connection, save, presence, cursors, remoteDrags, sendCursor, sendDrag,
    canUndo: undoStack.current.length > 0, canRedo: redoStack.current.length > 0,
    activityHasMore, activityLoading, loadMoreActivity, actions,
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useBoard(): BoardCtx {
  const v = useContext(Ctx);
  if (!v) throw new Error('useBoard must be used inside BoardProvider');
  return v;
}

function friendNameFromFile(filename: string): string {
  const base = filename.replace(/\.[^.]+$/, '').replace(/[_\-.]+/g, ' ').replace(/\s+/g, ' ').trim();
  const name = base ? base.charAt(0).toUpperCase() + base.slice(1) : 'Friend';
  return name.slice(0, 60);
}
