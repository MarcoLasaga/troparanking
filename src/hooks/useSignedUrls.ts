import { useCallback, useEffect, useRef, useState } from 'react';
import { signPaths } from '@/lib/images';

const REFRESH_AFTER_MS = 50 * 60 * 1000;

/** Keeps short-lived signed URLs for private storage paths fresh. */
export function useSignedUrls(paths: string[]) {
  const [urls, setUrls] = useState<Record<string, string>>({});
  const [tick, setTick] = useState(0);
  const signedAt = useRef<Record<string, number>>({});
  const inflight = useRef<Set<string>>(new Set());
  const key = paths.slice().sort().join('|');

  useEffect(() => {
    const missing = paths.filter((p) => !urls[p] && !inflight.current.has(p));
    if (!missing.length) return;
    missing.forEach((p) => inflight.current.add(p));
    signPaths(missing)
      .then((res) => {
        const now = Date.now();
        Object.keys(res).forEach((p) => (signedAt.current[p] = now));
        setUrls((u) => ({ ...u, ...res }));
      })
      .catch(() => { /* retried by the interval below */ })
      .finally(() => missing.forEach((p) => inflight.current.delete(p)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, tick, urls]);

  useEffect(() => {
    const id = window.setInterval(() => {
      const now = Date.now();
      setUrls((u) => {
        const next: Record<string, string> = {};
        let changed = false;
        for (const [p, url] of Object.entries(u)) {
          if (now - (signedAt.current[p] ?? 0) > REFRESH_AFTER_MS) changed = true;
          else next[p] = url;
        }
        return changed ? next : u;
      });
      setTick((t) => t + 1);
    }, 20000);
    return () => window.clearInterval(id);
  }, []);

  /** Forces a fresh signature (used when an <img> fails to load, e.g. an expired URL). */
  const refresh = useCallback((path: string) => {
    setUrls((u) => {
      if (!(path in u)) return u;
      const next = { ...u };
      delete next[path];
      return next;
    });
  }, []);

  return { urls, refresh };
}
