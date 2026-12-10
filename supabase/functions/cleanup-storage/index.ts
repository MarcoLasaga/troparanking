// Storage cleanup worker.
//
// Invoked by a scheduler with a shared secret. It claims rows from
// public.storage_cleanup_queue, verifies the object is no longer referenced by
// friends.image_path, deletes it through the Storage API with the service role,
// and records the result. Safe to run concurrently: claim uses SKIP LOCKED.

import { createClient } from 'npm:@supabase/supabase-js@2';

const BUCKET_FALLBACK = 'friend-images';
const BATCH_SIZE = clamp(Number(Deno.env.get('CLEANUP_BATCH_SIZE') ?? 50), 1, 200);
const MAX_BATCHES = clamp(Number(Deno.env.get('CLEANUP_MAX_BATCHES') ?? 5), 1, 20);
const RECONCILE_BATCH = clamp(Number(Deno.env.get('CLEANUP_RECONCILE_BATCH') ?? 200), 1, 1000);

interface CleanupJob {
  id: number;
  bucket_id: string;
  object_path: string;
}

function clamp(value: number, min: number, max: number): number {
  const n = Number.isFinite(value) ? Math.trunc(value) : min;
  return Math.max(min, Math.min(max, n));
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function wantsReconcile(req: Request): Promise<boolean> {
  const flag = new URL(req.url).searchParams.get('reconcile');
  if (flag === '1' || flag === 'true') return true;
  const contentType = req.headers.get('content-type') ?? '';
  if (!contentType.includes('application/json')) return false;
  const body = (await req.json().catch(() => null)) as { reconcile?: unknown } | null;
  return body?.reconcile === true || body?.reconcile === '1';
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

  const expected = Deno.env.get('CLEANUP_SECRET') ?? '';
  const provided = req.headers.get('x-cleanup-secret') ?? '';
  if (!expected || !safeEqual(expected, provided)) return json({ error: 'forbidden' }, 403);

  const url = Deno.env.get('SUPABASE_URL');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !serviceKey) return json({ error: 'missing_supabase_environment' }, 500);

  const supabase = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  let processed = 0;
  let deleted = 0;
  let skipped = 0;
  let failed = 0;
  let reconciled = 0;

  const mark = async (id: number, error?: string) => {
    const args = error ? { p_id: id, p_error: error } : { p_id: id };
    const { error: rpcError } = await supabase.rpc('complete_storage_cleanup', args);
    if (rpcError) console.error('complete_storage_cleanup failed', id, rpcError.message);
  };

  try {
    if (await wantsReconcile(req)) {
      const { data, error } = await supabase.rpc('enqueue_orphaned_storage_objects', {
        p_limit: RECONCILE_BATCH,
      });
      if (error) {
        console.error('enqueue_orphaned_storage_objects failed', error.message);
        return json({ error: error.message, reconciled, processed, deleted, skipped, failed }, 500);
      }
      reconciled = Number(data ?? 0);
      console.log('cleanup-storage reconciled', { reconciled });
    }

    for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
      const { data, error } = await supabase.rpc('claim_storage_cleanup', { p_limit: BATCH_SIZE });
      if (error) {
        console.error('claim_storage_cleanup failed', error.message);
        return json({ error: error.message, reconciled, processed, deleted, skipped, failed }, 500);
      }

      const jobs = (data ?? []) as CleanupJob[];
      if (jobs.length === 0) break;

      for (const job of jobs) {
        processed += 1;
        try {
          // A path can be re-referenced after it was queued (undo, re-link, retry).
          const { count, error: refError } = await supabase
            .from('friends')
            .select('id', { count: 'exact', head: true })
            .eq('image_path', job.object_path);

          if (refError || count === null) {
            failed += 1;
            await mark(job.id, `reference check: ${refError?.message ?? 'count unavailable'}`);
            continue;
          }
          if (count > 0) {
            skipped += 1;
            await mark(job.id);
            continue;
          }

          const { error: removeError } = await supabase.storage
            .from(job.bucket_id || BUCKET_FALLBACK)
            .remove([job.object_path]);

          if (removeError) {
            failed += 1;
            await mark(job.id, removeError.message);
          } else {
            deleted += 1;
            await mark(job.id);
          }
        } catch (error) {
          failed += 1;
          await mark(job.id, message(error));
        }
      }
    }
  } catch (error) {
    console.error('cleanup-storage failed', error);
    return json({ error: message(error), reconciled, processed, deleted, skipped, failed }, 500);
  }

  console.log('cleanup-storage finished', { reconciled, processed, deleted, skipped, failed });
  return json({ reconciled, processed, deleted, skipped, failed });
});
