/** One id per user action; reuse it for every retry of that action. */
export function newRequestId(): string {
  return crypto.randomUUID();
}
