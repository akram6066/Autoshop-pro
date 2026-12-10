/**
 * 20261124100000_manage_product_owner_only_prices.sql
 *
 * manage_product: only an owner of the shop (or a platform admin) may create a
 * product with a price or change a price. Staff keep every other product
 * operation they had. Enforced in the function, so these tests call the RPC
 * directly as each user (no UI).
 *
 * The database is the deployed shape: featureMigrations() (which contains the
 * PREVIOUS manage_product body, 20261107190000 section 7), profiles with
 * is_admin and no UPDATE privilege on it (the migration refuses otherwise),
 * then the migration under test. A marker check proves the new body is the one
 * being exercised.
 *
 * Out of scope (documented, separate task): record_sale's unit-price validation.
 *
 * Run with: npm run test:db
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  TestDb,
  featureMigrations,
  readMigration,
  ID,
  U_A,
  U_B,
  SHOP_A,
  SHOP_B,
  R_FRONT,
  R_B,
  P,
  P_B,
} from "./harness";

const MIGRATION = "20261124100000_manage_product_owner_only_prices.sql";
const U_OWNER = ID(3); // owner of SHOP A
const U_ADM = ID(6); // platform admin, member of no shop
const U_X = ID(5); // member of no shop, not an admin
const U_A_STAFF = U_A; // staff of SHOP A (shared seed)
const U_B_OWNER = U_B; // owner of SHOP B (shared seed)

const NO_PRICE = "Only owners can set prices";
const NO_REPRICE = "Only owners can change prices";
const NOT_AUTH = "Not authorized";

let db: TestDb;

const CALL = "SELECT public.manage_product($1, $2::jsonb) AS id";

async function call(
  user: string,
  op: string,
  payload: Record<string, unknown>,
): Promise<{ id?: string; error?: string }> {
  await db.asUser(user);
  try {
    const rows = await db.query<{ id: string }>(CALL, [
      op,
      JSON.stringify(payload),
    ]);
    return { id: rows[0]?.id };
  } catch (e) {
    await db.exec("ROLLBACK").catch(() => undefined);
    return { error: (e as Error).message };
  } finally {
    await db.asAdmin();
  }
}

const newProduct = (o: Record<string, unknown>) => ({
  shop_id: SHOP_A,
  name: "Tyre 205/55",
  sku: "T-205",
  category: "tires",
  quantity: 0,
  min_stock: 2,
  size: "205/55R16",
  ...o,
});

const row = async (id: string) =>
  (
    await db.query<{
      price: string;
      name: string;
      sku: string;
      shop_id: string;
      updated_at: string;
    }>(
      `SELECT price::text, name, sku, shop_id, updated_at::text FROM public.products WHERE id = '${id}'`,
    )
  )[0];
const count = async (sql: string) =>
  Number((await db.one<{ n: number }>(sql)).n);
const productCount = () => count("SELECT count(*) AS n FROM public.products");
const levelCount = () =>
  count("SELECT count(*) AS n FROM public.inventory_levels");

/** Seeds a product of SHOP A priced 100 directly (bypassing the RPC). */
async function seed(id: string, price = 100, name = "Seeded") {
  await db.asAdmin();
  await db.exec(
    `INSERT INTO public.products (id, shop_id, room_id, name, sku, price, quantity) VALUES ('${id}', '${SHOP_A}', '${R_FRONT}', '${name}', 'SK-${id.slice(-4)}', ${price}, 0)`,
  );
}

beforeAll(async () => {
  db = await TestDb.create(featureMigrations());
  await db.asAdmin();
  await db.exec(
    `ALTER TABLE public.products
       ADD COLUMN IF NOT EXISTS is_archived boolean NOT NULL DEFAULT false,
       ADD COLUMN IF NOT EXISTS archived_at timestamptz,
       ADD COLUMN IF NOT EXISTS archive_reason text;
     CREATE TABLE IF NOT EXISTS public.shop_notifications (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), shop_id uuid, title text, message text);
     CREATE TABLE public.profiles (id uuid PRIMARY KEY, is_admin boolean DEFAULT false);
     INSERT INTO auth.users VALUES ('${U_OWNER}'), ('${U_ADM}'), ('${U_X}');
     INSERT INTO public.profiles VALUES ('${U_A}', false), ('${U_B}', false), ('${U_OWNER}', false), ('${U_ADM}', true), ('${U_X}', false);
     INSERT INTO public.shop_members VALUES ('${SHOP_A}', '${U_OWNER}', 'owner');
     REVOKE UPDATE ON public.profiles FROM PUBLIC, anon, authenticated;`,
  );
  const err = await db.tryExec(readMigration(MIGRATION).sql);
  expect(err, "migration must apply").toBeNull();
  const rows = await db.query<{ ok: boolean }>(
    `SELECT position('Only owners can set prices' in prosrc) > 0 AS ok FROM pg_proc WHERE proname = 'manage_product'`,
  );
  expect(rows).toHaveLength(1);
  expect(rows[0].ok, "manage_product must be the new body").toBe(true);
});
afterAll(async () => db?.close());

// ─── INSERT ───────────────────────────────────────────────────────────────────

describe("INSERT", () => {
  it("staff cannot create a product with a price: refused, nothing written (no product, no level)", async () => {
    const [p0, l0] = [await productCount(), await levelCount()];
    const r = await call(
      U_A_STAFF,
      "INSERT",
      newProduct({ id: ID(4001), price: 100, quantity: 7, room_id: R_FRONT }),
    );
    expect(r.error, JSON.stringify(r)).toBe(NO_PRICE);
    expect(await productCount()).toBe(p0);
    expect(await levelCount()).toBe(l0);
    expect(await row(ID(4001))).toBeUndefined();
  });

  it("a replay of the refused staff INSERT is refused again, the same way", async () => {
    const first = await call(
      U_A_STAFF,
      "INSERT",
      newProduct({ id: ID(4002), price: 100 }),
    );
    const again = await call(
      U_A_STAFF,
      "INSERT",
      newProduct({ id: ID(4002), price: 100 }),
    );
    expect(first.error).toBe(NO_PRICE);
    expect(again.error).toBe(NO_PRICE);
    expect(await row(ID(4002))).toBeUndefined();
  });

  it("staff cannot use a string/decimal price to slip past the gate", async () => {
    expect(
      (
        await call(
          U_A_STAFF,
          "INSERT",
          newProduct({ id: ID(4003), price: "0.01" }),
        )
      ).error,
    ).toBe(NO_PRICE);
    expect(
      (await call(U_A_STAFF, "INSERT", newProduct({ id: ID(4003), price: -5 })))
        .error,
    ).toBe(NO_PRICE);
    expect(await row(ID(4003))).toBeUndefined();
  });

  it("staff CAN still create a product without a price (absent, null or 0): stored at price 0, stock and level preserved", async () => {
    for (const [n, extra] of [
      [4010, {}],
      [4011, { price: null }],
      [4012, { price: 0 }],
    ] as const) {
      const r = await call(
        U_A_STAFF,
        "INSERT",
        newProduct({ id: ID(n), quantity: 6, room_id: R_FRONT, ...extra }),
      );
      expect(r.error, JSON.stringify(r)).toBeUndefined();
      expect(r.id).toBe(ID(n));
      expect(Number((await row(ID(n))).price)).toBe(0);
      expect(
        await count(
          `SELECT quantity AS n FROM public.products WHERE id = '${ID(n)}'`,
        ),
      ).toBe(6);
      expect(
        await count(
          `SELECT COALESCE(sum(quantity),0) AS n FROM public.inventory_levels WHERE product_id = '${ID(n)}'`,
        ),
      ).toBe(6);
    }
  });

  it("a replay of an accepted staff INSERT is idempotent (one row, no error)", async () => {
    const before = await productCount();
    const r = await call(
      U_A_STAFF,
      "INSERT",
      newProduct({ id: ID(4010), quantity: 6, room_id: R_FRONT }),
    );
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    expect(await productCount()).toBe(before);
  });

  it("owner creates a product at any price; stock and level are written as before", async () => {
    const r = await call(
      U_OWNER,
      "INSERT",
      newProduct({
        id: ID(4020),
        price: 1234.5,
        quantity: 3,
        room_id: R_FRONT,
      }),
    );
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    expect(Number((await row(ID(4020))).price)).toBe(1234.5);
    expect(
      await count(
        `SELECT COALESCE(sum(quantity),0) AS n FROM public.inventory_levels WHERE product_id = '${ID(4020)}'`,
      ),
    ).toBe(3);
  });

  it("owner replay is idempotent and never overwrites the stored price", async () => {
    const before = await productCount();
    const r = await call(
      U_OWNER,
      "INSERT",
      newProduct({ id: ID(4020), price: 1, quantity: 99, room_id: R_FRONT }),
    );
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    expect(await productCount()).toBe(before);
    expect(Number((await row(ID(4020))).price)).toBe(1234.5);
  });

  it("a staff REPLAY of an id the owner already created with a price is refused and changes nothing", async () => {
    const r = await call(
      U_A_STAFF,
      "INSERT",
      newProduct({ id: ID(4020), price: 1, quantity: 99 }),
    );
    expect(r.error).toBe(NO_PRICE);
    expect(Number((await row(ID(4020))).price)).toBe(1234.5);
  });

  it("platform admin (member of no shop) creates a priced product in any shop", async () => {
    const r = await call(
      U_ADM,
      "INSERT",
      newProduct({ id: ID(4030), price: 555 }),
    );
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    expect(Number((await row(ID(4030))).price)).toBe(555);
  });

  it("existing guards are unchanged: other shop's room, other shop's id, non-member", async () => {
    expect(
      (
        await call(
          U_OWNER,
          "INSERT",
          newProduct({ id: ID(4040), price: 10, room_id: R_B }),
        )
      ).error,
    ).toBe("Location does not belong to this shop");
    const collide = await call(
      U_OWNER,
      "INSERT",
      newProduct({ id: P_B, price: 10 }),
    );
    expect(collide.error).toMatch(/already used by another shop/);
    expect(
      (await call(U_X, "INSERT", newProduct({ id: ID(4041), price: 10 })))
        .error,
    ).toBe(NOT_AUTH);
    expect(
      (await call(U_X, "INSERT", newProduct({ id: ID(4041) }))).error,
    ).toBe(NOT_AUTH);
  });
});

// ─── UPDATE ───────────────────────────────────────────────────────────────────

describe("UPDATE", () => {
  it("staff can still change name / sku / category / min_stock / size without a price", async () => {
    await seed(ID(4100));
    const r = await call(U_A_STAFF, "UPDATE", {
      id: ID(4100),
      shop_id: SHOP_A,
      name: "Renamed",
      sku: "NEW-SKU",
      category: "rims",
      min_stock: 9,
      size: "17in",
    });
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    const x = await db.one<{
      name: string;
      sku: string;
      category: string;
      min_stock: number;
      size: string;
      price: string;
    }>(
      `SELECT name, sku, category, min_stock, size, price::text FROM public.products WHERE id = '${ID(4100)}'`,
    );
    expect(x).toMatchObject({
      name: "Renamed",
      sku: "NEW-SKU",
      category: "rims",
      min_stock: 9,
      size: "17in",
    });
    expect(Number(x.price)).toBe(100);
  });

  it("staff re-sending the CURRENT price is accepted (whole-form edits), 100 vs 100.00 vs '100'", async () => {
    await seed(ID(4101));
    for (const price of [100, 100.0, "100", "100.00"]) {
      const r = await call(U_A_STAFF, "UPDATE", {
        id: ID(4101),
        shop_id: SHOP_A,
        name: `n-${price}`,
        price,
      });
      expect(r.error, JSON.stringify(r)).toBeUndefined();
    }
    expect(Number((await row(ID(4101))).price)).toBe(100);
    expect((await row(ID(4101))).name).toBe("n-100.00");
  });

  it("staff changing the price is refused and the WHOLE call is applied to nothing (name unchanged)", async () => {
    await seed(ID(4102), 100, "Original");
    const before = await row(ID(4102));
    const r = await call(U_A_STAFF, "UPDATE", {
      id: ID(4102),
      shop_id: SHOP_A,
      name: "Hacked",
      price: 1,
    });
    expect(r.error, JSON.stringify(r)).toBe(NO_REPRICE);
    expect(await row(ID(4102))).toEqual(before);
    // raising it is refused too
    expect(
      (
        await call(U_A_STAFF, "UPDATE", {
          id: ID(4102),
          shop_id: SHOP_A,
          price: 100.01,
        })
      ).error,
    ).toBe(NO_REPRICE);
    expect(await row(ID(4102))).toEqual(before);
  });

  it("a stale 'current' price from staff (owner re-priced meanwhile) is refused; the owner's price stands", async () => {
    await seed(ID(4103), 100);
    const owner = await call(U_OWNER, "UPDATE", {
      id: ID(4103),
      shop_id: SHOP_A,
      price: 150,
    });
    expect(owner.error, JSON.stringify(owner)).toBeUndefined();
    const stale = await call(U_A_STAFF, "UPDATE", {
      id: ID(4103),
      shop_id: SHOP_A,
      name: "queued edit",
      price: 100,
    });
    expect(stale.error).toBe(NO_REPRICE);
    expect(Number((await row(ID(4103))).price)).toBe(150);
    // and without a price in the payload staff edits never touch the owner's price
    const ok = await call(U_A_STAFF, "UPDATE", {
      id: ID(4103),
      shop_id: SHOP_A,
      name: "queued edit 2",
    });
    expect(ok.error, JSON.stringify(ok)).toBeUndefined();
    expect(Number((await row(ID(4103))).price)).toBe(150);
  });

  it("owner may change the price; a null price leaves it alone; an owner's replay is idempotent", async () => {
    await seed(ID(4104), 100);
    expect(
      (
        await call(U_OWNER, "UPDATE", {
          id: ID(4104),
          shop_id: SHOP_A,
          price: 250,
        })
      ).error,
    ).toBeUndefined();
    expect(
      (
        await call(U_OWNER, "UPDATE", {
          id: ID(4104),
          shop_id: SHOP_A,
          price: 250,
        })
      ).error,
    ).toBeUndefined();
    expect(Number((await row(ID(4104))).price)).toBe(250);
    expect(
      (
        await call(U_OWNER, "UPDATE", {
          id: ID(4104),
          shop_id: SHOP_A,
          price: null,
          name: "x",
        })
      ).error,
    ).toBeUndefined();
    expect(Number((await row(ID(4104))).price)).toBe(250);
  });

  it("platform admin (member of no shop) may change a price in any shop", async () => {
    await seed(ID(4105), 100);
    const r = await call(U_ADM, "UPDATE", {
      id: ID(4105),
      shop_id: SHOP_A,
      price: 321,
    });
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    expect(Number((await row(ID(4105))).price)).toBe(321);
  });

  it("staff UPDATE of a product that does not exist is a no-op, not an error and not a creation", async () => {
    const before = await productCount();
    const r = await call(U_A_STAFF, "UPDATE", {
      id: ID(4199),
      shop_id: SHOP_A,
      name: "ghost",
      price: 5,
    });
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    expect(await productCount()).toBe(before);
  });

  it("the room check still applies to UPDATE", async () => {
    await seed(ID(4106));
    expect(
      (
        await call(U_A_STAFF, "UPDATE", {
          id: ID(4106),
          shop_id: SHOP_A,
          room_id: R_B,
        })
      ).error,
    ).toBe("Location does not belong to this shop");
  });
});

// ─── Cross shop ───────────────────────────────────────────────────────────────

describe("cross-shop access", () => {
  it("owner of shop B cannot create, re-price or update shop A's products with shop_id = A", async () => {
    await seed(ID(4200));
    const before = await row(ID(4200));
    for (const [op, body] of [
      ["INSERT", newProduct({ id: ID(4201), price: 10 })],
      ["UPDATE", { id: ID(4200), shop_id: SHOP_A, price: 1, name: "x" }],
      ["ARCHIVE", { id: ID(4200), shop_id: SHOP_A }],
      ["DELETE", { id: ID(4200), shop_id: SHOP_A }],
    ] as const) {
      expect((await call(U_B_OWNER, op, body)).error, op).toBe(NOT_AUTH);
    }
    expect(await row(ID(4200))).toEqual(before);
    expect(await row(ID(4201))).toBeUndefined();
  });

  it("owner of shop B naming shop B for shop A's product id touches nothing of shop A", async () => {
    const before = await row(P);
    const r = await call(U_B_OWNER, "UPDATE", {
      id: P,
      shop_id: SHOP_B,
      name: "stolen",
      price: 1,
    });
    expect(r.error, JSON.stringify(r)).toBeUndefined(); // WHERE shop_id = B matches nothing
    expect(await row(P)).toEqual(before);
  });

  it("staff of shop A cannot re-price (or probe) shop B's product", async () => {
    const before = await row(P_B);
    expect(
      (await call(U_A_STAFF, "UPDATE", { id: P_B, shop_id: SHOP_B, price: 1 }))
        .error,
    ).toBe(NOT_AUTH);
    expect(await row(P_B)).toEqual(before);
  });

  it("a non-member, non-admin cannot create or re-price anywhere", async () => {
    await seed(ID(4210));
    expect(
      (await call(U_X, "UPDATE", { id: ID(4210), shop_id: SHOP_A, price: 1 }))
        .error,
    ).toBe(NOT_AUTH);
    expect(Number((await row(ID(4210))).price)).toBe(100);
  });
});

// ─── Operations staff may not do (unchanged) and unauthenticated ──────────────

describe("unchanged behaviour", () => {
  it("staff still cannot archive, restore or delete; owner and admin can", async () => {
    await seed(ID(4300));
    expect(
      (await call(U_A_STAFF, "ARCHIVE", { id: ID(4300), shop_id: SHOP_A }))
        .error,
    ).toBe("Only owners can archive products");
    expect(
      (await call(U_A_STAFF, "RESTORE", { id: ID(4300), shop_id: SHOP_A }))
        .error,
    ).toBe("Only owners can restore products");
    expect(
      (await call(U_A_STAFF, "DELETE", { id: ID(4300), shop_id: SHOP_A }))
        .error,
    ).toBe("Only owners can delete products");
    expect(
      (await call(U_OWNER, "ARCHIVE", { id: ID(4300), shop_id: SHOP_A })).error,
    ).toBeUndefined();
    expect(
      (await call(U_ADM, "RESTORE", { id: ID(4300), shop_id: SHOP_A })).error,
    ).toBeUndefined();
    expect(
      (await call(U_OWNER, "DELETE", { id: ID(4300), shop_id: SHOP_A })).error,
    ).toBeUndefined();
    expect(await row(ID(4300))).toBeUndefined();
  });

  it("an unauthenticated caller is refused", async () => {
    await db.asUser(null);
    let msg = "";
    try {
      await db.query(CALL, [
        "INSERT",
        JSON.stringify(newProduct({ id: ID(4400) })),
      ]);
    } catch (e) {
      msg = (e as Error).message;
      await db.exec("ROLLBACK").catch(() => undefined);
    } finally {
      await db.asAdmin();
    }
    expect(msg).toMatch(/Unauthenticated|permission denied/);
  });
});

// ─── Migration preconditions ──────────────────────────────────────────────────

describe("migration preconditions", () => {
  it("refuses (changing nothing) while authenticated can UPDATE profiles.is_admin", async () => {
    const fresh = await TestDb.create(featureMigrations());
    try {
      await fresh.asAdmin();
      await fresh.exec(
        `CREATE TABLE public.profiles (id uuid PRIMARY KEY, is_admin boolean DEFAULT false)`,
      );
      // baseline default privileges leave authenticated with UPDATE: do NOT revoke
      expect(await fresh.tryExec(readMigration(MIGRATION).sql)).toMatch(
        /can still UPDATE profiles\.is_admin/,
      );
      const rows = await fresh.query<{ ok: boolean }>(
        `SELECT position('Only owners can set prices' in prosrc) > 0 AS ok FROM pg_proc WHERE proname = 'manage_product'`,
      );
      expect(rows[0].ok).toBe(false);
    } finally {
      await fresh.close();
    }
  });

  describe("direct product writes (the REST bypass the gate depends on being closed)", () => {
    async function freshWith(extraSql: string) {
      const fresh = await TestDb.create(featureMigrations());
      await fresh.asAdmin();
      await fresh.exec(
        `CREATE TABLE public.profiles (id uuid PRIMARY KEY, is_admin boolean DEFAULT false);
         REVOKE UPDATE ON public.profiles FROM PUBLIC, anon, authenticated;
         ${extraSql}`,
      );
      return fresh;
    }
    const gateInstalled = async (f: TestDb) =>
      (
        await f.query<{ ok: boolean }>(
          `SELECT position('Only owners can set prices' in prosrc) > 0 AS ok FROM pg_proc WHERE proname = 'manage_product'`,
        )
      )[0].ok;

    for (const [label, grant] of [
      [
        "table-level UPDATE",
        "GRANT UPDATE ON public.products TO authenticated",
      ],
      [
        "table-level INSERT",
        "GRANT INSERT ON public.products TO authenticated",
      ],
      [
        "column-level UPDATE(price)",
        "GRANT UPDATE (price) ON public.products TO authenticated",
      ],
      [
        "UPDATE inherited through PUBLIC",
        "GRANT UPDATE ON public.products TO PUBLIC",
      ],
    ] as const) {
      it(`refuses (changing nothing) while authenticated holds ${label}`, async () => {
        const fresh = await freshWith(grant);
        try {
          const err = await fresh.tryExec(readMigration(MIGRATION).sql);
          expect(err).toMatch(
            /authenticated can still INSERT or UPDATE public\.products directly/,
          );
          expect(err).toMatch(/019_revoke_direct_writes/);
          expect(await gateInstalled(fresh)).toBe(false);
        } finally {
          await fresh.close();
        }
      });
    }

    it("applies when authenticated has no INSERT/UPDATE on products (the 019 state), SELECT untouched", async () => {
      const fresh = await freshWith("");
      try {
        expect(await fresh.tryExec(readMigration(MIGRATION).sql)).toBeNull();
        expect(await gateInstalled(fresh)).toBe(true);
        const p = (
          await fresh.query<{ s: boolean; i: boolean; u: boolean }>(
            `SELECT has_table_privilege('authenticated','public.products','SELECT') AS s,
                  has_any_column_privilege('authenticated','public.products','INSERT') AS i,
                  has_any_column_privilege('authenticated','public.products','UPDATE') AS u`,
          )
        )[0];
        expect(p).toEqual({ s: true, i: false, u: false });
      } finally {
        await fresh.close();
      }
    });
  });
});
