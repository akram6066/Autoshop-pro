/**
 * Per-room inventory_levels in IndexedDB: seeding from the server while
 * re-applying unsynced local transfers / sales / movements, and reading them
 * back. Re-exported from lib/db/instance.ts. The per-command replay logic
 * lives in levelReplay.ts.
 */
import { getDb } from "./client";
import { isQuarantinedEntry } from "@/lib/sync/quarantineMarkers";
import { isFailedRecoveryEntry } from "@/lib/sync/recoveryProtocol";
import {
  levelMapFromServer,
  replayMovement,
  replaySale,
  replayTransfer,
} from "./levelReplay";
import type { OptimisticDelta } from "./levelKey";
import type { InventoryLevel, SyncCommand } from "@/types/app";

export type LocalLevelRow = Pick<
  InventoryLevel,
  "product_id" | "variant_id" | "room_id" | "quantity"
>;

const toLocalRow = (r: InventoryLevel): LocalLevelRow => ({
  product_id: r.product_id,
  variant_id: r.variant_id,
  room_id: r.room_id,
  quantity: r.quantity,
});

/**
 * Seed per-room inventory_levels into IndexedDB while preserving any unsynced
 * local room transfers and room-specific POS sales so background refetches
 * never overwrite pending or failed local inventory changes.
 *
 * Also reconciles each unsynced command's recorded `__appliedDeltas` against
 * the latest server baseline so a subsequent offline discard restores exact
 * room balances even if concurrent server activity clamped the deduction.
 */
export async function seedInventoryLevels(
  shopId: string,
  remoteLevels: LocalLevelRow[],
): Promise<LocalLevelRow[]> {
  const db = getDb();
  const now = new Date().toISOString();

  return db.transaction(
    "rw",
    [db.inventory_levels, db.sync_queue],
    async () => {
      const levels = levelMapFromServer(shopId, remoteLevels, now);

      // Quarantined entries never reach the server, so they are not replayed.
      // A FAILED recovery attempt was not applied (or another creator's
      // application is already in the server figure) and nothing retries it.
      const unsynced = await db.sync_queue
        .where("shop_id")
        .equals(shopId)
        .filter(
          (cmd) =>
            cmd.status !== "synced" &&
            !isQuarantinedEntry(cmd) &&
            !isFailedRecoveryEntry(cmd) &&
            cmd.payload?.__rolledBack !== true,
        )
        .sortBy("created_at");

      /** Store the deltas really applied, for an exact later discard. */
      const recordApplied = async (
        cmd: SyncCommand,
        applied: OptimisticDelta[] | null,
      ) => {
        if (applied && cmd.payload?.__localDeltaApplied === true) {
          await db.sync_queue.update(cmd.id, {
            payload: { ...cmd.payload, __appliedDeltas: applied },
          });
        }
      };

      for (const cmd of unsynced) {
        if (cmd.command === "TRANSFER_STOCK") {
          await recordApplied(cmd, replayTransfer(levels, cmd, shopId, now));
        } else if (cmd.command === "RECORD_SALE") {
          await recordApplied(cmd, replaySale(levels, cmd, shopId));
        } else if (cmd.command === "RECORD_STOCK_MOVEMENT") {
          // legacy restock / adjustment: keeps the deltas it recorded itself
          replayMovement(levels, cmd, shopId, now);
        } else if (cmd.command === "RECORD_INVENTORY_MOVEMENT") {
          await recordApplied(cmd, replayMovement(levels, cmd, shopId, now));
        }
      }

      // Replace this shop's local levels with the reconciled set.
      const existingIds = (
        await db.inventory_levels.where("shop_id").equals(shopId).toArray()
      ).map((r) => r.id);
      const nextRows = Array.from(levels.values());
      const nextIdSet = new Set(nextRows.map((r) => r.id));
      const staleIds = existingIds.filter((id) => !nextIdSet.has(id));

      if (staleIds.length > 0) {
        await db.inventory_levels.bulkDelete(staleIds);
      }
      if (nextRows.length > 0) {
        await db.inventory_levels.bulkPut(nextRows);
      }

      return nextRows.map(toLocalRow);
    },
  );
}

export async function getLocalInventoryLevels(
  shopId: string,
): Promise<LocalLevelRow[]> {
  const rows = await getDb()
    .inventory_levels.where("shop_id")
    .equals(shopId)
    .toArray();
  return rows.map(toLocalRow);
}
