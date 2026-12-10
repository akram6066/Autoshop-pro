/** 20261209170000_business_360_overview.sql: the new Business 360 facts, with non-zero data. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ID, TestDb } from "./harness";
import { fullChainDb } from "./fullChain";
import { runAs, seedUsers } from "./roleHelpers";

const ADMIN = ID(9961),
  OWNER = ID(9962),
  STAFF = ID(9963),
  NEVER = ID(9964);
let db: TestDb;
let shop: string;

const overview = async (as: string) => {
  const r = await runAs<{
    o: Record<string, unknown> & {
      inventory: unknown;
      categories: unknown;
      records: unknown;
      contact: unknown;
      counts: unknown;
      recentLogins: Array<{ email: string }>;
    };
  }>(
    db,
    "service_role",
    null,
    "SELECT public.admin_business_overview($1, $2) AS o",
    [as, shop],
  );
  if (r.error) throw new Error(r.error);
  return r.rows![0].o;
};

beforeAll(async () => {
  db = await fullChainDb();
  await seedUsers(db, [
    [ADMIN, "a@t.test"],
    [OWNER, "owner@t.test"],
    [STAFF, "staff@t.test"],
    [NEVER, "never@t.test"],
  ]);
  await db.asAdmin();
  await db.query(
    "INSERT INTO public.platform_admins (user_id, role) VALUES ($1, 'super_admin')",
    [ADMIN],
  );
  shop = (
    await db.query<{ id: string }>(
      "INSERT INTO public.shops (name, billing_owner_id) VALUES ('Overview Shop', $1) RETURNING id",
      [OWNER],
    )
  )[0].id;
  await db.query(
    "INSERT INTO public.shop_members (shop_id, user_id, role) VALUES ($1,$2,'owner'),($1,$3,'staff'),($1,$4,'staff')",
    [shop, OWNER, STAFF, NEVER],
  );
  const room = (
    await db.query<{ id: string }>(
      "INSERT INTO public.rooms (shop_id, name) VALUES ($1,'Main') RETURNING id",
      [shop],
    )
  )[0].id;
  // 3 tyre lines (10+5 units), 1 battery line (7 units), 1 archived line (99 units, must not count)
  await db.query(
    `INSERT INTO public.products (shop_id, room_id, name, sku, category, quantity, is_archived) VALUES
       ($1,$2,'T1','T-1','Tyres',10,false), ($1,$2,'T2','T-2','Tyres',5,false), ($1,$2,'B1','B-1','Batteries',7,false), ($1,$2,'Old','O-1','Rims',99,true)`,
    [shop, room],
  );
  await db.query(
    "UPDATE public.subscriptions SET billing_phone = '+254700000001' WHERE user_id = $1",
    [OWNER],
  );
  await db.query(
    "UPDATE auth.users SET last_sign_in_at = now() - interval '1 day' WHERE id = $1",
    [OWNER],
  );
  await db.query(
    "UPDATE auth.users SET last_sign_in_at = now() - interval '2 hours' WHERE id = $1",
    [STAFF],
  );
}, 300_000);
afterAll(async () => {
  await db?.close();
});

describe("admin_business_overview", () => {
  it("reports inventory excluding archived lines", async () => {
    const o = await overview(ADMIN);
    expect(o.inventory).toEqual({ productLines: 3, unitsInStock: 22 });
  });

  it("lists main product categories by size (archived excluded)", async () => {
    const o = await overview(ADMIN);
    expect(o.categories).toEqual([
      { category: "Tyres", products: 2 },
      { category: "Batteries", products: 1 },
    ]);
  });

  it("reports record counts including archived rows as stored data", async () => {
    const o = await overview(ADMIN);
    expect(o.records).toMatchObject({
      products: 4,
      sales: 0,
      saleItems: 0,
      stockMovements: 0,
      customers: 0,
    });
  });

  it("reports contact details and employees", async () => {
    const o = await overview(ADMIN);
    expect(o.contact).toEqual({
      email: "owner@t.test",
      billingPhone: "+254700000001",
    });
    expect(o.counts).toMatchObject({ members: 3, staff: 2, locations: 1 });
  });

  it("recent sign-ins are newest first and skip members who never signed in", async () => {
    const o = await overview(ADMIN);
    expect(o.recentLogins.map((l) => l.email)).toEqual([
      "staff@t.test",
      "owner@t.test",
    ]);
  });

  it("still refuses anyone who is not a platform admin", async () => {
    await expect(overview(OWNER)).rejects.toThrow(/platform admin/i);
  });
});
