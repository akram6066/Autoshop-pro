/**
 * IndexedDB access for the app: seed helpers and local getters.
 *
 * Related modules (re-exported below so existing imports keep working):
 *   lib/db/client.ts           Dexie singleton (getDb, __setDbForTests)
 *   lib/db/retention.ts        sign-out clear + 90-day TTL prune
 *   lib/db/inventoryLevels.ts  per-room level seeding / reads
 *   lib/db/seedProducts.ts     product seeding + pending stock deductions
 *   lib/db/seedCustomers.ts    customer seeding + pending balance changes
 */
import { getDb } from "./client";
import { levelRowKey, type OptimisticDelta } from "./levelKey";
import { seedProducts } from "./seedProducts";
import type { Product, Room, Shop, Sale } from "@/types/app";
import { isOtherUsersUnsyncedSale } from "./foreignUnsynced";
import { getDisplayOwnerId } from "@/lib/sync/ownership";

export { levelRowKey, type OptimisticDelta };
export { getDb, __setDbForTests } from "./client";
export { clearLocalDataPreservingQueue, pruneOldData } from "./retention";
export {
  getPendingDeductions,
  seedProducts,
  seedVariants,
} from "./seedProducts";
export { seedCustomers } from "./seedCustomers";
export {
  seedInventoryLevels,
  getLocalInventoryLevels,
  type LocalLevelRow,
} from "./inventoryLevels";

// ─── Seed Helpers ─────────────────────────────────────────────────────────────

/**
 * Seed the shop record into IndexedDB (upsert).
 */
export async function seedShop(shop: Shop): Promise<void> {
  const db = getDb();
  await db.shops.put(shop);
}

/**
 * Seed rooms for a shop into IndexedDB (bulk upsert).
 * Removes stale rooms that no longer exist in the remote set.
 */
export async function seedRooms(shopId: string, rooms: Room[]): Promise<void> {
  const db = getDb();
  const remoteIds = new Set(rooms.map((r) => r.id));
  const localRooms = await db.rooms.where("shop_id").equals(shopId).toArray();

  // Delete rooms that were removed remotely
  const staleIds = localRooms
    .filter((r) => !remoteIds.has(r.id))
    .map((r) => r.id);

  await db.transaction("rw", db.rooms, async () => {
    if (staleIds.length > 0) await db.rooms.bulkDelete(staleIds);
    await db.rooms.bulkPut(rooms);
  });
}

/**
 * Full seed on login: shop → rooms → products.
 * Called once after successful auth, then incrementally via sync.
 */
export async function seedLocalCache(
  shop: Shop,
  rooms: Room[],
  products: Product[],
): Promise<void> {
  await seedShop(shop);
  await seedRooms(shop.id, rooms);
  await seedProducts(shop.id, products);
}

// ─── Getters ──────────────────────────────────────────────────────────────────

export async function getLocalProducts(shopId: string): Promise<Product[]> {
  const items = await getDb()
    .products.where("shop_id")
    .equals(shopId)
    .toArray();
  return items.filter((p) => !p.is_archived);
}

export async function getLocalRooms(shopId: string): Promise<Room[]> {
  return getDb().rooms.where("shop_id").equals(shopId).toArray();
}

export async function getLocalShop(shopId: string): Promise<Shop | undefined> {
  return getDb().shops.get(shopId);
}

/**
 * Get sales from IndexedDB for a shop (newest first).
 */
export async function getLocalSales(
  shopId: string,
  limit = 50,
): Promise<Sale[]> {
  // Shared (synchronized) sales of the shop plus the CURRENT user's own unsynced ones; another
  // user's unsynced sales stay on the device for their creator but are not shown here.
  const me = getDisplayOwnerId();
  return getDb()
    .sales.where("shop_id")
    .equals(shopId)
    .filter((s) => !isOtherUsersUnsyncedSale(s, me))
    .reverse()
    .limit(limit)
    .toArray();
}

/**
 * Seed sales into IndexedDB (used after successful sync).
 */
export async function seedSales(shopId: string, sales: Sale[]): Promise<void> {
  const db = getDb();
  const remoteIds = new Set(sales.map((s) => s.id));
  const localSales = await db.sales.where("shop_id").equals(shopId).toArray();

  // ONLY delete local sales that are marked as synced.
  // Never delete unsynced local sales (local-first/offline sales).
  const staleIds = localSales
    .filter((s) => s.synced && !remoteIds.has(s.id))
    .map((s) => s.id);

  await db.transaction("rw", db.sales, async () => {
    if (staleIds.length > 0) await db.sales.bulkDelete(staleIds);
    await db.sales.bulkPut(sales);
  });
}
