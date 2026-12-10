/**
 * manage_product / manage_customer INSERT: an id that already belongs to
 * ANOTHER shop must never report success.
 *
 * Both functions insert with ON CONFLICT (id) DO NOTHING so a replay of an
 * applied command is an idempotent no-op. That also swallowed an id owned by a
 * different shop and returned success for a row that was never saved. Now such
 * an INSERT raises "Sync conflict: ..." (SQLSTATE 23505, a permanent failure on
 * the client), while a same-shop replay stays a silent no-op (no creator is
 * stored on these tables, so a same-shop id cannot be attributed).
 *
 * manage_product: 20261107190000 (section 7). manage_customer: 20261107140000.
 * Both are loaded by featureMigrations().
 *
 * Run with: npm run test:db
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  TestDb,
  featureMigrations,
  ID,
  U_A,
  U_B,
  SHOP_A,
  SHOP_B,
  R_FRONT,
  P,
  P_B,
  C_A,
  C_B,
} from "./harness";

const CONFLICT = /^Sync conflict: /;

let db: TestDb;

async function call(
  user: string,
  fn: "manage_product" | "manage_customer",
  op: string,
  payload: Record<string, unknown>,
): Promise<{ id?: string; error?: string }> {
  await db.asUser(user);
  try {
    const rows = await db.query<{ id: string }>(
      `SELECT public.${fn}($1, $2::jsonb) AS id`,
      [op, JSON.stringify(payload)],
    );
    return { id: rows[0]?.id };
  } catch (e) {
    await db.exec("ROLLBACK").catch(() => undefined);
    return { error: (e as Error).message };
  } finally {
    await db.asAdmin();
  }
}

const product = (o: Record<string, unknown>) => ({
  shop_id: SHOP_A,
  name: "Squatter tyre",
  sku: "SQ-1",
  category: "tires",
  quantity: 9,
  price: 1,
  ...o,
});
const customer = (o: Record<string, unknown>) => ({
  shop_id: SHOP_A,
  name: "Squatter",
  phone: "000",
  ...o,
});

const rows = (sql: string) => db.query(sql);
const count = async (table: string) =>
  Number(
    (await db.one<{ n: number }>(`SELECT count(*) AS n FROM public.${table}`))
      .n,
  );

beforeAll(async () => {
  db = await TestDb.create(featureMigrations());
  await db.asAdmin();
  // manage_product reads profiles.is_admin, which the shared baseline lacks.
  await db.exec(
    `CREATE TABLE public.profiles (id uuid PRIMARY KEY, is_admin boolean DEFAULT false);
     INSERT INTO public.profiles VALUES ('${U_A}', false), ('${U_B}', false);`,
  );
});
afterAll(async () => db?.close());

// ─── manage_product ───────────────────────────────────────────────────────────

describe("manage_product INSERT", () => {
  it("an id owned by ANOTHER shop is a conflict; the other shop's row and every count are untouched", async () => {
    const before = {
      products: await count("products"),
      levels: await count("inventory_levels"),
      row: await rows(`SELECT * FROM public.products WHERE id = '${P_B}'`),
    };
    const r = await call(
      U_A,
      "manage_product",
      "INSERT",
      product({ id: P_B, room_id: R_FRONT }),
    );
    expect(r.error, JSON.stringify(r)).toMatch(CONFLICT);
    expect(await count("products")).toBe(before.products);
    expect(await count("inventory_levels")).toBe(before.levels);
    expect(
      await rows(`SELECT * FROM public.products WHERE id = '${P_B}'`),
    ).toEqual(before.row);
  });

  it("a same-shop replay of an existing id is still an idempotent no-op (row unchanged)", async () => {
    const before = await rows(
      `SELECT * FROM public.products WHERE id = '${P}'`,
    );
    const n = await count("products");
    const r = await call(
      U_A,
      "manage_product",
      "INSERT",
      product({ id: P, name: "Different name" }),
    );
    expect(r).toEqual({ id: P });
    expect(await count("products")).toBe(n);
    expect(
      await rows(`SELECT * FROM public.products WHERE id = '${P}'`),
    ).toEqual(before);
  });

  it("a new id is inserted for the caller's shop", async () => {
    const id = ID(3600);
    expect(
      await call(U_A, "manage_product", "INSERT", product({ id })),
    ).toEqual({ id });
    expect(
      await db.one<{ shop_id: string; name: string }>(
        `SELECT shop_id, name FROM public.products WHERE id = '${id}'`,
      ),
    ).toEqual({ shop_id: SHOP_A, name: "Squatter tyre" });
  });

  it("the other shop's own member can still insert their own new product", async () => {
    const id = ID(3601);
    expect(
      await call(
        U_B,
        "manage_product",
        "INSERT",
        product({ id, shop_id: SHOP_B, sku: "B-9" }),
      ),
    ).toEqual({ id });
  });

  it("a non-member is still 'Not authorized' (membership is checked before any id lookup)", async () => {
    const r = await call(
      U_B,
      "manage_product",
      "INSERT",
      product({ id: P }), // shop A, caller belongs to B only
    );
    expect(r.error, JSON.stringify(r)).toMatch(/Not authorized/);
  });

  it("UPDATE of another shop's id is unchanged: a scoped no-op that changes nothing", async () => {
    const before = await rows(
      `SELECT * FROM public.products WHERE id = '${P_B}'`,
    );
    const r = await call(U_A, "manage_product", "UPDATE", {
      id: P_B,
      shop_id: SHOP_A,
      name: "Hijack",
    });
    expect(r).toEqual({ id: P_B });
    expect(
      await rows(`SELECT * FROM public.products WHERE id = '${P_B}'`),
    ).toEqual(before);
  });
});

// ─── manage_customer ──────────────────────────────────────────────────────────

describe("manage_customer INSERT", () => {
  it("an id owned by ANOTHER shop is a conflict; the other shop's row is untouched", async () => {
    const before = {
      customers: await count("customers"),
      row: await rows(`SELECT * FROM public.customers WHERE id = '${C_B}'`),
    };
    const r = await call(
      U_A,
      "manage_customer",
      "INSERT",
      customer({ id: C_B }),
    );
    expect(r.error, JSON.stringify(r)).toMatch(CONFLICT);
    expect(await count("customers")).toBe(before.customers);
    expect(
      await rows(`SELECT * FROM public.customers WHERE id = '${C_B}'`),
    ).toEqual(before.row);
  });

  it("a same-shop replay of an existing id is still an idempotent no-op (row unchanged)", async () => {
    const before = await rows(
      `SELECT * FROM public.customers WHERE id = '${C_A}'`,
    );
    const n = await count("customers");
    const r = await call(
      U_A,
      "manage_customer",
      "INSERT",
      customer({ id: C_A, name: "Different name" }),
    );
    expect(r).toEqual({ id: C_A });
    expect(await count("customers")).toBe(n);
    expect(
      await rows(`SELECT * FROM public.customers WHERE id = '${C_A}'`),
    ).toEqual(before);
  });

  it("a new id is inserted for the caller's shop, and can be updated and deleted as before", async () => {
    const id = ID(3610);
    expect(
      await call(U_A, "manage_customer", "INSERT", customer({ id })),
    ).toEqual({ id });
    expect(
      await db.one<{ shop_id: string }>(
        `SELECT shop_id FROM public.customers WHERE id = '${id}'`,
      ),
    ).toEqual({ shop_id: SHOP_A });
    expect(
      await call(U_A, "manage_customer", "UPDATE", {
        id,
        shop_id: SHOP_A,
        name: "Renamed",
      }),
    ).toEqual({ id });
    expect(
      (
        await db.one<{ name: string }>(
          `SELECT name FROM public.customers WHERE id = '${id}'`,
        )
      ).name,
    ).toBe("Renamed");
    expect(
      await call(U_A, "manage_customer", "DELETE", { id, shop_id: SHOP_A }),
    ).toEqual({ id });
    expect(
      await rows(`SELECT 1 FROM public.customers WHERE id = '${id}'`),
    ).toEqual([]);
  });

  it("a non-member is still 'Not authorized'", async () => {
    const r = await call(
      U_B,
      "manage_customer",
      "INSERT",
      customer({ id: ID(3611) }), // shop A, caller belongs to B only
    );
    expect(r.error, JSON.stringify(r)).toMatch(/Not authorized/);
  });

  it("DELETE of another shop's id is unchanged: a scoped no-op", async () => {
    const before = await rows(
      `SELECT * FROM public.customers WHERE id = '${C_B}'`,
    );
    expect(
      await call(U_A, "manage_customer", "DELETE", {
        id: C_B,
        shop_id: SHOP_A,
      }),
    ).toEqual({ id: C_B });
    expect(
      await rows(`SELECT * FROM public.customers WHERE id = '${C_B}'`),
    ).toEqual(before);
  });
});
