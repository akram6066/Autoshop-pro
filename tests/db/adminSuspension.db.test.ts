/**
 * Full-chain checks for 20261209110000_admin_suspension_and_overview.sql: a suspended business
 * cannot add records but can still be read, reactivation restores writes, and the admin
 * aggregate functions are callable only by an admin and only through the service role.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ID, TestDb } from "./harness";
import { fullChainDb } from "./fullChain";
import { runAs, seedUsers } from "./roleHelpers";

const ADMIN = ID(9901);
const OWNER = ID(9902);
const NOBODY = ID(9903);
let db: TestDb;
let shopId: string;

/** Runs as service_role; throws on a database error so `.rejects` assertions work. */
const asService = async <T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = [],
) => {
  const r = await runAs<T>(db, "service_role", null, sql, params);
  if (r.error) throw new Error(r.error);
  return { rows: r.rows ?? [] };
};
const asUser = async (uid: string, sql: string, params: unknown[] = []) => {
  const r = await runAs(db, "authenticated", uid, sql, params);
  if (r.error) throw new Error(r.error);
  return r;
};

beforeAll(async () => {
  db = await fullChainDb();
  await seedUsers(db, [
    [ADMIN, "admin-susp@test.local"],
    [OWNER, "owner-susp@test.local"],
    [NOBODY, "nobody-susp@test.local"],
  ]);
  await db.asAdmin();
  await db.query(
    "INSERT INTO public.platform_admins (user_id, role) VALUES ($1, 'super_admin')",
    [ADMIN],
  );
  const s = await db.query<{ id: string }>(
    "INSERT INTO public.shops (name, billing_owner_id) VALUES ('Susp Shop', $1) RETURNING id",
    [OWNER],
  );
  shopId = s[0].id;
  await db.query(
    "INSERT INTO public.shop_members (shop_id, user_id, role) VALUES ($1, $2, 'owner')",
    [shopId, OWNER],
  );
}, 300_000);

afterAll(async () => {
  await db?.close();
});

const addRoom = async (name: string) => {
  await db.asAdmin();
  return db.query("INSERT INTO public.rooms (shop_id, name) VALUES ($1, $2)", [
    shopId,
    name,
  ]);
};

describe("business suspension is enforced in the database", () => {
  it("allows writes while active", async () => {
    await expect(addRoom("before")).resolves.toBeDefined();
  });

  it("blocks new records once suspended, but reads still work", async () => {
    await db.asAdmin();
    await db.query(
      "UPDATE public.shops SET suspended_at = now(), suspended_reason = 'test' WHERE id = $1",
      [shopId],
    );
    await expect(addRoom("during")).rejects.toThrow(/shop_suspended/);
    const rooms = await db.query(
      "SELECT 1 FROM public.rooms WHERE shop_id = $1",
      [shopId],
    );
    expect(rooms.length).toBeGreaterThan(0);
  });

  it("does not affect other businesses", async () => {
    await db.asAdmin();
    const other = await db.query<{ id: string }>(
      "INSERT INTO public.shops (name) VALUES ('Other') RETURNING id",
    );
    await expect(
      db.query("INSERT INTO public.rooms (shop_id, name) VALUES ($1, 'ok')", [
        other[0].id,
      ]),
    ).resolves.toBeDefined();
  });

  it("reactivating restores writes", async () => {
    await db.asAdmin();
    await db.query(
      "UPDATE public.shops SET suspended_at = NULL, suspended_reason = NULL WHERE id = $1",
      [shopId],
    );
    await expect(addRoom("after")).resolves.toBeDefined();
  });
});

describe("admin aggregate functions", () => {
  it("dashboard overview works for an admin and returns real counts", async () => {
    const r = await asService<{ o: { businesses: { total: number } } }>(
      "SELECT public.admin_dashboard_overview($1, now() - interval '30 days', now()) AS o",
      [ADMIN],
    );
    expect(r.rows[0].o.businesses.total).toBeGreaterThanOrEqual(1);
  });

  it("refuses a caller who is not a platform admin", async () => {
    await expect(
      asService("SELECT public.admin_dashboard_overview($1, NULL, NULL)", [
        NOBODY,
      ]),
    ).rejects.toThrow(/platform admin/i);
    await expect(
      asService("SELECT public.admin_list_payments($1)", [NOBODY]),
    ).rejects.toThrow(/platform admin/i);
    await expect(
      asService("SELECT public.admin_list_audit($1)", [NOBODY]),
    ).rejects.toThrow(/platform admin/i);
    await expect(
      asService("SELECT public.admin_business_overview($1, $2)", [
        NOBODY,
        shopId,
      ]),
    ).rejects.toThrow(/platform admin/i);
    await expect(
      asService("SELECT public.admin_search_users($1)", [NOBODY]),
    ).rejects.toThrow(/platform admin/i);
  });

  it("ordinary signed-in users cannot call them even with an admin's id", async () => {
    await expect(
      asUser(NOBODY, "SELECT public.admin_dashboard_overview($1, NULL, NULL)", [
        ADMIN,
      ]),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      asUser(NOBODY, "SELECT public.admin_list_audit($1)", [ADMIN]),
    ).rejects.toThrow(/permission denied/i);
  });

  it("rejects an inverted date range and an unknown status", async () => {
    await expect(
      asService(
        "SELECT public.admin_dashboard_overview($1, now(), now() - interval '1 day')",
        [ADMIN],
      ),
    ).rejects.toThrow(/Invalid date range/);
    await expect(
      asService("SELECT public.admin_list_payments($1, 'bogus')", [ADMIN]),
    ).rejects.toThrow(/Invalid status/);
  });

  it("business overview returns the shop and 404s for unknown ids", async () => {
    const r = await asService<{ o: { shop: { name: string } } }>(
      "SELECT public.admin_business_overview($1, $2) AS o",
      [ADMIN, shopId],
    );
    expect(r.rows[0].o.shop.name).toBe("Susp Shop");
    await expect(
      asService("SELECT public.admin_business_overview($1, $2)", [
        ADMIN,
        ID(1),
      ]),
    ).rejects.toThrow(/not found/i);
  });

  it("payments and user search paginate", async () => {
    const p = await asService<{ r: { total: number; rows: unknown[] } }>(
      "SELECT public.admin_list_payments($1, NULL, '', 1, 5) AS r",
      [ADMIN],
    );
    expect(p.rows[0].r.rows.length).toBeLessThanOrEqual(5);
    const u = await asService<{ r: { total: number; rows: unknown[] } }>(
      "SELECT public.admin_search_users($1, '', NULL, NULL, 1, 2) AS r",
      [ADMIN],
    );
    expect(u.rows[0].r.rows.length).toBeLessThanOrEqual(2);
    expect(u.rows[0].r.total).toBeGreaterThanOrEqual(3);
  });
});
