/**
 * The IndexedDB (Dexie) connection singleton. Kept separate so the local-data
 * modules (retention, inventoryLevels) can use it without importing
 * instance.ts, which re-exports them (no circular imports).
 */
import { AutoShopDatabase } from "./schema";

// ─── Singleton ────────────────────────────────────────────────────────────────

let _db: AutoShopDatabase | null = null;

export function __setDbForTests(db: AutoShopDatabase | null): void {
  _db = db;
}

export function getDb(): AutoShopDatabase {
  if (typeof window === "undefined") {
    throw new Error("IndexedDB is only available in the browser");
  }
  if (!_db) {
    _db = new AutoShopDatabase();
  }
  return _db;
}
