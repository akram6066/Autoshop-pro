/**
 * Seeding products from the server while keeping unsynced local work visible:
 *   getPendingDeductions  stock still owed by queued sales / movements / transfers
 *   seedProducts          upsert server products, apply those deductions,
 *                         hide pending deletes, keep offline-created products
 *   seedVariants          the same for size totals
 *
 * Queued RECORD_INVENTORY_MOVEMENTs are NOT added up and clamped once: they are
 * replayed ONE AT A TIME in creation order with the same clamp the room levels
 * use (replayMovement), so product totals, size totals and room levels all end
 * on the same number (see applyPendingTotals). The queue read and the write of
 * the seeded rows happen in ONE Dexie transaction, so a movement recorded while
 * a reseed runs is never overwritten.
 * Quarantined entries never reach the server, so they never change stock or
 * visibility here. Re-exported from lib/db/instance.ts.
 */
import { getDb } from "./client";
import { isQuarantinedEntry } from "@/lib/sync/quarantineMarkers";
import { isFailedRecoveryEntry } from "@/lib/sync/recoveryProtocol";
import { movementDelta } from "./levelReplay";
import type { Product, SyncCommand } from "@/types/app";

type Row = Record<string, unknown>;

/** Unsynced entries for a shop (pending, failed and quarantined). */
async function unsyncedEntries(shopId: string): Promise<SyncCommand[]> {
  return getDb()
    .sync_queue.where("shop_id")
    .equals(shopId)
    .filter((cmd) => cmd.status !== "synced")
    .toArray();
}

/**
 * The entries whose stock effect still has to be shown on top of the server's
 * figure. Quarantined entries never reach the server, a FAILED recovery attempt
 * was not applied (or another creator's application is already in the server
 * figure), and a rolled-back entry is gone. Ordinary failed entries still count
 * until they are discarded.
 */
function countedEntries(entries: SyncCommand[]): SyncCommand[] {
  return entries.filter(
    (cmd) =>
      cmd.status !== "synced" &&
      !isQuarantinedEntry(cmd) &&
      !isFailedRecoveryEntry(cmd) &&
      cmd.payload?.__rolledBack !== true,
  );
}

const addTo = (map: Map<string, number>, id: string, qty: number) =>
  map.set(id, (map.get(id) || 0) + qty);

/**
 * Stock quantities not yet reflected on the server, per product (or variant)
 * id. Positive = units still to be deducted from the server's figure.
 */
export async function getPendingDeductions(
  shopId: string,
  type: "product" | "variant",
): Promise<Map<string, number>> {
  return pendingDeductionsFrom(
    await unsyncedEntries(shopId),
    shopId,
    type,
    true,
  );
}

/**
 * The same as getPendingDeductions for entries already read (so a caller can
 * read the queue inside its own transaction). `includeMovements` = false leaves
 * RECORD_INVENTORY_MOVEMENT out: those are replayed one at a time instead
 * (applyPendingTotals).
 */
function pendingDeductionsFrom(
  entries: SyncCommand[],
  shopId: string,
  type: "product" | "variant",
  includeMovements: boolean,
): Map<string, number> {
  const unsynced = countedEntries(entries);
  const pick = (variantId: unknown, productId: unknown) =>
    (type === "variant" ? variantId : productId) as string | undefined;

  const deductions = new Map<string, number>();

  for (const cmd of unsynced) {
    if (cmd.command === "RECORD_SALE") {
      const items = cmd.payload?.items as Row[] | undefined;
      if (!Array.isArray(items)) continue;
      for (const item of items) {
        const id = pick(item.variant_id, item.product_id);
        const qty = item.quantity as number | undefined;
        if (id && typeof qty === "number") addTo(deductions, id, qty);
      }
    } else if (cmd.command === "RECORD_STOCK_MOVEMENT") {
      const movement = cmd.payload?.movement as Row | undefined;
      const id = pick(movement?.variant_id, movement?.product_id);
      const moveType = movement?.type as string | undefined;
      const delta = movement?.delta as number | undefined;
      if (!id || !moveType || typeof delta !== "number") continue;
      if (moveType === "OUT") addTo(deductions, id, delta);
      else if (moveType === "IN") addTo(deductions, id, -delta);
    } else if (cmd.command === "RECORD_INVENTORY_MOVEMENT") {
      if (!includeMovements) continue;
      // The server changes ONE total per movement: the size's when the movement
      // names a size, the product's otherwise (never both, unlike a sale).
      const movement = cmd.payload?.movement as Row | undefined;
      const variantId =
        typeof movement?.variant_id === "string" && movement.variant_id
          ? movement.variant_id
          : null;
      const id =
        type === "variant"
          ? variantId
          : variantId
            ? null
            : (movement?.product_id as string | undefined);
      const signed = movementDelta(cmd, movement);
      // Deductions are "units still owed by the server's figure": stock IN is negative.
      if (id && signed !== 0) addTo(deductions, id, -signed);
    } else if (cmd.command === "TRANSFER_STOCK") {
      // Cross-shop transfers reduce source shop totals; same-shop transfers preserve total stock.
      const transfer = cmd.payload?.transfer as Row | undefined;
      const destShopId = transfer?.destShopId as string | undefined;
      const qty = transfer?.quantity as number | undefined;
      if (destShopId && destShopId !== shopId && typeof qty === "number") {
        const id = pick(transfer?.variantId, transfer?.sourceProductId);
        if (id) addTo(deductions, id, qty);
      }
    }
  }

  return deductions;
}

/**
 * The signed stock change of every counted RECORD_INVENTORY_MOVEMENT, per
 * product id (type "product": movements with no size) or size id (type
 * "variant"), in CREATION order. The server changes ONE total per movement: the
 * size's when the movement names a size, the product's otherwise.
 */
export function pendingMovementDeltas(
  entries: SyncCommand[],
  type: "product" | "variant",
): Map<string, number[]> {
  const out = new Map<string, number[]>();
  const ordered = countedEntries(entries)
    .filter((c) => c.command === "RECORD_INVENTORY_MOVEMENT")
    .sort((a, b) =>
      a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0,
    );
  for (const cmd of ordered) {
    const movement = cmd.payload?.movement as Row | undefined;
    const variantId =
      typeof movement?.variant_id === "string" && movement.variant_id
        ? movement.variant_id
        : null;
    const id =
      type === "variant"
        ? variantId
        : variantId
          ? null
          : (movement?.product_id as string | undefined);
    const signed = movementDelta(cmd, movement);
    if (!id || signed === 0) continue;
    const list = out.get(id) ?? [];
    list.push(signed);
    out.set(id, list);
  }
  return out;
}

/**
 * Replay signed deltas one at a time from `start`: stock in adds, stock out
 * takes at most what is there (never below 0). The SAME rule replayMovement
 * applies to room levels and the offline hook applied when it recorded the
 * entry, so every number the app shows for one item agrees.
 */
export function replayDeltas(start: number, deltas: readonly number[]): number {
  let qty = start;
  for (const d of deltas) qty = d < 0 ? Math.max(0, qty + d) : qty + d;
  return qty;
}

/**
 * Server totals (product or size) with every unsynced local effect applied:
 * sales, legacy movements and transfers as before (summed, clamped once), then
 * the queued inventory movements replayed in order (see replayDeltas).
 */
export function applyPendingTotals<T extends { id: string; quantity: number }>(
  entries: SyncCommand[],
  shopId: string,
  type: "product" | "variant",
  rows: readonly T[],
): T[] {
  const deductions = pendingDeductionsFrom(entries, shopId, type, false);
  const movements = pendingMovementDeltas(entries, type);
  return rows.map((row) => {
    const deduction = deductions.get(row.id) || 0;
    const deltas = movements.get(row.id);
    if (deduction === 0 && !deltas) return row;
    const base =
      deduction !== 0 ? Math.max(0, row.quantity - deduction) : row.quantity;
    return { ...row, quantity: replayDeltas(base, deltas ?? []) };
  });
}

/** Product ids touched by unsynced MANAGE_PRODUCT entries. */
function pendingProductChanges(entries: SyncCommand[]) {
  /** Offline-created / edited products whose local row must be kept. */
  const keepIds = new Set<string>();
  /** Products with a queued DELETE / ARCHIVE: hidden locally. */
  const deleteIds = new Set<string>();

  for (const cmd of entries) {
    if (cmd.command !== "MANAGE_PRODUCT") continue;
    const prod = cmd.payload?.product as Row | undefined;
    const op = cmd.payload?.op as string | undefined;
    if (!prod?.id) continue;
    const pid = prod.id as string;

    if (isQuarantinedEntry(cmd)) {
      // Never reaches the server, so it must not hide or delete the live
      // product; only keep an offline-created local row from being dropped.
      keepIds.add(pid);
    } else if (op === "DELETE" || op === "ARCHIVE") {
      deleteIds.add(pid);
      keepIds.delete(pid);
    } else {
      keepIds.add(pid);
    }
  }
  return { keepIds, deleteIds };
}

/**
 * Seed products for a shop into IndexedDB (bulk upsert), applying pending
 * stock changes and queued deletes, and keeping offline-created products.
 *
 * The queue is read and the products are written in ONE transaction: an offline
 * movement recorded while this runs (another tab, or a tap during a refetch)
 * waits for it and is then applied on top, instead of having its local total
 * overwritten by figures computed before it existed.
 */
export async function seedProducts(
  shopId: string,
  products: Product[],
): Promise<Product[]> {
  const db = getDb();
  return db.transaction("rw", [db.products, db.sync_queue], async () => {
    const entries = await unsyncedEntries(shopId);
    const { keepIds, deleteIds } = pendingProductChanges(entries);

    const adjustedProducts = applyPendingTotals(
      entries,
      shopId,
      "product",
      products.filter((p) => !p.is_archived && !deleteIds.has(p.id)),
    );

    const remoteIds = new Set(adjustedProducts.map((p) => p.id));
    const localProducts = await db.products
      .where("shop_id")
      .equals(shopId)
      .toArray();
    const staleIds = localProducts
      .filter(
        (p) =>
          deleteIds.has(p.id) || (!remoteIds.has(p.id) && !keepIds.has(p.id)),
      )
      .map((p) => p.id);

    if (staleIds.length > 0) await db.products.bulkDelete(staleIds);
    await db.products.bulkPut(adjustedProducts);

    return adjustedProducts;
  });
}

/**
 * Size totals from the server with every pending local effect applied, written
 * to the local cache in one transaction with the queue read (same reasoning as
 * seedProducts). A failed cache write never fails the caller: the adjusted
 * figures are still returned.
 */
export async function seedVariants<T extends { id: string; quantity: number }>(
  shopId: string,
  variants: readonly T[],
): Promise<T[]> {
  const db = getDb();
  try {
    return await db.transaction(
      "rw",
      [db.product_variants, db.sync_queue],
      async () => {
        const adjusted = applyPendingTotals(
          await unsyncedEntries(shopId),
          shopId,
          "variant",
          variants,
        );
        await db.product_variants.bulkPut(adjusted as never);
        return adjusted;
      },
    );
  } catch {
    return applyPendingTotals(
      await unsyncedEntries(shopId),
      shopId,
      "variant",
      variants,
    );
  }
}
