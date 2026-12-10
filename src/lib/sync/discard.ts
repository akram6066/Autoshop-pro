/**
 * Permanent discard of FAILED queue entries (owner-only). The reversal of the
 * entry's optimistic local changes lives in rollback.ts.
 *
 * Authorization: assertVerifiedShopOwner (server-verified owner of the
 * entry's shop). Re-exported from lib/sync/queue.ts.
 *
 * An inventory movement whose failure is an UNKNOWN OUTCOME (retries ran out on
 * lost replies, an opaque error, an authorization refusal: see movementOutcome.ts)
 * may in fact be recorded on the server, or may still be committing from an
 * earlier request. Neither a clock nor an empty ledger read can rule that out, so
 * neither is ever used to discard. Such an entry is resolved by REPLAYING the exact
 * original command (same ids, same idempotency key; see movementReplay.ts):
 *   server says success            -> marked synced, nothing reversed
 *   server gives a proven refusal  -> discarded, local stock reversed
 *     (only refusals that depend on nothing but the payload; see movementOutcome.ts)
 *   anything else                  -> stays failed, local stock untouched
 * Everything else (every other command, and a movement the server refused with a
 * PROVEN refusal) discards exactly as before.
 */
import { getDb } from "@/lib/db/instance";
import type { AutoShopDatabase } from "@/lib/db/schema";
import type { SyncCommand } from "@/types/app";
import { assertVerifiedShopOwner } from "@/lib/sync/ownership";
import { reverseEntryDeltasInTx } from "@/lib/sync/rollback";
import { isQuarantinedEntry } from "@/lib/sync/quarantineMarkers";
import { isRecoveryEntry } from "@/lib/sync/recoveryProtocol";
import { withFlushLockResult } from "@/lib/sync/flushLock";
import { markMovementAttempts, markSynced } from "@/lib/sync/flushResults";
import { lookupMovementVerdict } from "@/lib/sync/movementLookup";
import { replayMovement } from "@/lib/sync/movementReplay";
import {
  MovementDiscardBlockedError,
  isUnknownOutcomeMovement,
} from "@/lib/sync/movementOutcome";

/**
 * Only owned FAILED entries may be discarded. Every real failure has a
 * user_id (only owned entries are ever sent); an entry without one, or with
 * ANY quarantine marker (see quarantineMarkers.ts), is legacy / quarantined
 * work whose status or user_id was changed outside this code (IndexedDB is
 * client-editable) and is never discarded.
 */
function isDiscardable(
  e: SyncCommand | undefined,
  shopId: string,
): e is SyncCommand {
  return (
    !!e &&
    e.shop_id === shopId &&
    e.status === "failed" &&
    !!e.user_id &&
    !isQuarantinedEntry(e) &&
    // A failed RECOVERY entry is cleaned up with dismissFailedRecovery(): its
    // optimistic local rows belong to the original, so no rollback here.
    !isRecoveryEntry(e)
  );
}

/** Every table a rollback may write to (one transaction). */
const rollbackTables = (db: AutoShopDatabase) => [
  db.sync_queue,
  db.inventory_levels,
  db.products,
  db.product_variants,
  db.sales,
  db.sale_items,
  db.stock_movements,
  db.inventory_movements,
];

function notifyCleared(detail: { shopId: string; commandId?: string }): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("autoshop_sync_cleared", { detail }));
  }
}

/** The server holds the movement: refresh totals, sizes and room levels from it. */
function notifyReconciled(detail: {
  shopId: string;
  commandId?: string;
}): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent("autoshop_sync_reconciled", { detail }),
    );
  }
}

export interface DiscardOutcome {
  discarded: boolean;
  /**
   * The server already held this movement: the entry was marked synced and NO
   * local stock was reversed.
   */
  reconciled?: boolean;
}

const sameAttemptState = (a: SyncCommand, b: SyncCommand) =>
  a.status === b.status &&
  a.last_attempt_at === b.last_attempt_at &&
  a.attempt_settled === b.attempt_settled &&
  a.attempts === b.attempts;

/**
 * An unknown-outcome movement: serialize with this tab's sync (flush lock), then
 * let the SERVER decide by replaying the original command. The ledger is read
 * first only as a shortcut for a positive match; an empty or failed read decides
 * nothing.
 */
async function resolveUnknownMovement(
  target: SyncCommand,
): Promise<DiscardOutcome> {
  const db = getDb();
  const shopId = target.shop_id;

  const held = await withFlushLockResult(
    shopId,
    async (): Promise<DiscardOutcome> => {
      const fresh = await db.sync_queue.get(target.id);
      if (!isDiscardable(fresh, shopId)) return { discarded: false };

      if (!isUnknownOutcomeMovement(fresh)) {
        // It became a proven refusal in the meantime: the ordinary discard.
        const done = await db.transaction(
          "rw",
          rollbackTables(db),
          async () => {
            const again = await db.sync_queue.get(fresh.id);
            if (!isDiscardable(again, shopId)) return false;
            await reverseEntryDeltasInTx(db, again);
            return true;
          },
        );
        return { discarded: done };
      }

      // Positive evidence from the ledger: nothing to replay, nothing to reverse.
      if ((await lookupMovementVerdict(fresh)).kind === "confirmed") {
        await markSynced(fresh);
        return { discarded: false, reconciled: true };
      }

      // Ask the server with the exact original command. The send is recorded
      // first (as the flush does) so the entry shows it is on the wire.
      await markMovementAttempts([fresh]);
      const sent = await db.sync_queue.get(fresh.id);
      if (!isDiscardable(sent, shopId)) {
        throw changedError();
      }
      const outcome = await replayMovement(sent);

      if (outcome.kind === "applied") {
        await markSynced(sent); // the server holds it: nothing to reverse
        return { discarded: false, reconciled: true };
      }
      if (outcome.kind === "uncertain") {
        throw new MovementDiscardBlockedError(
          "uncertain",
          `Not discarded: it cannot be proven that the server never recorded this change (${outcome.reason}). Local stock was left as it is. Retry it, or try again when the connection is stable.`,
        );
      }

      // Definite content refusal: it was not recorded. Discard, provided nothing
      // about the entry changed while the server was being asked.
      const done = await db.transaction("rw", rollbackTables(db), async () => {
        const again = await db.sync_queue.get(sent.id);
        if (!isDiscardable(again, shopId) || !sameAttemptState(again, sent)) {
          return false;
        }
        await reverseEntryDeltasInTx(db, again);
        return true;
      });
      if (!done) throw changedError();
      return { discarded: true };
    },
  );

  if (!held.ran) {
    throw new MovementDiscardBlockedError(
      "in_flight",
      "A sync is running right now. Wait for it to finish, then try again.",
    );
  }
  const outcome = held.value ?? { discarded: false };
  if (outcome.reconciled) notifyReconciled({ shopId, commandId: target.id });
  else if (outcome.discarded) notifyCleared({ shopId, commandId: target.id });
  return outcome;
}

const changedError = () =>
  new MovementDiscardBlockedError(
    "changed",
    "This operation changed while it was being checked (it may have been retried). Nothing was discarded; review it and try again.",
  );

/**
 * Discard one failed sync command and atomically reverse its optimistic local
 * stock changes exactly once. Calling twice or concurrently is a safe no-op.
 *
 * Throws MovementDiscardBlockedError (with the reason) when an unknown-outcome
 * inventory movement cannot be safely discarded or reconciled right now.
 */
export async function discardFailedCommand(
  shopId: string,
  commandId: string,
): Promise<DiscardOutcome> {
  const db = getDb();

  const target = await db.sync_queue.get(commandId);
  if (!isDiscardable(target, shopId)) return { discarded: false };
  // Authorize against the entry's own shop, not just the UI's active shop.
  await assertVerifiedShopOwner(target.shop_id);

  if (isUnknownOutcomeMovement(target)) return resolveUnknownMovement(target);

  const discarded = await db.transaction("rw", rollbackTables(db), async () => {
    const fresh = await db.sync_queue.get(commandId);
    if (!isDiscardable(fresh, shopId)) return false;
    await reverseEntryDeltasInTx(db, fresh);
    return true;
  });

  if (discarded) notifyCleared({ shopId, commandId });
  return { discarded };
}

export interface ClearFailedSummary {
  /** Entries discarded (their local stock reversed). */
  cleared: number;
  /** Unknown-outcome movements the server already held: marked synced, nothing reversed. */
  reconciled: number;
  /** Unknown-outcome movements left in place, each with the reason. */
  blocked: Array<{ id: string; reason: string }>;
}

/**
 * Discard all failed items for a shop and atomically reverse each item's
 * optimistic local stock changes exactly once. Unknown-outcome inventory
 * movements are resolved one by one against the server ledger (see above); the
 * ones that cannot be are left failed and reported in `blocked`.
 */
export async function clearFailed(shopId: string): Promise<ClearFailedSummary> {
  const db = getDb();

  // Every entry discarded below has entry.shop_id === shopId (index filter),
  // so verifying ownership of shopId authorizes all of them.
  await assertVerifiedShopOwner(shopId);

  const cleared = await db.transaction("rw", rollbackTables(db), async () => {
    const failedItems = await db.sync_queue
      .where("[shop_id+status]")
      .equals([shopId, "failed"])
      .toArray();

    let count = 0;
    for (const entry of failedItems) {
      const fresh = await db.sync_queue.get(entry.id);
      if (!isDiscardable(fresh, shopId)) continue;
      if (isUnknownOutcomeMovement(fresh)) continue; // resolved below, one by one
      await reverseEntryDeltasInTx(db, fresh);
      count++;
    }
    return count;
  });

  const summary: ClearFailedSummary = { cleared, reconciled: 0, blocked: [] };

  const unknown = (
    await db.sync_queue
      .where("[shop_id+status]")
      .equals([shopId, "failed"])
      .toArray()
  ).filter((e) => isDiscardable(e, shopId) && isUnknownOutcomeMovement(e));

  for (const entry of unknown) {
    try {
      const outcome = await resolveUnknownMovement(entry);
      if (outcome.reconciled) summary.reconciled++;
      else if (outcome.discarded) summary.cleared++;
    } catch (err) {
      if (!(err instanceof MovementDiscardBlockedError)) throw err;
      summary.blocked.push({ id: entry.id, reason: err.message });
    }
  }

  // resolveUnknownMovement notifies per entry; the ordinary ones once here
  if (cleared > 0) notifyCleared({ shopId });
  return summary;
}
