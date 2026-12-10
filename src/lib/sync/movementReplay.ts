/**
 * Resolves an UNKNOWN-OUTCOME inventory movement by asking the server again,
 * with the exact original command: same operation id, same movement id, same
 * idempotency key, same payload (toWireCommand, as the flush sends it).
 *
 * Why this is the only accepted evidence: record_inventory_movement answers a
 * replay of an already-applied movement with success BEFORE any content rule
 * (and re-checks under the product lock), and applies a movement at most once
 * per id / (shop, key). So the server's answer to the replay is authoritative:
 *
 *   applied    the server holds this movement (applied now, or by an earlier
 *              request): it is recorded, local stock must NOT be reversed
 *   refused    the server answered with a refusal that depends only on the
 *              movement's own payload (PROVEN_NOT_RECORDED_REFUSALS): it was
 *              never recorded and never can be
 *   uncertain  anything else (no answer, unreadable answer, HTTP error, a
 *              temporary / authorization / opaque error): still unknown
 *
 * Nothing here looks at a clock or at the ledger. The result of a replay that
 * is not `applied` or `refused` changes nothing.
 */
import type { SyncCommand } from "@/types/app";
import { getAuthenticatedUserId } from "@/lib/sync/ownership";
import { wireIdOf } from "@/lib/sync/recoveryProtocol";
import { toWireCommand } from "@/lib/sync/flush";
import { classifyMovementResult } from "@/lib/sync/movementOutcome";
import type { SyncResult } from "@/lib/sync/flushResults";

const REPLAY_TIMEOUT_MS = 30_000;

export type ReplayOutcome =
  | { kind: "applied" }
  | { kind: "refused"; error: string }
  | { kind: "uncertain"; reason: string };

const uncertain = (reason: string): ReplayOutcome => ({
  kind: "uncertain",
  reason,
});

export async function replayMovement(
  entry: SyncCommand,
): Promise<ReplayOutcome> {
  // The server only runs a command for the user who queued it.
  const me = await getAuthenticatedUserId();
  if (!me || me !== entry.user_id) {
    return uncertain(
      "only the person who recorded this can ask the server about it; they must sign in",
    );
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REPLAY_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch("/api/sync", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        shop_id: entry.shop_id,
        commands: [toWireCommand(entry)],
      }),
    });
  } catch {
    return uncertain("the server did not answer");
  } finally {
    clearTimeout(timer);
  }
  if (!response || response.ok !== true) {
    return uncertain(
      `the server answered with an error (HTTP ${response?.status ?? "unknown"})`,
    );
  }

  let results: SyncResult[];
  try {
    const body = (await response.json()) as { results?: unknown };
    if (!Array.isArray(body.results)) throw new Error("no results");
    results = body.results as SyncResult[];
  } catch {
    return uncertain("the server's answer could not be read");
  }

  const res = results.find((r) => r?.id === wireIdOf(entry));
  if (!res)
    return uncertain("the server's answer did not mention this operation");
  if (res.success === true) return { kind: "applied" };

  // Only a refusal that depends on nothing but the movement's own payload proves
  // it was never recorded (movementOutcome.ts). Any other refusal ("Insufficient
  // stock", "Product not found", ...) is true only as of this moment: an earlier
  // request that is still outstanding may commit once the data changes. A
  // temporary failure, an owner mismatch, an authorization refusal and any
  // opaque error prove nothing either.
  if (res.transient === true || res.code === "owner_mismatch") {
    return uncertain(res.error || "the server could not process it right now");
  }
  if (classifyMovementResult(res) === "refused") {
    return { kind: "refused", error: res.error ?? "" };
  }
  if (!res.code && res.error) {
    return uncertain(
      `the server refused it ("${res.error}"), but a refusal like that depends on current data and does not prove an earlier request will never be recorded`,
    );
  }
  return uncertain(res.error || "the server's answer was not definite");
}
