/**
 * PGlite (PostgreSQL 16, in-process WASM) harness for executing the real
 * Supabase migration files under test. No network, no real database.
 *
 * Load order for every fresh database:
 *   1. tests/db/sql/baseline_schema.sql  (Supabase roles/auth + pre-feature tables)
 *   2. level-sync helpers + triggers, read VERBATIM from
 *      supabase/migrations/20261004130000_locations_inventory_reconcile.sql
 *   3. the migrations under test, discovered from supabase/migrations and
 *      applied in filename (timestamp) order — see featureMigrations()
 */
import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

export const REPO_ROOT = resolve(__dirname, "../..");
export const MIGRATIONS_DIR = resolve(REPO_ROOT, "supabase/migrations");

/** First migration of the room-aware POS / customer-returns feature. */
export const FEATURE_FIRST_MIGRATION = "20261107140000";
export const RETURNS_MIGRATION =
  "20261107140000_customer_returns_and_delete_customer.sql";
export const ROOM_MIGRATION =
  "20261107190000_room_aware_pos_sales_and_transfer_hardening.sql";
export const CAP_MIGRATION = "20261107200000_cap_customer_returns.sql";
const LEVEL_SYNC_SOURCE = "20261004130000_locations_inventory_reconcile.sql";

export const ORIGINAL_DRAFT_PATH = resolve(
  __dirname,
  "fixtures/20261107140000_customer_returns_ORIGINAL_DRAFT.sql",
);

export interface Migration {
  name: string;
  sql: string;
}

export function readMigration(name: string): Migration {
  return { name, sql: readFileSync(resolve(MIGRATIONS_DIR, name), "utf8") };
}

/**
 * The room-aware POS / customer-returns feature migrations, in filename order.
 * Bounded above by CAP_MIGRATION: later, unrelated migrations (e.g.
 * 20261112120000_lockdown_profiles_is_admin.sql, which needs public.profiles)
 * are tested by their own suites, not applied to this feature's baseline.
 */
export function featureMigrations(): Migration[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter(
      (f) =>
        f.endsWith(".sql") &&
        f >= FEATURE_FIRST_MIGRATION &&
        f <= CAP_MIGRATION,
    )
    .sort()
    .map(readMigration);
}

// ─── Sync-RPC hardening (Phase 1 + 1b) ────────────────────────────────────────

/**
 * Migrations that redefine record_sale, record_customer_payment,
 * record_inventory_movement and process_customer_return (cross-shop, then
 * same-creator idempotency), in order. They must be applied AFTER
 * featureMigrations() and after any older function bodies a suite loads
 * itself, so the suite exercises the definitions that will be deployed.
 */
export const SYNC_HARDENING_MIGRATIONS = [
  "20261113160000_scope_sync_idempotency_to_shop.sql",
  "20261113170000_scope_sync_idempotency_to_creator.sql",
  "20261113180000_reserve_system_ledger_idempotency_keys.sql",
  // Privileges only (no function body): see revokePublicExecute.db.test.ts.
  "20261113190000_revoke_public_execute_sale_and_payment.sql",
  // record_sale: a sale item id used by another sale is a loud sync_conflict.
  "20261117120000_sale_item_id_conflict.sql",
  // Sales financial integrity: validated money fields, sale-derived return
  // beneficiary and refund cap, positive payments (also redefines
  // record_customer_payment and process_customer_return).
  "20261125100000_sales_financial_integrity.sql",
  // sales.delivery_fee column; record_sale stores it and rejects a malformed fee.
  "20261125110000_sales_delivery_fee.sql",
  // record_inventory_movement: client-creatable types only, stock re-read under the
  // product -> variant -> level locks, replay re-checked under the lock, validated
  // references / metadata, clamped created_at (recordInventoryMovementHardening.db.test.ts).
  // Listed here so every suite that exercises the RPC runs against the DEPLOYED body.
  "20261130140000_harden_record_inventory_movement.sql",
  // record_inventory_movement: a movement always resolves to a real room of the shop
  // (explicit / the product's own / the item's only level) or is refused, so the total and
  // the room-level stock move together (resolveInventoryMovementLocation.db.test.ts).
  "20261130150000_resolve_inventory_movement_location.sql",
  // record_inventory_movement: a movement on a product that HAS SIZES must name the size
  // (requireRoomAndSize.db.test.ts).
  "20261130180000_require_size_for_sized_product_movements.sql",
  // record_inventory_movement: a negative / fractional quantity is refused (after the replay
  // path, so a movement applied under the old ABS() behaviour still replays)
  // (rejectNegativeMovementQuantities.db.test.ts).
  "20261204110000_reject_negative_movement_quantities.sql",
  // record_sale / record_inventory_movement / record_customer_payment / process_customer_return:
  // idempotency by request fingerprint (payload_hash), explicit idempotency_mismatch conflicts
  // (idempotencyFingerprints.db.test.ts).
  "20261205100000_idempotency_payload_fingerprints.sql",
] as const;

export function syncHardeningMigrations(): Migration[] {
  return SYNC_HARDENING_MIGRATIONS.map(readMigration);
}

/** featureMigrations() followed by the sync hardening: the deployed definitions. */
export function hardenedFeatureMigrations(): Migration[] {
  return [...featureMigrations(), ...syncHardeningMigrations()];
}

/** Text that only the final (20261113170000) sync RPC bodies contain. */
const SYNC_HARDENED_MARKER = "is already used by another";
/** Text only the 20261125100000 bodies contain (marker comment). */
const SALES_INTEGRITY_MARKER = "sales-integrity:begin";
const SYNC_RPCS = [
  "record_sale",
  "record_customer_payment",
  "record_inventory_movement",
  "process_customer_return",
] as const;

/**
 * Throws unless every sync RPC in `db` is the 20261113170000 definition, so a
 * suite can never silently exercise older function bodies.
 */
export async function assertSyncHardeningLoaded(
  db: TestDb,
  options: { salesIntegrity?: boolean } = {},
): Promise<void> {
  await db.asAdmin();
  const rows = await db.query<{ fn: string; hardened: boolean }>(
    `SELECT p.proname AS fn, position($1 in p.prosrc) > 0 AS hardened
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = ANY($2::text[])`,
    [SYNC_HARDENED_MARKER, [...SYNC_RPCS]],
  );
  const stale = SYNC_RPCS.filter((fn) => {
    const defs = rows.filter((r) => r.fn === fn);
    return defs.length === 0 || defs.some((r) => !r.hardened);
  });
  if (stale.length > 0) {
    throw new Error(
      `Sync RPCs are not the hardened definitions: ${stale.join(", ")}`,
    );
  }

  // The sales financial-integrity bodies (20261125100000) must be the ones in
  // place, so no suite silently exercises record_sale / returns / payments
  // WITHOUT the validation. Only suites that deliberately install
  // precheck-disabled copies of the 20261113170000 bodies (race simulations)
  // opt out, and say so.
  if (options.salesIntegrity === false) return;
  const integrity = await db.query<{ fn: string; ok: boolean }>(
    `SELECT p.proname AS fn, position($1 in p.prosrc) > 0 AS ok
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname IN ('record_sale', 'record_customer_payment', 'process_customer_return')`,
    [SALES_INTEGRITY_MARKER],
  );
  const missing = [
    "record_sale",
    "record_customer_payment",
    "process_customer_return",
  ].filter((fn) => {
    const defs = integrity.filter((r) => r.fn === fn);
    return defs.length === 0 || defs.some((r) => !r.ok);
  });
  if (missing.length > 0) {
    throw new Error(
      `Sales financial-integrity definitions are not loaded: ${missing.join(", ")}`,
    );
  }
}

/** The defective original draft of 20261107140000, kept as a test fixture. */
export function originalDraft(): Migration {
  return {
    name: `${RETURNS_MIGRATION} (ORIGINAL DRAFT)`,
    sql: readFileSync(ORIGINAL_DRAFT_PATH, "utf8"),
  };
}

function levelSyncHelpers(): string {
  const src = readMigration(LEVEL_SYNC_SOURCE).sql;
  const start = src.indexOf("-- ─── 4. Internal helpers");
  const end = src.indexOf("-- ─── 6. Reconciliation");
  if (start < 0 || end <= start) {
    throw new Error(
      `Could not locate level-sync helper section in ${LEVEL_SYNC_SOURCE}`,
    );
  }
  return src.slice(start, end);
}

// ─── Fixture ids ──────────────────────────────────────────────────────────────

export const ID = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const U_A = ID(1);
export const U_B = ID(2);
export const SHOP_A = ID(10);
export const SHOP_B = ID(11);
export const R_FRONT = ID(20);
export const R_BACK = ID(21);
export const R_B = ID(22);
export const P = ID(30);
export const P_B = ID(31);
export const P_VAR = ID(32);
export const P_NOROOM = ID(33);
export const V1 = ID(40);
export const C_A = ID(50);
export const C_B = ID(51);
export const S_A = ID(60);
export const S_B = ID(61);
export const SI_A = ID(70);
export const SI_B = ID(71);
export const SI_VAR = ID(72);
/** Dedicated 2-unit line of P on its own sale, for cap / void tests. */
export const S_CAP = ID(62);
export const SI_CAP = ID(73);
export const SI_NOROOM = ID(74);

const SEED = `
INSERT INTO auth.users VALUES ('${U_A}'), ('${U_B}');
INSERT INTO public.shops VALUES ('${SHOP_A}', 'A'), ('${SHOP_B}', 'B');
INSERT INTO public.shop_members VALUES ('${SHOP_A}', '${U_A}', 'staff'), ('${SHOP_B}', '${U_B}', 'owner');
INSERT INTO public.rooms VALUES ('${R_FRONT}', '${SHOP_A}', 'Front'), ('${R_BACK}', '${SHOP_A}', 'Back'), ('${R_B}', '${SHOP_B}', 'B-room');
-- P: 10 units in primary room Front (trigger creates Front=10), then 4 moved to Back.
INSERT INTO public.products (id, shop_id, room_id, name, quantity) VALUES ('${P}', '${SHOP_A}', '${R_FRONT}', 'Tyre', 10);
UPDATE public.inventory_levels SET quantity = 6 WHERE product_id = '${P}' AND room_id = '${R_FRONT}';
INSERT INTO public.inventory_levels (shop_id, room_id, product_id, quantity) VALUES ('${SHOP_A}', '${R_BACK}', '${P}', 4);
INSERT INTO public.products (id, shop_id, room_id, name, quantity) VALUES ('${P_B}', '${SHOP_B}', '${R_B}', 'Other shop tyre', 5);
INSERT INTO public.products (id, shop_id, room_id, name, quantity) VALUES ('${P_VAR}', '${SHOP_A}', '${R_FRONT}', 'Battery', 0);
INSERT INTO public.product_variants (id, product_id, size, quantity) VALUES ('${V1}', '${P_VAR}', '70Ah', 5);
-- Product with no primary room but stock recorded in Back.
INSERT INTO public.products (id, shop_id, room_id, name, quantity) VALUES ('${P_NOROOM}', '${SHOP_A}', NULL, 'Rim', 3);
INSERT INTO public.inventory_levels (shop_id, room_id, product_id, quantity) VALUES ('${SHOP_A}', '${R_BACK}', '${P_NOROOM}', 3);
INSERT INTO public.customers (id, shop_id, name, balance) VALUES ('${C_A}', '${SHOP_A}', 'Amina', -500), ('${C_B}', '${SHOP_B}', 'Other', 0);
INSERT INTO public.customer_payments (shop_id, customer_id, amount) VALUES ('${SHOP_A}', '${C_A}', 100);
INSERT INTO public.sales (id, shop_id, customer_id, total_amount, amount_paid) VALUES
  ('${S_A}', '${SHOP_A}', '${C_A}', 3000, 3000),
  ('${S_B}', '${SHOP_B}', '${C_B}', 100, 100),
  ('${S_CAP}', '${SHOP_A}', '${C_A}', 300, 300);
-- SI_A is a large line so general-purpose tests never hit the return cap.
INSERT INTO public.sale_items VALUES
  ('${SI_A}', '${S_A}', '${P}', NULL, 20, 150),
  ('${SI_B}', '${S_B}', '${P_B}', NULL, 1, 100),
  ('${SI_VAR}', '${S_A}', '${P_VAR}', '${V1}', 1, 90),
  ('${SI_NOROOM}', '${S_A}', '${P_NOROOM}', NULL, 5, 10),
  ('${SI_CAP}', '${S_CAP}', '${P}', NULL, 2, 150);
`;

// ─── Database lifecycle ───────────────────────────────────────────────────────

export class TestDb {
  private constructor(readonly pg: PGlite) {}

  /** Fresh database: baseline + real level-sync helpers + seed + migrations. */
  static async create(migrations: Migration[]): Promise<TestDb> {
    const db = new TestDb(new PGlite());
    await db.exec(
      readFileSync(resolve(__dirname, "sql/baseline_schema.sql"), "utf8"),
    );
    await db.exec(levelSyncHelpers());
    await db.exec(SEED);
    for (const m of migrations) {
      try {
        await db.exec(m.sql);
      } catch (e) {
        throw new Error(`Migration ${m.name} failed: ${(e as Error).message}`);
      }
    }
    return db;
  }

  /** An empty database (no baseline, no seed): see fullChain.ts. */
  static async createEmpty(): Promise<TestDb> {
    return new TestDb(new PGlite());
  }

  /** Simple-protocol multi-statement exec. Rolls back an aborted implicit txn. */
  async exec(sql: string): Promise<void> {
    try {
      await this.pg.exec(sql);
    } catch (e) {
      await this.pg.exec("ROLLBACK").catch(() => undefined);
      throw e;
    }
  }

  async query<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<T[]> {
    return (await this.pg.query<T>(sql, params)).rows;
  }

  /** Run as the database owner (bypasses RLS, like a migration). */
  async asAdmin(): Promise<void> {
    await this.pg.exec("RESET ROLE");
  }

  /** Run as an authenticated Supabase user, or as anon when uid is null. */
  async asUser(uid: string | null): Promise<void> {
    await this.pg.exec("RESET ROLE");
    await this.pg.query(
      "SELECT set_config('request.jwt.claim.sub', $1, false)",
      [uid ?? ""],
    );
    await this.pg.exec(uid ? "SET ROLE authenticated" : "SET ROLE anon");
  }

  /** First row of an admin-context query. */
  async one<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<T> {
    await this.asAdmin();
    return (await this.query<T>(sql, params))[0];
  }

  /** Returns the error message, or null if the statement succeeded. */
  async tryExec(sql: string): Promise<string | null> {
    try {
      await this.exec(sql);
      return null;
    } catch (e) {
      return (e as Error).message;
    }
  }

  async close(): Promise<void> {
    await this.pg.close();
  }
}

// ─── Domain helpers ───────────────────────────────────────────────────────────

export type ReturnPayload = Record<string, unknown>;

export const ret = (o: ReturnPayload = {}): ReturnPayload => ({
  shop_id: SHOP_A,
  product_id: P,
  quantity: 2,
  unit_price: 150,
  refund_method: "credit",
  customer_id: C_A,
  sale_id: S_A,
  sale_item_id: SI_A,
  ...o,
});

export async function callReturn(
  db: TestDb,
  payload: ReturnPayload,
): Promise<{ id?: string; error?: string }> {
  try {
    const rows = await db.query<{ id: string }>(
      "SELECT public.process_customer_return($1::jsonb) AS id",
      [JSON.stringify(payload)],
    );
    return { id: rows[0].id };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

export interface Snapshot {
  total: number;
  level_sum: number;
  front: number | null;
  back: number | null;
  returns: number;
  stock_mv: number;
  ledger: number;
  balance: string;
}

export async function callVoid(
  db: TestDb,
  saleId: string,
  shopId = SHOP_A,
): Promise<string | null> {
  return db.tryExec(`SELECT public.void_sale('${saleId}', '${shopId}')`);
}

/** Stock, ledger and credit state for one product (admin view). */
export function snapshot(db: TestDb, productId = P): Promise<Snapshot> {
  return db.one<Snapshot>(
    `SELECT
       (SELECT quantity FROM public.products WHERE id = $1) AS total,
       (SELECT COALESCE(sum(quantity), 0)::int FROM public.inventory_levels
         WHERE product_id = $1 AND variant_id IS NULL) AS level_sum,
       (SELECT quantity FROM public.inventory_levels
         WHERE product_id = $1 AND room_id = '${R_FRONT}' AND variant_id IS NULL) AS front,
       (SELECT quantity FROM public.inventory_levels
         WHERE product_id = $1 AND room_id = '${R_BACK}' AND variant_id IS NULL) AS back,
       (SELECT count(*)::int FROM public.customer_returns) AS returns,
       (SELECT count(*)::int FROM public.stock_movements) AS stock_mv,
       (SELECT count(*)::int FROM public.inventory_movements) AS ledger,
       (SELECT balance::text FROM public.customers WHERE id = '${C_A}') AS balance`,
    [productId],
  );
}

/** Replace the final COMMIT with a forced error, to prove the file is atomic. */
export function withInjectedFailureBeforeCommit(sql: string): string {
  const out = sql.replace(/\nCOMMIT;\s*$/, "\nSELECT 1/0;\nCOMMIT;\n");
  if (out === sql) throw new Error("Migration does not end with COMMIT;");
  return out;
}
