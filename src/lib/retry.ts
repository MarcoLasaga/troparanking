import { AppError, toAppError } from './errors';

/** Retries only transient network failures, with exponential backoff. */
export async function withRetry<T>(fn: () => Promise<T>, retries = 3, baseMs = 500): Promise<T> {
  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (e) {
      const err: AppError = toAppError(e);
      if (err.code !== 'network' || attempt >= retries) throw err;
      await new Promise((r) => setTimeout(r, baseMs * 2 ** attempt));
      attempt += 1;
    }
  }
}
