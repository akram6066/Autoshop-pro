/**
 * /api/sync protocol helpers (pure, no I/O): how server responses are
 * classified (transient vs. permanent) and how queue payloads are cleaned
 * before they go on the wire or into an export.
 */

/**
 * Whole-batch HTTP statuses caused by infrastructure or authentication, not by
 * the commands themselves. Entries stay pending and attempts are NOT counted.
 */
export function isTransientHttpStatus(status: number): boolean {
  return (
    status === 401 ||
    status === 403 ||
    status === 408 ||
    status === 425 ||
    status === 429 ||
    status >= 500
  );
}

/** Per-command errors that indicate infrastructure trouble, not bad data. */
export function isTransientCommandError(message?: string): boolean {
  if (!message) return false;
  return /rpc timeout|timed out|failed to fetch|fetch failed|network ?error|network request failed|econnreset|service unavailable/i.test(
    message,
  );
}

const INTERNAL_PAYLOAD_KEYS = new Set([
  "__localDeltaApplied",
  "__appliedDeltas",
  "__rolledBack",
]);

export function stripInternalMeta(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (!INTERNAL_PAYLOAD_KEYS.has(key)) {
      cleaned[key] = value;
    }
  }
  return cleaned;
}

/**
 * Deterministic business/validation rejections should surface to the user
 * immediately as "failed" rather than burning 5 blind retry cycles.
 */
export function isDeterministicBusinessError(message?: string): boolean {
  if (!message) return false;
  return /insufficient stock|not found|not authorized|forbidden|archived|are the same|different size\/variant|conflict|invalid|validation failed|does not belong|choose |already voided|greater than 0|too long/i.test(
    message,
  );
}
