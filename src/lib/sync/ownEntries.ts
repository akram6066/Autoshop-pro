/**
 * Queue actions that only ever touch the CURRENT user's own entries:
 * retry, badge counts, and the sign-out helpers. Other users' entries, and
 * quarantined entries (any marker, whatever their status / user_id were
 * edited to), are never retried, counted or flushed.
 */
import { getDb } from "@/lib/db/instance";
import {
  getAuthenticatedUserId,
  getDisplayOwnerId,
} from "@/lib/sync/ownership";
import { isFlushBusy, waitForFlushIdle } from "@/lib/sync/flushLock";
import { flushQueue } from "@/lib/sync/flush";
import { isQuarantinedEntry } from "@/lib/sync/quarantineMarkers";
import {
  isFailedRecoveryEntry,
  isRecoveryEntry,
} from "@/lib/sync/recoveryProtocol";
import type { SyncCommand } from "@/types/app";

/** An entry of `userId` that is not quarantined. */
const isOwnLiveEntry = (e: SyncCommand, userId: string): boolean =>
  e.user_id === userId && !isQuarantinedEntry(e);

/** Owner for local retry actions: the live session user, else the display owner. */
async function currentActorId(): Promise<string | null> {
  return (await getAuthenticatedUserId()) ?? getDisplayOwnerId();
}

// A FAILED recovery attempt (isFailedRecoveryEntry) is not "unsynced work" and
// not a normal failure: nothing can retry or discard it, and its original stays
// held (kept across sign-out) with the reason, in Held operations. A PENDING
// recovery entry is real unsynced work and is counted like any pending entry.
const isFailedRecovery = isFailedRecoveryEntry;

/**
 * Entries the "Retry" actions may reset: the user's own live entries, EXCEPT
 * recovery entries. A failed recovery is never retried by a button: a
 * conflict is terminal, and any other permanent failure needs an owner's
 * explicit re-approval (recoveryApproval.ts).
 */
const isRetryable = (e: SyncCommand, userId: string): boolean =>
  isOwnLiveEntry(e, userId) && !isRecoveryEntry(e);

const resetToPending = { status: "pending", attempts: 0, error: null } as const;

// ─── Retry ────────────────────────────────────────────────────────────────────

/** Retry the CURRENT user's failed entries only. */
export async function retryFailed(shopId: string): Promise<void> {
  const db = getDb();
  const actorId = await currentActorId();
  if (!actorId) return;
  const failed = (
    await db.sync_queue
      .where("[shop_id+status]")
      .equals([shopId, "failed"])
      .toArray()
  ).filter((entry) => isRetryable(entry, actorId));

  await Promise.all(
    failed.map((entry) => db.sync_queue.update(entry.id, resetToPending)),
  );
}

/** Retry one failed entry, only if the current user created it. */
export async function retryFailedCommand(
  shopId: string,
  commandId: string,
): Promise<void> {
  const db = getDb();
  const entry = await db.sync_queue.get(commandId);
  if (!entry || entry.shop_id !== shopId || entry.status !== "failed") return;
  const actorId = await currentActorId();
  if (!actorId || !isRetryable(entry, actorId)) return;

  await db.sync_queue.update(commandId, resetToPending);

  if (typeof navigator !== "undefined" && navigator.onLine) {
    await flushQueue(shopId);
  }
}

// ─── Counts ───────────────────────────────────────────────────────────────────

/** Counts of the CURRENT user's own entries for a shop. */
export async function getQueueCounts(
  shopId: string,
): Promise<{ pending: number; failed: number; firstError?: string }> {
  const ownerId = getDisplayOwnerId();
  const own = ownerId
    ? (await getDb().sync_queue.toArray()).filter(
        (q) =>
          isOwnLiveEntry(q, ownerId) &&
          !isFailedRecovery(q) &&
          q.shop_id === shopId,
      )
    : [];
  const pending = own.filter((q) => q.status === "pending").length;
  const failedItems = own.filter((q) => q.status === "failed");
  const failed = failedItems.length;
  const firstError =
    failed > 0 ? (failedItems[0].error ?? undefined) : undefined;
  return { pending, failed, firstError };
}

/** The current user's unsynced (pending + failed) entries across all shops. */
export async function countOwnUnsynced(): Promise<number> {
  const ownerId = (await getAuthenticatedUserId()) ?? getDisplayOwnerId();
  if (!ownerId) return 0;
  const all = await getDb().sync_queue.toArray();
  return all.filter(
    (e) =>
      isOwnLiveEntry(e, ownerId) &&
      !isFailedRecovery(e) &&
      (e.status === "pending" || e.status === "failed"),
  ).length;
}

// ─── Sign-out support ─────────────────────────────────────────────────────────

/** True while this tab flushes, or another tab has announced a flush. */
export function isFlushInProgress(): boolean {
  return isFlushBusy();
}

/**
 * Flush the authenticated user's pending entries for EVERY shop that has some
 * (not only the active shop). Used before sign-out.
 */
export async function flushAllOwnQueues(): Promise<void> {
  await flushOwnQueues();
}

/**
 * Flush the authenticated user's pending entries for every shop EXCEPT the
 * active one (which the normal flush paths already cover).
 *
 * Why it exists: every automatic flush path only targets the active shop, so
 * entries for any other shop (a shop the user is not viewing, or one they were
 * removed from and can no longer select) were never sent: they sat pending
 * forever, invisible and unexplained. Nothing is decided here. Each shop goes
 * through the same flushQueue() -> /api/sync path, so the server's CURRENT
 * membership check decides: a member's entries sync; a confirmed non-member's
 * entries become visible FAILED entries (kept intact, never deleted, never
 * retried automatically); a temporary error leaves them pending.
 */
export async function flushOtherOwnQueues(activeShopId: string): Promise<void> {
  await flushOwnQueues(activeShopId);
}

async function flushOwnQueues(exceptShopId?: string): Promise<void> {
  const ownerId = await getAuthenticatedUserId();
  if (!ownerId) return;
  const shopIds = new Set(
    (await getDb().sync_queue.where("status").equals("pending").toArray())
      .filter((e) => isOwnLiveEntry(e, ownerId))
      .map((e) => e.shop_id)
      .filter((shopId) => shopId !== exceptShopId),
  );
  for (const shopId of shopIds) {
    await waitForFlushIdle();
    await flushQueue(shopId);
  }
}

export interface OtherShopQueue {
  shopId: string;
  pending: number;
  failed: number;
  firstError?: string;
}

/**
 * The current user's own unsynced entries in every shop other than the active
 * one, so work stranded in a shop they cannot select is visible instead of
 * hidden behind the active shop's badge. Read-only.
 */
export async function getOtherShopQueues(
  activeShopId: string,
): Promise<OtherShopQueue[]> {
  const ownerId = (await getAuthenticatedUserId()) ?? getDisplayOwnerId();
  if (!ownerId) return [];
  const byShop = new Map<string, OtherShopQueue>();
  for (const e of await getDb().sync_queue.toArray()) {
    if (
      e.shop_id === activeShopId ||
      !isOwnLiveEntry(e, ownerId) ||
      isFailedRecovery(e) ||
      (e.status !== "pending" && e.status !== "failed")
    ) {
      continue;
    }
    const row = byShop.get(e.shop_id) ?? {
      shopId: e.shop_id,
      pending: 0,
      failed: 0,
      firstError: undefined,
    };
    if (e.status === "pending") row.pending += 1;
    else {
      row.failed += 1;
      row.firstError ??= e.error ?? undefined;
    }
    byShop.set(e.shop_id, row);
  }
  return [...byShop.values()];
}
