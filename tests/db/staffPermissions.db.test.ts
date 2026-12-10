/**
 * 20261210100000_staff_permissions.sql
 *
 * The owner decides, per staff member, which actions beyond the everyday ones
 * they may do. Enforced in the database, so every test calls the RPC / reads the
 * table as the real user (no UI) on the full migration chain.
 *
 * Proves:
 *   - the rule (member_can / has_shop_permission / get_my_permissions) and its
 *     defaults, which keep today's behaviour for existing members;
 *   - only an owner can change permissions, only for staff of that shop, with
 *     validated input, and it is audited;
 *   - each gate: void sales, delete products, prices, purchasing + its RLS,
 *     stock adjustments, returns, customer deletion, reports analytics;
 *   - granting and revoking take effect at once, in both directions;
 *   - the migration patched the live definitions (re-runnable) and never opened
 *     a path for staff to edit permissions directly.
 *
 * Run with: npm run test:db
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ID, readMigration, TestDb } from "./harness";
import { fullChainDb } from "./fullChain";
import { runAs, seedUsers } from "./roleHelpers";

const MIG = "20261210100000_staff_permissions.sql";

const OWNER = ID(8001);
const STAFF = ID(8002); // staff of SHOP
const STAFF2 = ID(8003); // staff of SHOP, never changed
const OUTSIDER = ID(8004); // owner of OTHER_SHOP only
const NOBODY = ID(8005); // member of nothing
const SHOP = ID(8100);
const OTHER_SHOP = ID(8101);
const ROOM = ID(8200);
const PROD = ID(8300);
const CUST = ID(8400);

let db: TestDb;
let n = 1;
const nid = () => ID(8_900_000 + n++);

const admin = async <T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = [],
): Promise<T[]> => {
  await db.asAdmin();
  return db.query<T>(sql, params);
};
const as = <T = Record<string, unknown>>(
  uid: string | null,
  sql: string,
  params: unknown[] = [],
) => runAs<T>(db, uid ? "authenticated" : "anon", uid, sql, params);

/** Set one or more permissions for STAFF through the real RPC, as the owner. */
const setPerms = (perms: Record<string, boolean>, who = STAFF) =>
  as(OWNER, "SELECT public.set_member_permissions($1, $2, $3::jsonb) AS p", [
    SHOP,
    who,
    JSON.stringify(perms),
  ]);
const reset = async () => {
  await admin(
    "UPDATE public.shop_members SET permissions = '{}'::jsonb WHERE shop_id = $1",
    [SHOP],
  );
};
const can = async (uid: string, perm: string, shop = SHOP) =>
  (
    await as<{ c: boolean }>(
      uid,
      "SELECT public.has_shop_permission($1, $2) AS c",
      [shop, perm],
    )
  ).rows?.[0]?.c;

const NO_PERM = /permission|Only (shop )?owners/i;

async function newSale(): Promise<string> {
  const id = nid();
  await admin(
    `INSERT INTO public.sales (id, shop_id, user_id, total_amount, amount_paid, payment_method, status)
     VALUES ($1, $2, $3, 100, 100, 'cash', 'completed')`,
    [id, SHOP, OWNER],
  );
  return id;
}

beforeAll(async () => {
  db = await fullChainDb();
  await seedUsers(db, [
    [OWNER, "owner@t.test"],
    [STAFF, "staff@t.test"],
    [STAFF2, "staff2@t.test"],
    [OUTSIDER, "outsider@t.test"],
    [NOBODY, "nobody@t.test"],
  ]);
  await admin(
    `INSERT INTO public.shops (id, name) VALUES ($1, 'Main'), ($2, 'Other')`,
    [SHOP, OTHER_SHOP],
  );
  await admin(
    `INSERT INTO public.shop_members (shop_id, user_id, role) VALUES
       ($1, $2, 'owner'), ($1, $3, 'staff'), ($1, $4, 'staff'), ($5, $6, 'owner')`,
    [SHOP, OWNER, STAFF, STAFF2, OTHER_SHOP, OUTSIDER],
  );
  await admin(
    `INSERT INTO public.rooms (id, shop_id, name) VALUES ($1, $2, 'Front')`,
    [ROOM, SHOP],
  );
  await admin(
    `INSERT INTO public.products (id, shop_id, room_id, name, sku, price, quantity, category) VALUES ($1, $2, $3, 'Tyre', 'T1', 100, 10, 'tires')`,
    [PROD, SHOP, ROOM],
  );
  await admin(
    `INSERT INTO public.customers (id, shop_id, name) VALUES ($1, $2, 'Walk-in')`,
    [CUST, SHOP],
  );
});

afterAll(async () => {
  await db?.close();
});

describe("the rule", () => {
  const rule = async (role: string, perms: unknown, key: string) =>
    (
      await admin<{ c: boolean | null }>(
        `SELECT public.member_can($1::text, $2::jsonb, $3) AS c`,
        [role, JSON.stringify(perms), key],
      )
    )[0].c;

  it("an owner has every permission and cannot be limited", async () => {
    for (const k of [
      "void_sales",
      "manage_products",
      "manage_prices",
      "manage_purchases",
      "adjust_stock",
      "process_returns",
      "delete_customers",
      "view_reports",
    ]) {
      expect(await rule("owner", {}, k)).toBe(true);
      expect(await rule("owner", { [k]: false }, k)).toBe(true);
    }
  });

  it("defaults keep today's behaviour: owner-only things are OFF, everyday things are ON", async () => {
    const off = [
      "void_sales",
      "manage_products",
      "manage_prices",
      "manage_purchases",
      "view_reports",
    ];
    const on = ["adjust_stock", "process_returns", "delete_customers"];
    for (const k of off) expect(await rule("staff", {}, k)).toBe(false);
    for (const k of on) expect(await rule("staff", {}, k)).toBe(true);
  });

  it("an explicit value beats the default, in both directions", async () => {
    expect(await rule("staff", { void_sales: true }, "void_sales")).toBe(true);
    expect(await rule("staff", { adjust_stock: false }, "adjust_stock")).toBe(
      false,
    );
  });

  it("an unknown key is never granted; a non-boolean value falls back to the default", async () => {
    expect(await rule("staff", { make_coffee: true }, "make_coffee")).toBe(
      false,
    );
    expect(await rule("staff", { void_sales: "yes" }, "void_sales")).toBe(
      false,
    );
    expect(await rule("staff", { adjust_stock: "no" }, "adjust_stock")).toBe(
      true,
    );
    expect(await rule("staff", {}, "")).toBe(false);
  });

  it("has_shop_permission follows membership: a non-member and anon have nothing", async () => {
    expect(await can(OWNER, "void_sales")).toBe(true);
    expect(await can(STAFF, "void_sales")).toBe(false);
    expect(await can(NOBODY, "adjust_stock")).toBe(false);
    expect(await can(OUTSIDER, "void_sales")).toBe(false); // owner of ANOTHER shop
    expect(
      (
        await as(null, "SELECT public.has_shop_permission($1, 'void_sales')", [
          SHOP,
        ])
      ).error,
    ).toBeTruthy(); // anon has no EXECUTE
  });

  it("get_my_permissions returns every key for the caller", async () => {
    const mine = async (uid: string) =>
      (
        await as<{ p: Record<string, boolean> }>(
          uid,
          "SELECT public.get_my_permissions($1) AS p",
          [SHOP],
        )
      ).rows![0].p;
    expect(Object.values(await mine(OWNER)).every(Boolean)).toBe(true);
    expect(await mine(STAFF)).toEqual({
      void_sales: false,
      manage_products: false,
      manage_prices: false,
      manage_purchases: false,
      adjust_stock: true,
      process_returns: true,
      delete_customers: true,
      view_reports: false,
    });
    expect(Object.values(await mine(NOBODY)).some(Boolean)).toBe(false);
  });
});

describe("who may change permissions, and how", () => {
  it("the owner sets them; the result is stored in full and audited", async () => {
    await reset();
    const r = await setPerms({ void_sales: true, adjust_stock: false });
    expect(r.error).toBeUndefined();
    const stored = (
      await admin<{ permissions: Record<string, boolean> }>(
        "SELECT permissions FROM public.shop_members WHERE shop_id=$1 AND user_id=$2",
        [SHOP, STAFF],
      )
    )[0].permissions;
    expect(Object.keys(stored).sort()).toEqual([
      "adjust_stock",
      "delete_customers",
      "manage_prices",
      "manage_products",
      "manage_purchases",
      "process_returns",
      "view_reports",
      "void_sales",
    ]);
    expect(stored.void_sales).toBe(true);
    expect(stored.adjust_stock).toBe(false);
    expect(stored.process_returns).toBe(true); // untouched key keeps its effective value
    const log = await admin<{ n: string }>(
      "SELECT count(*)::text n FROM public.audit_logs WHERE shop_id=$1 AND event_type='MEMBER_PERMISSIONS_CHANGE' AND entity_id=$2",
      [SHOP, STAFF],
    );
    expect(Number(log[0].n)).toBe(1);
  });

  it("another staff member is not affected", async () => {
    expect(await can(STAFF2, "void_sales")).toBe(false);
    expect(await can(STAFF2, "adjust_stock")).toBe(true);
  });

  it("a staff member cannot change anyone's permissions, including their own", async () => {
    await reset();
    for (const target of [STAFF, STAFF2]) {
      const r = await as(
        STAFF,
        "SELECT public.set_member_permissions($1, $2, '{\"void_sales\": true}'::jsonb)",
        [SHOP, target],
      );
      expect(r.error).toMatch(/Only shop owners/);
    }
    expect(await can(STAFF, "void_sales")).toBe(false);
  });

  it("an owner of a different shop, a stranger and anon cannot", async () => {
    for (const uid of [OUTSIDER, NOBODY]) {
      const r = await as(
        uid,
        "SELECT public.set_member_permissions($1, $2, '{\"void_sales\": true}'::jsonb)",
        [SHOP, STAFF],
      );
      expect(r.error).toMatch(/Only shop owners/);
    }
    expect(
      (
        await as(
          null,
          "SELECT public.set_member_permissions($1, $2, '{}'::jsonb)",
          [SHOP, STAFF],
        )
      ).error,
    ).toBeTruthy();
    expect(await can(STAFF, "void_sales")).toBe(false);
  });

  it("owners cannot be limited, and the target must belong to the shop", async () => {
    expect((await setPerms({ void_sales: false }, OWNER)).error).toMatch(
      /always have every permission/,
    );
    expect((await setPerms({ void_sales: true }, OUTSIDER)).error).toMatch(
      /not a member/,
    );
  });

  it("refuses unknown keys, non-boolean values and non-objects, changing nothing", async () => {
    await reset();
    expect((await setPerms({ make_coffee: true } as never)).error).toMatch(
      /Unknown permission/,
    );
    expect((await setPerms({ void_sales: "yes" } as never)).error).toMatch(
      /must be true or false/,
    );
    expect(
      (
        await as(
          OWNER,
          "SELECT public.set_member_permissions($1, $2, '[1]'::jsonb)",
          [SHOP, STAFF],
        )
      ).error,
    ).toMatch(/required/);
    expect(
      (
        await admin<{ permissions: unknown }>(
          "SELECT permissions FROM public.shop_members WHERE user_id=$1 AND shop_id=$2",
          [STAFF, SHOP],
        )
      )[0].permissions,
    ).toEqual({});
  });

  it("staff cannot write shop_members directly or read other members' permissions", async () => {
    const w = await as(
      STAFF,
      "UPDATE public.shop_members SET permissions = '{\"void_sales\": true}'::jsonb WHERE user_id = $1",
      [STAFF],
    );
    expect(w.error).toBeTruthy();
    expect(await can(STAFF, "void_sales")).toBe(false);
    expect(
      (
        await as(STAFF, "SELECT * FROM public.get_member_permissions($1)", [
          SHOP,
        ])
      ).error,
    ).toMatch(/Only shop owners/);
    const seen = await as<{ user_id: string }>(
      OWNER,
      "SELECT * FROM public.get_member_permissions($1)",
      [SHOP],
    );
    expect(seen.rows!.map((r) => r.user_id).sort()).toEqual(
      [STAFF, STAFF2].sort(),
    );
  });

  it("the CHECK refuses a non-object value even for the database owner", async () => {
    await db.asAdmin();
    expect(
      await db.tryExec(
        `UPDATE public.shop_members SET permissions = '[]'::jsonb WHERE user_id = '${STAFF}'`,
      ),
    ).toMatch(/shop_members_permissions_is_object/);
  });
});

describe("void sales", () => {
  it("is refused by default, allowed once granted, refused again once revoked", async () => {
    await reset();
    const s1 = await newSale();
    expect(
      (await as(STAFF, "SELECT public.void_sale($1, $2)", [s1, SHOP])).error,
    ).toMatch(NO_PERM);
    await setPerms({ void_sales: true });
    expect(
      (await as(STAFF, "SELECT public.void_sale($1, $2)", [s1, SHOP])).error,
    ).toBeUndefined();
    expect(
      (
        await admin<{ status: string }>(
          "SELECT status FROM public.sales WHERE id=$1",
          [s1],
        )
      )[0].status,
    ).toBe("voided");
    await setPerms({ void_sales: false });
    const s2 = await newSale();
    expect(
      (await as(STAFF, "SELECT public.void_sale($1, $2)", [s2, SHOP])).error,
    ).toMatch(NO_PERM);
    expect(
      (
        await admin<{ status: string }>(
          "SELECT status FROM public.sales WHERE id=$1",
          [s2],
        )
      )[0].status,
    ).toBe("completed");
  });

  it("the grant is per shop and per person: STAFF2 and another shop stay refused", async () => {
    await setPerms({ void_sales: true });
    const s = await newSale();
    expect(
      (await as(STAFF2, "SELECT public.void_sale($1, $2)", [s, SHOP])).error,
    ).toMatch(NO_PERM);
    expect(
      (await as(OUTSIDER, "SELECT public.void_sale($1, $2)", [s, SHOP])).error,
    ).toMatch(NO_PERM);
    expect(
      (await as(OWNER, "SELECT public.void_sale($1, $2)", [s, SHOP])).error,
    ).toBeUndefined();
  });
});

describe("delete / archive products and prices", () => {
  const mp = (uid: string, op: string, payload: Record<string, unknown>) =>
    as<{ id: string }>(
      uid,
      "SELECT public.manage_product($1, $2::jsonb) AS id",
      [op, JSON.stringify(payload)],
    );
  const newProduct = (o: Record<string, unknown> = {}) => ({
    id: nid(),
    shop_id: SHOP,
    name: "New",
    sku: `S${n++}-${Date.now() % 100000}`,
    category: "tires",
    quantity: 0,
    min_stock: 1,
    room_id: ROOM,
    ...o,
  });
  const mkProduct = async () => {
    const id = nid();
    await admin(
      `INSERT INTO public.products (id, shop_id, room_id, name, sku, price, quantity, category) VALUES ($1,$2,$3,'Disposable',$4,100,0,'tires')`,
      [id, SHOP, ROOM, `D${n++}`],
    );
    return id;
  };

  it("staff can archive/delete nothing by default", async () => {
    await reset();
    const p = await mkProduct();
    for (const op of ["ARCHIVE", "RESTORE", "DELETE"]) {
      expect((await mp(STAFF, op, { id: p, shop_id: SHOP })).error).toMatch(
        /Only owners/,
      );
    }
    expect(
      Number(
        (
          await admin<{ n: string }>(
            "SELECT count(*)::text n FROM public.products WHERE id=$1",
            [p],
          )
        )[0].n,
      ),
    ).toBe(1);
  });

  it("manage_products lets staff archive, restore and delete, but not set prices", async () => {
    await setPerms({ manage_products: true });
    const p = await mkProduct();
    expect(
      (await mp(STAFF, "ARCHIVE", { id: p, shop_id: SHOP })).error,
    ).toBeUndefined();
    expect(
      (await mp(STAFF, "RESTORE", { id: p, shop_id: SHOP })).error,
    ).toBeUndefined();
    expect(
      (await mp(STAFF, "DELETE", { id: p, shop_id: SHOP })).error,
    ).toBeUndefined();
    expect(
      Number(
        (
          await admin<{ n: string }>(
            "SELECT count(*)::text n FROM public.products WHERE id=$1",
            [p],
          )
        )[0].n,
      ),
    ).toBe(0);
    expect(
      (await mp(STAFF, "INSERT", newProduct({ price: 50 }))).error,
    ).toMatch(/Only owners can set prices/);
  });

  it("manage_prices lets staff set and change prices, but not delete", async () => {
    await reset();
    await setPerms({ manage_prices: true });
    const created = await mp(STAFF, "INSERT", newProduct({ price: 75 }));
    expect(created.error).toBeUndefined();
    const p = await mkProduct();
    expect(
      (
        await mp(STAFF, "UPDATE", {
          id: p,
          shop_id: SHOP,
          name: "Disposable",
          price: 120,
        })
      ).error,
    ).toBeUndefined();
    expect(
      Number(
        (
          await admin<{ price: string }>(
            "SELECT price::text FROM public.products WHERE id=$1",
            [p],
          )
        )[0].price,
      ),
    ).toBe(120);
    expect((await mp(STAFF, "DELETE", { id: p, shop_id: SHOP })).error).toMatch(
      /Only owners can delete/,
    );
  });

  it("with neither, a staff member still creates an unpriced product, as before", async () => {
    await reset();
    expect((await mp(STAFF, "INSERT", newProduct())).error).toBeUndefined();
  });

  it("variant prices follow manage_prices; deleting a size follows manage_products", async () => {
    await reset();
    const v = nid();
    await admin(
      `INSERT INTO public.product_variants (id, product_id, size, price, quantity) VALUES ($1,$2,'205/55',100,0)`,
      [v, PROD],
    );
    const reprice = (uid: string) =>
      as(
        uid,
        "SELECT public.update_product_variant($1, '{\"price\": 140}'::jsonb)",
        [v],
      );
    expect((await reprice(STAFF)).error).toMatch(
      /Only owners can change prices/,
    );
    await setPerms({ manage_prices: true });
    expect((await reprice(STAFF)).error).toBeUndefined();
    expect(
      (await as(STAFF, "SELECT public.delete_product_variant($1)", [v])).error,
    ).toMatch(/Only owners can delete sizes/);
    await setPerms({ manage_products: true });
    expect(
      (await as(STAFF, "SELECT public.delete_product_variant($1)", [v])).error,
    ).toBeUndefined();
  });

  it("direct DELETE on products stays closed to everyone but the RPC, whatever the permission", async () => {
    await reset();
    const p = await mkProduct();
    await setPerms({ manage_products: true });
    expect(
      (await as(STAFF, "DELETE FROM public.products WHERE id = $1", [p])).error,
    ).toMatch(/permission denied/);
    expect(
      (await as(OWNER, "DELETE FROM public.products WHERE id = $1", [p])).error,
    ).toMatch(/permission denied/);
  });
});

describe("purchases and suppliers", () => {
  const supplier = (uid: string) =>
    as<{ id: string }>(uid, "SELECT public.save_supplier($1::jsonb) AS id", [
      JSON.stringify({ shop_id: SHOP, name: `Acme ${nid()}` }),
    ]);

  it("is owner-only by default, for the RPCs and for reading the tables", async () => {
    await reset();
    expect((await supplier(STAFF)).error).toMatch(
      /Only owners can manage suppliers/,
    );
    const made = await supplier(OWNER);
    expect(made.error).toBeUndefined();
    expect(
      (
        await as(STAFF, "SELECT id FROM public.suppliers WHERE shop_id = $1", [
          SHOP,
        ])
      ).rows,
    ).toEqual([]);
    expect(
      (await as(STAFF, "SELECT public.get_supplier_summaries($1)", [SHOP]))
        .error,
    ).toMatch(/Only owners can view suppliers/);
    expect(
      (
        await as(OWNER, "SELECT id FROM public.suppliers WHERE shop_id = $1", [
          SHOP,
        ])
      ).rows!.length,
    ).toBeGreaterThan(0);
  });

  it("manage_purchases opens them and nothing else", async () => {
    await setPerms({ manage_purchases: true });
    expect((await supplier(STAFF)).error).toBeUndefined();
    expect(
      (
        await as(STAFF, "SELECT id FROM public.suppliers WHERE shop_id = $1", [
          SHOP,
        ])
      ).rows!.length,
    ).toBeGreaterThan(0);
    expect(
      (await as(STAFF, "SELECT public.get_supplier_summaries($1)", [SHOP]))
        .error,
    ).toBeUndefined();
    // still not allowed to void a sale or delete a product
    expect(
      (
        await as(STAFF, "SELECT public.void_sale($1, $2)", [
          await newSale(),
          SHOP,
        ])
      ).error,
    ).toMatch(NO_PERM);
    // the shop-level purchasing switch stays with the owner
    expect(
      (
        await as(STAFF, "SELECT public.set_shop_purchasing_enabled($1, true)", [
          SHOP,
        ])
      ).error,
    ).toMatch(/Only owners/);
  });

  it("another shop's owner never reads this shop's suppliers", async () => {
    expect(
      (
        await as(
          OUTSIDER,
          "SELECT id FROM public.suppliers WHERE shop_id = $1",
          [SHOP],
        )
      ).rows,
    ).toEqual([]);
  });

  it("revoking closes it again", async () => {
    await setPerms({ manage_purchases: false });
    expect((await supplier(STAFF)).error).toMatch(
      /Only owners can manage suppliers/,
    );
    expect(
      (
        await as(STAFF, "SELECT id FROM public.suppliers WHERE shop_id = $1", [
          SHOP,
        ])
      ).rows,
    ).toEqual([]);
  });

  it("cost prices: set_inventory_cost needs manage_prices", async () => {
    await reset();
    const call = (uid: string) =>
      as(uid, "SELECT public.set_inventory_cost($1, $2, $3, NULL, 40)", [
        SHOP,
        ROOM,
        PROD,
      ]);
    expect((await call(STAFF)).error).toMatch(
      /Only owners can set cost prices/,
    );
    await setPerms({ manage_prices: true });
    expect((await call(STAFF)).error).toBeUndefined();
  });
});

describe("stock adjustments and transfers (a new gate, ON by default)", () => {
  const move = (
    uid: string,
    type: string,
    extra: Record<string, unknown> = {},
  ) =>
    as(uid, "SELECT public.record_inventory_movement($1::jsonb) AS id", [
      JSON.stringify({
        shop_id: SHOP,
        product_id: PROD,
        room_id: ROOM,
        movement_type: type,
        quantity: 1,
        ...extra,
      }),
    ]);

  it("staff can adjust stock by default, exactly as before", async () => {
    await reset();
    expect((await move(STAFF, "ADJUSTMENT_IN")).error).toBeUndefined();
    expect((await move(STAFF, "LOSS")).error).toBeUndefined();
  });

  it("revoking adjust_stock blocks adjustments, damage, loss and found; receiving stock is untouched", async () => {
    await setPerms({ adjust_stock: false });
    for (const t of [
      "ADJUSTMENT_IN",
      "ADJUSTMENT_OUT",
      "DAMAGE",
      "LOSS",
      "FOUND",
    ]) {
      expect((await move(STAFF, t)).error).toMatch(
        /permission to adjust stock/,
      );
    }
    expect((await move(STAFF, "RECEIVE")).error).toBeUndefined();
    expect((await move(OWNER, "ADJUSTMENT_IN")).error).toBeUndefined();
  });

  describe("transfers (same shop, room to room)", () => {
    const ROOM2 = ID(8201);
    const TP = ID(8301);
    const level = async (room: string) =>
      Number(
        (
          await admin<{ q: string }>(
            "SELECT COALESCE(sum(quantity),0)::text q FROM public.inventory_levels WHERE product_id=$1 AND room_id=$2",
            [TP, room],
          )
        )[0].q,
      );
    const transfer = (uid: string) =>
      as(
        uid,
        "SELECT public.transfer_stock($1, $2, NULL, $3, $4, $5, 1, 'test', now())",
        [nid(), TP, ROOM, SHOP, ROOM2],
      );

    beforeAll(async () => {
      await admin(
        `INSERT INTO public.rooms (id, shop_id, name) VALUES ($1, $2, 'Back')`,
        [ROOM2, SHOP],
      );
      await admin(
        `INSERT INTO public.products (id, shop_id, room_id, name, sku, price, quantity, category) VALUES ($1,$2,$3,'Rim','RIM-T',100,10,'rims')`,
        [TP, SHOP, ROOM],
      );
    });

    it("is refused with the permission message when adjust_stock is off, and no stock moves", async () => {
      await setPerms({ adjust_stock: false });
      const before = [await level(ROOM), await level(ROOM2)];
      expect(before).toEqual([10, 0]);
      const r = await transfer(STAFF);
      expect(r.error).toBe("You do not have permission to transfer stock");
      expect([await level(ROOM), await level(ROOM2)]).toEqual(before);
    });

    it("works for the owner whatever the staff setting, and for staff once it is on", async () => {
      expect((await transfer(OWNER)).error).toBeUndefined();
      expect([await level(ROOM), await level(ROOM2)]).toEqual([9, 1]);
      await setPerms({ adjust_stock: true });
      expect((await transfer(STAFF)).error).toBeUndefined();
      expect([await level(ROOM), await level(ROOM2)]).toEqual([8, 2]);
    });
  });
});

describe("returns and customer deletion (new gates, ON by default)", () => {
  it("process_customer_return: permission refusal appears only after adjust: revoked", async () => {
    await reset();
    const call = (uid: string) =>
      as(uid, "SELECT public.process_customer_return($1::jsonb)", [
        JSON.stringify({ shop_id: SHOP, sale_id: nid(), items: [] }),
      ]);
    expect((await call(STAFF)).error ?? "").not.toMatch(
      /permission to process returns/,
    );
    await setPerms({ process_returns: false });
    expect((await call(STAFF)).error).toMatch(/permission to process returns/);
    expect((await call(OWNER)).error ?? "").not.toMatch(
      /permission to process returns/,
    );
  });

  it("manage_customer DELETE needs delete_customers; insert and update do not", async () => {
    await reset();
    const mc = (uid: string, op: string, c: Record<string, unknown>) =>
      as(uid, "SELECT public.manage_customer($1, $2::jsonb)", [
        op,
        JSON.stringify({ shop_id: SHOP, ...c }),
      ]);
    await setPerms({ delete_customers: false });
    expect((await mc(STAFF, "DELETE", { id: CUST })).error).toMatch(
      /permission to delete customers/,
    );
    expect(
      (await mc(STAFF, "INSERT", { id: nid(), name: "Still allowed" })).error,
    ).toBeUndefined();
    expect(
      Number(
        (
          await admin<{ n: string }>(
            "SELECT count(*)::text n FROM public.customers WHERE id=$1",
            [CUST],
          )
        )[0].n,
      ),
    ).toBe(1);
    await setPerms({ delete_customers: true });
    expect((await mc(STAFF, "DELETE", { id: CUST })).error).toBeUndefined();
    expect(
      Number(
        (
          await admin<{ n: string }>(
            "SELECT count(*)::text n FROM public.customers WHERE id=$1",
            [CUST],
          )
        )[0].n,
      ),
    ).toBe(0);
  });
});

describe("reports (view_reports)", () => {
  it("product analytics are empty for staff by default and visible once granted", async () => {
    await reset();
    const sale = await newSale();
    await admin(
      `INSERT INTO public.sale_items (id, sale_id, product_id, quantity, unit_price) VALUES ($1,$2,$3,2,50)`,
      [nid(), sale, PROD],
    );
    const rows = (uid: string) =>
      as<{ units_sold: string }>(
        uid,
        "SELECT * FROM public.get_product_analytics($1, now() - interval '1 day', now() + interval '1 day', 10)",
        [SHOP],
      );
    expect((await rows(STAFF)).rows).toEqual([]);
    expect((await rows(OWNER)).rows!.length).toBe(1);
    await setPerms({ view_reports: true });
    expect((await rows(STAFF)).rows!.length).toBe(1);
    await setPerms({ view_reports: false });
    expect((await rows(STAFF)).rows).toEqual([]);
  });
});

describe("the migration itself", () => {
  const defs = async () =>
    await admin<{ n: string; h: string }>(
      `SELECT p.oid::regprocedure::text n, md5(pg_get_functiondef(p.oid)) h FROM pg_proc p WHERE pronamespace='public'::regnamespace ORDER BY 1`,
    );

  it("every patched function now asks for a permission instead of 'owner'", async () => {
    const left = await admin<{ n: string }>(
      `SELECT p.proname n FROM pg_proc p
        WHERE pronamespace='public'::regnamespace
          AND p.proname = ANY (ARRAY['void_sale','bulk_delete_products','delete_product_variant','manage_product','update_product_variant','create_product_variants',
              'set_inventory_cost','set_inventory_cost_if_unknown','save_supplier','save_purchase','receive_purchase','record_supplier_payment','get_supplier_summaries'])
          AND (p.prosrc ~ 'is_shop_owner' OR p.prosrc ~ 'role = ''owner''' )
          AND p.prosrc !~ 'member_can|has_shop_permission'`,
    );
    expect(left).toEqual([]);
  });

  it("re-applying it changes nothing", async () => {
    const before = await defs();
    await db.exec(readMigration(MIG).sql.replace(/\r\n/g, "\n"));
    expect(await defs()).toEqual(before);
  });

  it("refuses to run against a function it does not recognise, changing nothing", async () => {
    // Put the function back to a hand-edited form: neither the original text nor the patched text is present.
    const def = (
      await admin<{ d: string }>(
        "SELECT pg_get_functiondef('public.get_supplier_summaries(uuid)'::regprocedure) d",
      )
    )[0].d;
    await admin(
      def.replace(
        "public.has_shop_permission(p_shop_id, 'manage_purchases')",
        "(auth.uid() IS NOT NULL)",
      ),
    );
    const sql = readMigration(MIG).sql.replace(/\r\n/g, "\n");
    // the unrecognised body no longer contains the text to replace: expect the guard to fire
    const err = await db.tryExec(sql);
    expect(err).toMatch(/Precondition failed: public\.get_supplier_summaries/);
  });

  it("grants: anon cannot call any of the new functions", async () => {
    const r = await admin<{ n: string }>(
      `SELECT p.proname n FROM pg_proc p
        WHERE pronamespace='public'::regnamespace
          AND p.proname = ANY (ARRAY['has_shop_permission','member_can','get_my_permissions','get_member_permissions','set_member_permissions','staff_permission_keys','staff_permission_default'])
          AND has_function_privilege('anon', p.oid, 'EXECUTE')`,
    );
    expect(r).toEqual([]);
  });
});

describe("no way around the gates", () => {
  it("authenticated users cannot write the tables behind the gated actions directly", async () => {
    const tables = [
      "customers",
      "sales",
      "sale_items",
      "stock_movements",
      "inventory_levels",
      "product_variants",
      "products",
      "customer_returns",
      "transfers",
      "transfer_items",
      "shop_members",
    ];
    const open: string[] = [];
    for (const t of tables) {
      for (const priv of ["INSERT", "UPDATE", "DELETE"]) {
        const r = await admin<{ ok: boolean }>(
          `SELECT has_table_privilege('authenticated', 'public.${t}', '${priv}') ok`,
        );
        if (r[0].ok) open.push(`${t}:${priv}`);
      }
    }
    expect(open).toEqual([]);
  });

  it("adjust_inventory_level is internal; the legacy transfer wrapper only delegates to the gated transfer_stock", async () => {
    const adj = await admin<{ ok: boolean }>(
      `SELECT has_function_privilege('authenticated', p.oid, 'EXECUTE') ok FROM pg_proc p WHERE proname = 'adjust_inventory_level' AND pronamespace = 'public'::regnamespace`,
    );
    expect(adj.length).toBeGreaterThan(0);
    expect(adj.filter((x) => x.ok)).toEqual([]);

    const w = (
      await admin<{ secdef: boolean; src: string }>(
        `SELECT prosecdef AS secdef, prosrc AS src FROM pg_proc WHERE proname = 'execute_inventory_transfer' AND pronamespace = 'public'::regnamespace`,
      )
    )[0];
    expect(w.secdef).toBe(false); // runs as the caller, so transfer_stock's own checks apply
    expect(w.src).toContain("public.transfer_stock(");
    expect(w.src.toLowerCase()).not.toMatch(/insert into|update |delete from/);
  });

  it("the legacy wrapper cannot be used to transfer without the permission", async () => {
    await setPerms({ adjust_stock: false });
    const r = await as(
      STAFF,
      "SELECT public.execute_inventory_transfer($1, NULL, $2, $3, 1, now())",
      [ID(8301), SHOP, ID(8201)],
    );
    expect(r.error).toBe("You do not have permission to transfer stock");
    await setPerms({ adjust_stock: true });
  });

  it("a direct write by a limited staff member is refused outright, not silently ignored", async () => {
    await setPerms({ void_sales: false, delete_customers: false });
    expect(
      (
        await as(
          STAFF,
          "UPDATE public.sales SET status = 'voided' WHERE shop_id = $1",
          [SHOP],
        )
      ).error,
    ).toMatch(/permission denied/);
    expect(
      (
        await as(STAFF, "DELETE FROM public.customers WHERE shop_id = $1", [
          SHOP,
        ])
      ).error,
    ).toMatch(/permission denied/);
    expect(
      (
        await as(
          STAFF,
          "UPDATE public.inventory_levels SET quantity = 999 WHERE shop_id = $1",
          [SHOP],
        )
      ).error,
    ).toMatch(/permission denied/);
  });
});
