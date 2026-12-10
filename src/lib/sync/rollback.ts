/**
 * Exactly-once reversal of a discarded entry's optimistic local changes.
 * Runs inside the caller's Dexie read-write transaction (see discard.ts).
 *
 *   1. undo the stock deltas the entry applied locally
 *      (recorded __appliedDeltas, or the legacy RECORD_SALE fallback)
 *   2. delete the "ghost" rows it created (local sale + items, movements)
 *   3. mark it rolled back, then delete the queue entry
 */
import { levelRowKey, type OptimisticDelta } from "@/lib/db/levelKey";
import type { AutoShopDatabase } from "@/lib/db/schema";
import type { SyncCommand } from "@/types/app";

type Row = Record<string, unknown>;

/**
 * Reverses optimistic local stock deltas for a single failed SyncCommand
 * AT MOST ONCE inside an active Dexie readwrite transaction.
 */
export async function reverseEntryDeltasInTx(
  db: AutoShopDatabase,
  entry: SyncCommand,
): Promise<void> {
  if (entry.payload?.__rolledBack === true) return;

  const now = new Date().toISOString();
  const appliedDeltas = entry.payload?.__appliedDeltas as
    | OptimisticDelta[]
    | undefined;

  if (Array.isArray(appliedDeltas) && appliedDeltas.length > 0) {
    for (const d of appliedDeltas) await undoDelta(db, d, now);
  } else if (
    entry.command === "RECORD_SALE" &&
    entry.payload?.__localDeltaApplied !== false
  ) {
    await undoLegacySaleDeductions(db, entry, now);
  }

  await deleteGhostRows(db, entry);

  // Mark rolled back before deleting so even an in-memory reference cannot replay reversal
  await db.sync_queue.update(entry.id, {
    payload: { ...entry.payload, __rolledBack: true },
  });
  await db.sync_queue.delete(entry.id);
}

// ─── 1. Undo stock deltas ─────────────────────────────────────────────────────

/** Undo one recorded delta (room level, product total or variant total). */
async function undoDelta(
  db: AutoShopDatabase,
  d: OptimisticDelta,
  now: string,
): Promise<void> {
  if (d.delta === 0) return;

  if (d.kind === "level") {
    const key = levelRowKey(d.roomId, d.productId, d.variantId);
    const existing = await db.inventory_levels.get(key);
    if (existing) {
      await db.inventory_levels.put({
        ...existing,
        quantity: Math.max(0, existing.quantity - d.delta),
        updated_at: now,
      });
    } else if (-d.delta > 0) {
      await db.inventory_levels.put({
        id: key,
        shop_id: d.shopId,
        room_id: d.roomId,
        product_id: d.productId,
        variant_id: d.variantId,
        quantity: -d.delta,
        min_stock: 0,
        updated_at: now,
      });
    }
  } else if (d.kind === "product") {
    await db.products
      .where("id")
      .equals(d.productId)
      .modify((p) => {
        p.quantity = Math.max(0, p.quantity - d.delta);
      });
  } else if (d.kind === "variant") {
    await db.product_variants
      .where("id")
      .equals(d.variantId)
      .modify((v) => {
        v.quantity = Math.max(0, v.quantity - d.delta);
      });
  }
}

/** Legacy fallback for RECORD_SALE entries created before __appliedDeltas existed. */
async function undoLegacySaleDeductions(
  db: AutoShopDatabase,
  entry: SyncCommand,
  now: string,
): Promise<void> {
  const items = (entry.payload?.items as Row[] | undefined) ?? [];
  for (const item of items) {
    const productId = item.product_id as string | undefined;
    const variantId = (item.variant_id as string | null | undefined) ?? null;
    const roomId = (item.room_id as string | null | undefined) ?? null;
    const qty = item.quantity as number | undefined;
    if (!productId || !qty || qty <= 0) continue;

    await db.products
      .where("id")
      .equals(productId)
      .modify((p) => {
        p.quantity = Math.max(0, p.quantity + qty);
      });

    if (variantId) {
      await db.product_variants
        .where("id")
        .equals(variantId)
        .modify((v) => {
          v.quantity = Math.max(0, v.quantity + qty);
        });
    }

    if (roomId) {
      const key = levelRowKey(roomId, productId, variantId);
      const existing = await db.inventory_levels.get(key);
      if (existing) {
        await db.inventory_levels.put({
          ...existing,
          quantity: existing.quantity + qty,
          updated_at: now,
        });
      }
    }
  }
}

// ─── 2. Delete ghost rows ─────────────────────────────────────────────────────

/** Local rows created for a failed sale / stock / inventory movement that never synced. */
async function deleteGhostRows(
  db: AutoShopDatabase,
  entry: SyncCommand,
): Promise<void> {
  if (entry.command === "RECORD_SALE") {
    const sale = entry.payload?.sale as Row | undefined;
    const saleId = sale?.id as string | undefined;
    const saleDate = sale?.created_at as string | undefined;

    if (saleId) {
      await db.sales.delete(saleId);
      const orphanedSaleItems = await db.sale_items
        .where("sale_id")
        .equals(saleId)
        .toArray();
      if (orphanedSaleItems.length > 0) {
        await db.sale_items.bulkDelete(orphanedSaleItems.map((si) => si.id));
      }
    }
    if (saleDate) {
      const orphanedMovements = await db.stock_movements
        .filter(
          (m) =>
            m.synced === false &&
            m.reason === "sale" &&
            m.created_at === saleDate,
        )
        .toArray();
      if (orphanedMovements.length > 0) {
        await db.stock_movements.bulkDelete(orphanedMovements.map((m) => m.id));
      }
    }
  } else if (entry.command === "RECORD_STOCK_MOVEMENT") {
    const movement = entry.payload?.movement as Row | undefined;
    const movementId = movement?.id as string | undefined;
    if (movementId) {
      await db.stock_movements.delete(movementId);
    }
  } else if (entry.command === "RECORD_INVENTORY_MOVEMENT") {
    // The local ledger row the offline hook wrote with this entry. Only THAT
    // row: matched by this entry's movement id, in this entry's shop, and only
    // while it is still the unsynced local copy (a row the server confirmed is
    // history, not a ghost).
    const movement = entry.payload?.movement as Row | undefined;
    const movementId = movement?.id as string | undefined;
    if (movementId) {
      const row = (await db.inventory_movements.get(movementId)) as
        | (Record<string, unknown> & { shop_id?: string })
        | undefined;
      if (row && row.shop_id === entry.shop_id && row.synced !== true) {
        await db.inventory_movements.delete(movementId);
      }
    }
  }
}
