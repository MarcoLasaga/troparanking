import { useSyncExternalStore } from 'react';
import type { RemoteCursor, RemoteDrag } from '@/types';

/**
 * Cursor and drag previews arrive many times per second. Keeping them in React
 * state on `BoardProvider` would re-render the entire board on every frame, so
 * they live in a tiny external store instead. Only the overlay components
 * subscribe, and the snapshot keeps its identity when nothing changed.
 */
export interface EphemeralState {
  cursors: RemoteCursor[];
  remoteDrags: RemoteDrag[];
}

const EMPTY: EphemeralState = { cursors: [], remoteDrags: [] };

let snapshot: EphemeralState = EMPTY;
const listeners = new Set<() => void>();
let scheduled = false;

export function getEphemeralState(): EphemeralState {
  return snapshot;
}

export function subscribeEphemeral(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emit(): void {
  for (const listener of listeners) listener();
}

/** Coalesce bursts from several peers into at most one React repaint per frame. */
function scheduleEmit(): void {
  if (scheduled) return;
  scheduled = true;
  const run = () => {
    scheduled = false;
    emit();
  };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
  else queueMicrotask(run);
}

/**
 * Apply a transition. The updater must return its argument unchanged when the
 * value is identical; that keeps `snapshot` stable and skips React re-renders.
 */
export function updateEphemeral(update: (current: EphemeralState) => EphemeralState): void {
  const next = update(snapshot);
  if (next === snapshot) return;
  snapshot = next;
  scheduleEmit();
}

/** Drop every preview, e.g. on a resync, reconnect, board switch, or unmount. */
export function resetEphemeral(): void {
  updateEphemeral(() => EMPTY);
}

export function useEphemeral(): EphemeralState {
  return useSyncExternalStore(subscribeEphemeral, getEphemeralState, getEphemeralState);
}
