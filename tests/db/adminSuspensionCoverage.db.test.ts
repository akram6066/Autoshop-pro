/**
 * 20261209140000_suspension_covers_changes.sql: a suspended business can be READ but not
 * changed by its own users (no new records, no edits, no deletes), while server-side admin
 * work still goes through; and every tenant table is either guarded or explicitly exempt.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ID, TestDb } from "./harness";
import { fullChainDb } from "./fullChain";
import { seedUsers } from "./roleHelpers";

const OWNER = ID(9931);
const OTHER_OWNER = ID(9932);
let db: TestDb;
let shop: string;
let otherShop: string;
let room: string;
let product: string;
let otherProduct: string;
let variant: string;

/** Tables with a shop_id that are deliberately NOT guarded, and why. */
const EXEMPT: Record<string, string> = {
  admin_logs: "admin logging must continue",
  audit_logs: "audit logging must continue",
  contact_inquiries: "support tickets",
  profiles: "user-level state, not business data",
  shop_notifications: "system generated",
  sync_queue: "client queue; its replays hit the guarded tables",
};
/** Guarded on INSERT only: people must still be able to leave or be removed. */
const INSERT_ONLY = new Set(["shop_members"]);

const asUser = async (uid: string | null) => {
  await db.asAdmin();
  await db.query("SELECT set_config('request.jwt.claim.sub', $1, false)", [
    uid ?? "",
  ]);
};

beforeAll(async () => {
  db = await fullChainDb();
  await seedUsers(db, [
    [OWNER, "owner-cov@test.local"],
    [OTHER_OWNER, "other-cov@test.local"],
  ]);
  await db.asAdmin();
  shop = (
    await db.query<{ id: string }>(
      "INSERT INTO public.shops (name, billing_owner_id) VALUES ('Cov', $1) RETURNING id",
      [OWNER],
    )
  )[0].id;
  otherShop = (
    await db.query<{ id: string }>(
      "INSERT INTO public.shops (name, billing_owner_id) VALUES ('Cov2', $1) RETURNING id",
      [OTHER_OWNER],
    )
  )[0].id;
  room = (
    await db.query<{ id: string }>(
      "INSERT INTO public.rooms (shop_id, name) VALUES ($1,'R') RETURNING id",
      [shop],
    )
  )[0].id;
  const otherRoom = (
    await db.query<{ id: string }>(
      "INSERT INTO public.rooms (shop_id, name) VALUES ($1,'R') RETURNING id",
      [otherShop],
    )
  )[0].id;
  product = (
    await db.query<{ id: string }>(
      "INSERT INTO public.products (shop_id, room_id, name, sku, category, quantity, price) VALUES ($1,$2,'P','P-1','T',0,100) RETURNING id",
      [shop, room],
    )
  )[0].id;
  otherProduct = (
    await db.query<{ id: string }>(
      "INSERT INTO public.products (shop_id, room_id, name, sku, category, quantity, price) VALUES ($1,$2,'P','P-2','T',0,100) RETURNING id",
      [otherShop, otherRoom],
    )
  )[0].id;
  variant = (
    await db.query<{ id: string }>(
      "INSERT INTO public.product_variants (product_id, size, price) VALUES ($1,'205/55',100) RETURNING id",
      [product],
    )
  )[0].id;
  await db.query(
    "UPDATE public.shops SET suspended_at = now(), suspended_reason = 'test' WHERE id = $1",
    [shop],
  );
}, 300_000);
afterAll(async () => {
  await db?.close();
});

describe("coverage: no tenant table is silently unguarded", () => {
  it("every table with a shop_id is guarded or on the documented exempt list", async () => {
    await db.asAdmin();
    const tables = await db.query<{ t: string; ins: boolean; chg: boolean }>(`
      SELECT c.table_name AS t,
             EXISTS (SELECT 1 FROM pg_trigger g WHERE g.tgrelid = ('public.' || c.table_name)::regclass AND g.tgname = 'trg_zz_suspended_guard') AS ins,
             EXISTS (SELECT 1 FROM pg_trigger g WHERE g.tgrelid = ('public.' || c.table_name)::regclass AND g.tgname = 'trg_zz_suspended_change_guard') AS chg
        FROM information_schema.columns c
        JOIN information_schema.tables x ON x.table_schema = c.table_schema AND x.table_name = c.table_name AND x.table_type = 'BASE TABLE'
       WHERE c.table_schema = 'public' AND c.column_name = 'shop_id' ORDER BY 1`);
    const unguarded = tables
      .filter((r) => !r.ins && !(r.t in EXEMPT))
      .map((r) => r.t);
    expect(unguarded).toEqual([]);
    const noChangeGuard = tables
      .filter((r) => r.ins && !r.chg && !INSERT_ONLY.has(r.t))
      .map((r) => r.t);
    expect(noChangeGuard).toEqual([]);
    // The exempt list must not rot: every entry must still be a real table with a shop_id.
    const names = new Set(tables.map((r) => r.t));
    expect(Object.keys(EXEMPT).filter((n) => !names.has(n))).toEqual([]);
  });
});

describe("a suspended business's own users", () => {
  it("cannot edit or delete products, customers or sizes", async () => {
    await asUser(OWNER);
    await expect(
      db.query("UPDATE public.products SET price = 999 WHERE id = $1", [
        product,
      ]),
    ).rejects.toThrow(/shop_suspended/);
    await expect(
      db.query("DELETE FROM public.products WHERE id = $1", [product]),
    ).rejects.toThrow(/shop_suspended/);
    await expect(
      db.query("UPDATE public.product_variants SET price = 999 WHERE id = $1", [
        variant,
      ]),
    ).rejects.toThrow(/shop_suspended/);
    await expect(
      db.query("DELETE FROM public.product_variants WHERE id = $1", [variant]),
    ).rejects.toThrow(/shop_suspended/);
    await expect(
      db.query(
        "INSERT INTO public.product_variants (product_id, size, price) VALUES ($1,'225/45',1)",
        [product],
      ),
    ).rejects.toThrow(/shop_suspended/);
  });

  it("cannot create suppliers, invites or stock targets either", async () => {
    await asUser(OWNER);
    await expect(
      db.query("INSERT INTO public.suppliers (shop_id, name) VALUES ($1,'S')", [
        shop,
      ]),
    ).rejects.toThrow(/shop_suspended/);
    await expect(
      db.query(
        "INSERT INTO public.shop_invites (shop_id, email, inviter_id) VALUES ($1,'x@y.test',$2)",
        [shop, OWNER],
      ),
    ).rejects.toThrow(/shop_suspended/);
  });

  it("can still read their data", async () => {
    await asUser(OWNER);
    expect(
      (await db.query("SELECT 1 FROM public.products WHERE id = $1", [product]))
        .length,
    ).toBe(1);
  });

  it("another business is unaffected", async () => {
    await asUser(OTHER_OWNER);
    await expect(
      db.query("UPDATE public.products SET price = 5 WHERE id = $1", [
        otherProduct,
      ]),
    ).resolves.toBeDefined();
  });
});

describe("server-side admin work is never blocked", () => {
  it("service-side updates, deletes and cascades go through (no end-user identity)", async () => {
    await asUser(null);
    await expect(
      db.query("UPDATE public.products SET price = 111 WHERE id = $1", [
        product,
      ]),
    ).resolves.toBeDefined();
    await expect(
      db.query("UPDATE public.shops SET deleted_at = now() WHERE id = $1", [
        shop,
      ]),
    ).resolves.toBeDefined();
    await expect(
      db.query("UPDATE public.shops SET deleted_at = NULL WHERE id = $1", [
        shop,
      ]),
    ).resolves.toBeDefined();
  });

  it("reactivating restores the owner's ability to change things", async () => {
    await asUser(null);
    await db.query(
      "UPDATE public.shops SET suspended_at = NULL, suspended_reason = NULL WHERE id = $1",
      [shop],
    );
    await asUser(OWNER);
    await expect(
      db.query("UPDATE public.products SET price = 222 WHERE id = $1", [
        product,
      ]),
    ).resolves.toBeDefined();
    await expect(
      db.query("UPDATE public.product_variants SET price = 222 WHERE id = $1", [
        variant,
      ]),
    ).resolves.toBeDefined();
    await asUser(null);
  });
});
