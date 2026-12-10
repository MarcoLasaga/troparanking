import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { localRuntime } from './runtime';

/**
 * Node-only admin client for test fixtures.
 *
 * It speaks to the same Postgres database as the browser (through PostgREST)
 * with the service-role key, so RLS does not hide rows from assertions. Keep
 * this module out of `src/`: the service-role key must never enter the Vite
 * bundle.
 */
let cached: SupabaseClient | null = null;

export function admin(): SupabaseClient {
  if (cached) return cached;
  const runtime = localRuntime();
  cached = createClient(runtime.apiUrl, runtime.serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return cached;
}

type Match = Record<string, string | number | boolean | null>;

// The PostgREST builder's generic types change with filters, so keep this small
// adapter intentionally loose.
function withMatch(query: any, match: Match): any {
  let next = query;
  for (const [column, value] of Object.entries(match)) {
    next = value === null ? next.is(column, null) : next.eq(column, value);
  }
  return next;
}

/** SELECT * from a table with equality filters, using the service-role client. */
export async function selectRows<T>(table: string, match: Match = {}): Promise<T[]> {
  const { data, error } = await withMatch(admin().from(table).select('*'), match);
  if (error) throw new Error(`${table} select failed: ${error.message}`);
  return (data ?? []) as T[];
}

/** Exact row count from a table with equality filters. */
export async function countRows(table: string, match: Match = {}): Promise<number> {
  const { count, error } = await withMatch(
    admin().from(table).select('*', { count: 'exact', head: true }),
    match,
  );
  if (error) throw new Error(`${table} count failed: ${error.message}`);
  return count ?? 0;
}

export async function deleteBoard(boardId: string): Promise<void> {
  const { error } = await admin().from('boards').delete().eq('id', boardId);
  if (error) throw new Error(`Could not delete board ${boardId}: ${error.message}`);
}

export async function deleteUser(userId: string): Promise<void> {
  const { error } = await admin().auth.admin.deleteUser(userId);
  if (error) throw new Error(`Could not delete auth user ${userId}: ${error.message}`);
}

/**
 * Best-effort cleanup for a guest-owned board. Deleting the auth user cascades
 * boards, tiers, friends and memberships; deleting the board first makes the
 * intent explicit and keeps cleanup safe if the user id is already gone.
 */
export async function cleanupBoardAndUser(boardId: string | null, userId: string | null): Promise<void> {
  if (boardId) {
    await deleteBoard(boardId).catch((error) => console.warn(`[e2e] ${String(error)}`));
  }
  if (userId) {
    await deleteUser(userId).catch((error) => console.warn(`[e2e] ${String(error)}`));
  }
}
