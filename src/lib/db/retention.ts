/**
 * Local-data retention: what may be deleted from IndexedDB and when.
 *   clearLocalDataPreservingQueue  sign-out cleanup
 *   pruneOldData                   90-day TTL cleanup
 * Both share protectedRows(): unsynced work and everything it depends on is
 * never deleted. Re-exported from lib/db/instance.ts.
 */
import type { Table } from "dexie";
import { getDb } from "./client";
import {
  RETAINED_STATUSES,
  collectQueueDependencies,
} from "@/lib/sync/queueDependencies";
import { isQuarantinedEntry } from "@/lib/sync/quarantineMarkers";
import type { Sale, SyncCommand } from "@/types/app";

/**
 * Queue entries that are never deleted: pending / failed / quarantined, and
 * any entry carrying a quarantine marker even if its status was edited (e.g.
 * to "synced") outside this code.
 */
export const isRetained = (e: SyncCommand): boolean =>
  // A quarantined original whose recovery was ACCEPTED has done its job and
  // follows the normal TTL; until then it is kept like any held entry.
  !e.recovered_at && (RETAINED_STATUSES.has(e.status) || isQuarantinedEntry(e));

// ─── Clear on sign-out ────────────────────────────────────────────────────────
// The ONLY sign-out cleanup. The former clearLocalDb() (which wiped sync_queue
// and every unsynced row) was removed so no code path can drop unsynced work.

/** Delete every row of `table` for which `keep` is false. */
async function pruneTable<T extends { id: string }>(
  table: Table<T, string>,
  keep: (row: T) => boolean,
): Promise<void> {
  const rows = await table.toArray();
  const drop = rows.filter((r) => !keep(r)).map((r) => r.id);
  if (drop.length > 0) await table.bulkDelete(drop);
}

const isUnsyncedRow = (row: unknown): boolean =>
  (row as { synced?: unknown }).synced === false;

/**
 * Which local rows unsynced work depends on. Shared by the sign-out clear and
 * the TTL prune so neither can drop a row a retained (pending / failed /
 * quarantined) queue entry needs. A row is protected when it is still flagged
 * synced === false, or its id (or its parent's id) appears anywhere in a
 * retained payload (QueueDependencies.referenced, a deep scan), plus the
 * typed per-command relations.
 */
function protectedRows(retained: readonly SyncCommand[]) {
  const deps = collectQueueDependencies(retained);
  const ref = deps.referenced;
  const row = (r: { id: string }) => isUnsyncedRow(r) || ref.has(r.id);
  return {
    deps,
    sale: (r: Sale) => row(r) || deps.sales.has(r.id),
    /** Needs the set of kept sale ids (parents). */
    saleItem: (r: { id: string; sale_id: string }, keptSales: Set<string>) =>
      ref.has(r.id) || keptSales.has(r.sale_id),
    stockMovement: (r: { id: string }) =>
      row(r) || deps.stock_movements.has(r.id),
    inventoryMovement: (r: { id: string; reference_id?: string | null }) =>
      row(r) ||
      deps.inventory_movements.has(r.id) ||
      (!!r.reference_id &&
        (deps.stock_transfers.has(r.reference_id) || ref.has(r.reference_id))),
    purchaseOrder: (r: { id: string }) => row(r),
    poItem: (r: { id: string; po_id: string }, keptPos: Set<string>) =>
      ref.has(r.id) || keptPos.has(r.po_id),
    customerPayment: (r: { id: string }) =>
      row(r) || deps.customer_payments.has(r.id),
    customerReturn: (r: { id: string }) =>
      row(r) || deps.customer_returns.has(r.id),
    customer: (r: { id: string }) => row(r) || deps.customers.has(r.id),
    product: (r: { id: string }) => row(r) || deps.products.has(r.id),
    variant: (r: { id: string; product_id: string }) =>
      row(r) ||
      deps.product_variants.has(r.id) ||
      deps.products.has(r.product_id) ||
      ref.has(r.product_id),
    stockTransfer: (r: { id: string }) =>
      row(r) || deps.stock_transfers.has(r.id),
  };
}

/**
 * Sign-out clear that NEVER loses unsynced work.
 *
 * Kept (for every user on this device):
 *   * sync_queue entries that are pending, failed or quarantined;
 *   * every local row those entries depend on (see protectedRows): sales +
 *     items, payments, returns, transfers, movements, offline-created
 *     products / variants / customers, unsynced purchase orders + their items,
 *     and anything referenced by a legacy payload of unknown shape;
 *   * any row still flagged synced === false.
 * Removed: synced queue entries and every other cached row.
 *
 * Runs as ONE read-write transaction over all tables, so concurrent sign-outs
 * in several tabs serialize and the result is identical (idempotent).
 * Queue entries stay owned by their creator: other users cannot see, sync,
 * retry or discard them (see lib/sync/queue.ts).
 */
export async function clearLocalDataPreservingQueue(): Promise<{
  retainedEntries: number;
}> {
  const db = getDb();
  return db.transaction(
    "rw",
    [
      db.shops,
      db.rooms,
      db.products,
      db.product_variants,
      db.sales,
      db.sale_items,
      db.stock_movements,
      db.sync_queue,
      db.purchase_orders,
      db.po_items,
      db.customers,
      db.customer_payments,
      db.customer_returns,
      db.inventory_levels,
      db.stock_transfers,
      db.inventory_movements,
    ],
    async () => {
      const queue = await db.sync_queue.toArray();
      const retained = queue.filter(isRetained);
      const keep = protectedRows(retained);

      const syncedIds = queue.filter((e) => !isRetained(e)).map((e) => e.id);
      if (syncedIds.length > 0) await db.sync_queue.bulkDelete(syncedIds);

      const keptSales = new Set(
        (await db.sales.toArray()).filter(keep.sale).map((s) => s.id),
      );
      await pruneTable(db.sales, (r) => keptSales.has(r.id));
      await pruneTable(db.sale_items, (r) => keep.saleItem(r, keptSales));
      await pruneTable(db.stock_movements, keep.stockMovement);
      await pruneTable(db.inventory_movements, keep.inventoryMovement);
      await pruneTable(db.customer_payments, keep.customerPayment);
      await pruneTable(db.customer_returns, keep.customerReturn);
      await pruneTable(db.customers, keep.customer);
      await pruneTable(db.products, keep.product);
      await pruneTable(db.product_variants, keep.variant);
      await pruneTable(db.stock_transfers, keep.stockTransfer);
      // Purchase orders are never queued by current code, but pre-V4 legacy
      // entries can reference them, and a row may still be synced === false.
      const keptPos = new Set(
        (await db.purchase_orders.toArray())
          .filter(keep.purchaseOrder)
          .map((p) => p.id),
      );
      await pruneTable(db.purchase_orders, (r) => keptPos.has(r.id));
      await pruneTable(db.po_items, (r) => keep.poItem(r, keptPos));

      // Pure caches — re-seeded from the server on the next sign-in.
      await db.shops.clear();
      await db.rooms.clear();
      await db.inventory_levels.clear();

      return { retainedEntries: retained.length };
    },
  );
}

// ─── TTL Config ───────────────────────────────────────────────────────────────

const TTL_DAYS = 90;
const TTL_MS = TTL_DAYS * 24 * 60 * 60 * 1000;

// ─── Pruning ──────────────────────────────────────────────────────────────────

/**
 * Remove records older than TTL_DAYS from transactional tables.
 * Safe to call on a timer — doesn't touch core entity tables (products, rooms, shops).
 *
 * NEVER removes unsynced work, whatever its age: pending / failed /
 * quarantined queue entries are not touched, and the local rows they depend on
 * (and any row still flagged synced === false) are kept — the same
 * protectedRows() rule the sign-out clear uses. Runs as one transaction so a
 * concurrent enqueue cannot slip between the dependency scan and the deletes.
 */
export async function pruneOldData(): Promise<void> {
  const db = getDb();
  const cutoff = new Date(Date.now() - TTL_MS).toISOString();

  await db.transaction(
    "rw",
    [
      db.sales,
      db.sale_items,
      db.stock_movements,
      db.sync_queue,
      db.purchase_orders,
      db.po_items,
    ],
    async () => {
      const queue = await db.sync_queue.toArray();
      const keep = protectedRows(queue.filter(isRetained));

      // Only SYNCED (never quarantined) queue entries expire.
      const expiredQueue = queue
        .filter(
          (q) =>
            q.status === "synced" &&
            !isQuarantinedEntry(q) &&
            q.created_at < cutoff,
        )
        .map((q) => q.id);
      if (expiredQueue.length > 0) await db.sync_queue.bulkDelete(expiredQueue);

      const oldSales = (
        await db.sales.where("created_at").below(cutoff).toArray()
      ).filter((s) => !keep.sale(s));
      if (oldSales.length > 0)
        await db.sales.bulkDelete(oldSales.map((s) => s.id));

      const oldMovements = (
        await db.stock_movements.where("created_at").below(cutoff).toArray()
      ).filter((m) => !keep.stockMovement(m));
      if (oldMovements.length > 0)
        await db.stock_movements.bulkDelete(oldMovements.map((m) => m.id));

      // Prune sale_items whose parent sale is gone (no FK in Dexie), unless a
      // retained payload references the item itself.
      const remainingSaleIds = new Set(
        (await db.sales.toCollection().primaryKeys()) as string[],
      );
      const orphanSaleItemIds = (await db.sale_items.toArray())
        .filter((si) => !keep.saleItem(si, remainingSaleIds))
        .map((si) => si.id);
      if (orphanSaleItemIds.length > 0) {
        await db.sale_items.bulkDelete(orphanSaleItemIds);
      }

      // Prune po_items whose parent purchase order is gone (same rule).
      const remainingPoIds = new Set(
        (await db.purchase_orders.toCollection().primaryKeys()) as string[],
      );
      const orphanPoItemIds = (await db.po_items.toArray())
        .filter((pi) => !keep.poItem(pi, remainingPoIds))
        .map((pi) => pi.id);
      if (orphanPoItemIds.length > 0) {
        await db.po_items.bulkDelete(orphanPoItemIds);
      }
    },
  );
}
