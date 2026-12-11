/**
 * Rollout kill switches for live cursors and remote drag previews.
 *
 * `VITE_LIVE_COLLABORATION=off` is the deploy-wide switch: set it in the build
 * environment and redeploy. `localStorage['ranked.live-collaboration'] = 'off'`
 * turns the layer off for one browser without a redeploy. Both leave presence,
 * Postgres Changes, and every mutation path untouched.
 */
export const LIVE_COLLABORATION_STORAGE_KEY = 'ranked.live-collaboration';

/** Read once per subscription. Callers that toggle the value must reload the page. */
export function isLiveCollaborationEnabled(): boolean {
  if (import.meta.env.VITE_LIVE_COLLABORATION === 'off') return false;
  try {
    return window.localStorage.getItem(LIVE_COLLABORATION_STORAGE_KEY) !== 'off';
  } catch {
    // A blocked/partitioned storage API should not disable the feature.
    return true;
  }
}
