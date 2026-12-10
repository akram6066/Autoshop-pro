/**
 * flushQueue(): send the authenticated user's pending entries for one shop
 * to /api/sync, in creation order, in chunks, holding the flush lock.
 *
 * Only the live Supabase session user may sync, and only entries they
 * created; /api/sync re-checks owner_user_id against its own auth cookie.
 * Quarantined entries are never selected (see legacyOwnership.ts).
 */
import { getDb } from "@/lib/db/instance";
import { captureException } from "@/lib/monitoring/sentry";
import type { SyncCommand } from "@/types/app";
import { getAuthenticatedUserId } from "@/lib/sync/ownership";
import {
  isTransientHttpStatus,
  stripInternalMeta,
} from "@/lib/sync/syncProtocol";
import { withFlushLock } from "@/lib/sync/flushLock";
import { isQuarantinedEntry } from "@/lib/sync/quarantineMarkers";
import { isRecoveryEntry, wireIdOf } from "@/lib/sync/recoveryProtocol";
import { reconcileRecoveries } from "@/lib/sync/recoveryOutcomes";
import {
  applyFailedResult,
  countFailedAttempt,
  failEntries,
  holdEntries,
  markMovementAttempts,
  markSynced,
  type SyncResult,
} from "@/lib/sync/flushResults";

const CHUNK_SIZE = 40;

/**
 * The /api/sync 403 body when the caller is confirmed not (or no longer) a
 * member of the shop: permanent. Any other 403 (no code) stays temporary.
 */
async function notAMemberReason(response: Response): Promise<string | null> {
  if (response.status !== 403) return null;
  try {
    const body = (await response.json()) as { code?: unknown; error?: unknown };
    if (body?.code !== "not_a_member") return null;
    return typeof body.error === "string" && body.error
      ? body.error
      : "You are no longer a member of this shop.";
  } catch {
    return null;
  }
}

export async function flushQueue(shopId: string): Promise<void> {
  await withFlushLock(shopId, () => doFlush(shopId));
}

/**
 * The command as sent on the wire: internal metadata stripped, and the
 * OPERATION id (wireIdOf: the queue key, or the ORIGINAL id for a recovery
 * entry) used as `id` and as idempotency_key (also inside sale / movement
 * payloads). A recovery entry also carries a `recovery` block, which the
 * server only honours from a verified owner (see /api/sync).
 */
export function toWireCommand(c: SyncCommand) {
  const wid = wireIdOf(c);
  const wirePayload = stripInternalMeta(c.payload);
  const sale = wirePayload.sale as Record<string, unknown> | undefined;
  const movement = wirePayload.movement as Record<string, unknown> | undefined;
  return {
    id: wid,
    owner_user_id: c.user_id,
    command: c.command,
    payload: {
      ...wirePayload,
      idempotency_key: wid,
      ...(c.command === "RECORD_SALE" && sale
        ? { sale: { ...sale, idempotency_key: wid } }
        : {}),
      ...(c.command === "RECORD_INVENTORY_MOVEMENT" && movement
        ? {
            movement: {
              ...movement,
              idempotency_key: movement.idempotency_key || wid,
            },
          }
        : {}),
    },
    created_at: c.created_at,
    ...(isRecoveryEntry(c)
      ? { recovery: { legacy_actor_id: c.recovery_legacy_actor_id ?? null } }
      : {}),
  };
}

/**
 * The signed-in user's pending entries for the shop, oldest first. An entry
 * with any quarantine marker is never sent, even if its status / user_id
 * were edited (see quarantineMarkers.ts).
 */
async function ownPendingEntries(
  shopId: string,
  ownerId: string,
): Promise<SyncCommand[]> {
  return (
    await getDb()
      .sync_queue.where("[shop_id+status]")
      .equals([shopId, "pending"])
      .sortBy("created_at")
  ).filter((c) => c.user_id === ownerId && !isQuarantinedEntry(c));
}

async function doFlush(shopId: string): Promise<void> {
  const ownerId = await getAuthenticatedUserId();
  if (!ownerId) return;

  // Bring recovery entries and their originals back in step first (normally a
  // no-op: both rows are written in one transaction).
  // A failure here must not block ordinary entries: report it and carry on.
  // Recovery rows are left exactly as they were; the next flush retries.
  try {
    await reconcileRecoveries(shopId);
  } catch (err) {
    captureException(err, { context: "reconcileRecoveries", shopId });
  }

  // One request carries each OPERATION id once. Results come back keyed by
  // that id, so two entries sharing it could not be told apart: the later
  // one simply waits for the next flush.
  const seenOperations = new Set<string>();
  const pending = (await ownPendingEntries(shopId, ownerId)).filter((e) => {
    const wid = wireIdOf(e);
    if (seenOperations.has(wid)) return false;
    seenOperations.add(wid);
    return true;
  });
  if (pending.length === 0) return;

  let anyInventoryReconciled = false;

  for (let i = 0; i < pending.length; i += CHUNK_SIZE) {
    const chunk = pending.slice(i, i + CHUNK_SIZE);

    try {
      // Inventory movements: note that this send is on the wire BEFORE it goes,
      // so a discard can tell "answer never processed" from "attempt over".
      await markMovementAttempts(chunk);

      let response: Response;
      try {
        response = await fetch("/api/sync", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            shop_id: shopId,
            commands: chunk.map(toWireCommand),
          }),
        });
      } catch (networkErr) {
        // Network failure: nothing reached the server. Keep everything pending
        // without counting an attempt, and stop this flush.
        console.warn("[sync] network error, holding queue:", networkErr);
        await holdEntries(pending.slice(i), "Waiting for network connection");
        break;
      }

      if (!response.ok) {
        const notAMember = await notAMemberReason(response);
        if (notAMember) {
          // Membership revoked: permanent. Fail the rest of this shop's queue
          // visibly instead of re-sending it forever.
          await failEntries(pending.slice(i), notAMember);
          break;
        }
        if (isTransientHttpStatus(response.status)) {
          // Auth (401/403), throttling or server outage: not the commands'
          // fault. Hold the rest of the queue without exhausting retries.
          await holdEntries(
            pending.slice(i),
            `Sync paused by the server (HTTP ${response.status}); will retry`,
          );
          break;
        }
        throw new Error(`Sync failed with status: ${response.status}`);
      }

      const { results } = (await response.json()) as {
        results: SyncResult[];
      };

      // The server answers with OPERATION ids; map each back to its queue
      // row (the local key differs for a recovery entry).
      for (const res of results) {
        const entry = chunk.find((c) => wireIdOf(c) === res.id);
        if (!entry) continue;
        if (res.success) {
          if (await markSynced(entry)) anyInventoryReconciled = true;
        } else {
          await applyFailedResult(entry, res);
        }
      }
    } catch (err) {
      console.warn("[sync] chunk flush error:", err);
      captureException(err, { context: "flushQueue", shopId });
      await countFailedAttempt(
        chunk,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  if (anyInventoryReconciled && typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent("autoshop_sync_reconciled", { detail: { shopId } }),
    );
  }
}
