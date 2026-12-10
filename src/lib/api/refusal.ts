/**
 * Was a failed Supabase RPC call a DEFINITIVE refusal (the database ran the
 * function and said no), or is the outcome AMBIGUOUS (the request may or may
 * not have been applied)?
 *
 * Definitive: a PostgreSQL SQLSTATE (5 characters) outside the transient
 * classes, e.g. 22023 (invalid parameter), 42501 (not allowed), 23505
 * (conflict), P0001 (raised exception), 55000.
 *
 * Ambiguous, so a caller that has a STABLE id may queue the same request
 * again instead of giving up (the server's idempotency makes the retry safe):
 *   - no SQLSTATE at all: network failure, gateway / proxy errors (502, 503,
 *     504 with an HTML or text body), PostgREST errors (PGRST…), aborted
 *     requests;
 *   - transient classes: 08 connection, 40 serialization / deadlock, 53 out of
 *     resources, 57 statement timeout / admin shutdown, 58 system error, XX
 *     internal. These match the server's own transient list in
 *     api/sync/_lib/runSyncCommand.ts.
 */
const SQLSTATE = /^[0-9A-Z]{5}$/;
const AMBIGUOUS_CLASSES = new Set(["08", "40", "53", "57", "58", "XX"]);

export function isDefinitiveRefusal(
  error: { code?: unknown } | null | undefined,
): boolean {
  const code = typeof error?.code === "string" ? error.code : "";
  if (!SQLSTATE.test(code)) return false;
  return !AMBIGUOUS_CLASSES.has(code.slice(0, 2));
}
