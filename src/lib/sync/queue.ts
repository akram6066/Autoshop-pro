/**
 * Offline sync queue — public entry point. Import queue functions from here.
 *
 * This file: enqueue() and cross-tab coordination. Everything else lives in a
 * focused module and is re-exported below, so existing imports keep working:
 *
 *   lib/sync/flush.ts             flushQueue(): send own pending entries
 *   lib/sync/flushResults.ts      how server results update queue rows
 *   lib/sync/flushLock.ts         local + cross-tab flush lock, channel
 *   lib/sync/ownEntries.ts        retry, counts, sign-out helpers
 *   lib/sync/syncProtocol.ts      response classification + wire payloads
 *   lib/sync/ownership.ts         who may sync / discard (SyncNotAuthorizedError)
 *   lib/sync/discard.ts           owner-only discard + local rollback
 *   lib/sync/quarantineExport.ts  owner-only export of held entries
 *   lib/sync/recovery*.ts         owner-reviewed recovery of held entries
 */
import { getDb } from "@/lib/db/instance";
import type { SyncCommandType } from "@/types/app";
import { resolveEnqueueOwner } from "@/lib/sync/ownership";
import { isQuarantinedEntry } from "@/lib/sync/quarantineMarkers";
import {
  clearRemoteFlush,
  getChannel,
  isFlushBusy,
  markRemoteFlush,
  type SyncChannelMessage,
} from "@/lib/sync/flushLock";
import { flushQueue } from "@/lib/sync/flush";

export { flushQueue } from "@/lib/sync/flush";
export { closeChannel } from "@/lib/sync/flushLock";
export {
  retryFailed,
  retryFailedCommand,
  getQueueCounts,
  countOwnUnsynced,
  isFlushInProgress,
  flushAllOwnQueues,
  flushOtherOwnQueues,
  getOtherShopQueues,
  type OtherShopQueue,
} from "@/lib/sync/ownEntries";
export { SyncNotAuthorizedError } from "@/lib/sync/ownership";
export {
  exportOwnEntries,
  retryOtherShop,
  type OwnEntriesExport,
} from "@/lib/sync/otherShops";
export {
  discardFailedCommand,
  clearFailed,
  type DiscardOutcome,
  type ClearFailedSummary,
} from "@/lib/sync/discard";
export { MovementDiscardBlockedError } from "@/lib/sync/movementOutcome";
export {
  exportQuarantinedEntries,
  type QuarantineExport,
} from "@/lib/sync/quarantineExport";
export {
  RecoveryError,
  approveRecovery,
  dismissFailedRecovery,
  reviewRecovery,
  type RecoveryConfirmation,
  type RecoveryReview,
} from "@/lib/sync/recoveryApproval";
export { reconcileRecoveries } from "@/lib/sync/recoveryOutcomes";

// ─── Enqueue ──────────────────────────────────────────────────────────────────

/**
 * Write a mutation to the local sync queue.
 * Pass `{ triggerFlush: false }` when calling inside an outer Dexie transaction,
 * then call `notifyQueueChanged(shopId)` once the transaction commits.
 */
export async function enqueue(
  shopId: string,
  command: SyncCommandType,
  payload: Record<string, unknown>,
  options?: { triggerFlush?: boolean; id?: string },
): Promise<string> {
  const db = getDb();
  const now = new Date().toISOString();
  const id = options?.id ?? crypto.randomUUID();

  // Synchronous on purpose: enqueue often runs inside a Dexie transaction.
  // No resolvable owner => quarantine (kept, never synced), never a guess.
  const owner = resolveEnqueueOwner();

  // A caller-supplied id (e.g. TRANSFER_STOCK uses its transferId) must never
  // overwrite a quarantined entry: put() would replace it with an owned,
  // pending row and so promote it. (Dexie-only read: safe inside the caller's
  // transaction, which already includes sync_queue.)
  if (options?.id) {
    const existing = await db.sync_queue.get(id);
    if (existing && isQuarantinedEntry(existing)) {
      throw new Error(
        "This operation is held for review and cannot be queued again.",
      );
    }
  }

  await db.sync_queue.put({
    id, // Idempotency key
    shop_id: shopId,
    command,
    payload,
    status: owner ? "pending" : "quarantined",
    error: null,
    attempts: 0,
    created_at: now,
    user_id: owner?.userId ?? null,
    ...(owner
      ? { owner_source: owner.source }
      : { quarantined_from: "pending", quarantine_reason: "owner_unknown" }),
  });

  if (options?.triggerFlush !== false) {
    notifyQueueChanged(shopId);
  }

  return id;
}

/** Tell other tabs about a new entry and flush now if online. */
export function notifyQueueChanged(shopId: string): void {
  getChannel()?.postMessage({
    type: "QUEUED",
    shopId,
  } satisfies SyncChannelMessage);
  if (typeof navigator !== "undefined" && navigator.onLine) {
    flushQueue(shopId).catch(console.warn);
  }
}

// ─── Cross-tab coordination ───────────────────────────────────────────────────

export function listenForCrossTabSync(shopId: string): () => void {
  const channel = getChannel();
  if (!channel) return () => {};

  const handler = (event: MessageEvent) => {
    if (event.data?.shopId !== shopId) return;

    // FLUSH_START / FLUSH_END only ever touch the OTHER tab's advisory lock,
    // never this tab's own in-flight flush.
    if (event.data.type === "FLUSH_START") {
      markRemoteFlush();
    } else if (event.data.type === "FLUSH_END") {
      clearRemoteFlush();
    } else if (event.data.type === "QUEUED") {
      if (navigator.onLine && !isFlushBusy()) {
        flushQueue(shopId).catch(console.warn);
      }
    }
  };

  channel.addEventListener("message", handler);
  return () => channel.removeEventListener("message", handler);
}
