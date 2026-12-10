/**
 * record_inventory_movement: shop scope, privileges and idempotency.
 *
 * Found in the Phase 1b review (present since 20261027160000): the function
 * checked that the caller belongs to p_movement.shop_id, but then used
 * location_id and product_id without checking they belong to THAT shop, and
 * its location-stock lookup had no shop filter. A member of shop A who knew
 * shop B's room and product ids could read B's stock level from the
 * "Insufficient stock ... (available: N ...)" error, and an inbound movement
 * could write an inventory_levels row of shop A into B's room.
 *
 * Fixed in 20261113170000 (folded into the existing migration):
 *   * the product and an explicit location must belong to the caller's shop
 *     before any stock is read or written;
 *   * "does not exist" and "belongs to another shop" give the same error;
 *   * the location-stock lookup is scoped to shop_id;
 *   * search_path = public, pg_temp; EXECUTE revoked from PUBLIC and anon and
 *     granted to authenticated and service_role.
 *
 * The definitions under test are the deployed ones: the feature migrations
 * and the older function bodies, then 20261113160000 + 20261113170000
 * (assertSyncHardeningLoaded proves the final bodies are loaded).
 *
 * Run with: npm run test:db
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  TestDb,
  featureMigrations,
  readMigration,
  syncHardeningMigrations,
  assertSyncHardeningLoaded,
  ID,
  U_A,
  U_B,
  SHOP_A,
  SHOP_B,
  R_FRONT,
  R_BACK,
  R_B,
  P,
  P_B,
  P_VAR,
  V1,
} from "./harness";

/** A second member of shop A (owner), for same-shop id collisions. */
const U_C = ID(3);

/** Same extra columns the other sync-RPC suites add to the shared baseline. */
const SCHEMA_FOR_SYNC_RPCS = `
ALTER TABLE public.sales
  ADD COLUMN IF NOT EXISTS payment_method   text,
  ADD COLUMN IF NOT EXISTS delivery_address text,
  ADD COLUMN IF NOT EXISTS synced           boolean,
  ADD COLUMN IF NOT EXISTS created_at       timestamptz DEFAULT now(),
  ADD COLUMN IF NOT EXISTS idempotency_key  text UNIQUE,
  ADD COLUMN IF NOT EXISTS invoice_number   text;
ALTER TABLE public.sale_items
  ADD COLUMN IF NOT EXISTS original_price  numeric,
  ADD COLUMN IF NOT EXISTS override_reason text;
ALTER TABLE public.customer_payments
  ADD COLUMN IF NOT EXISTS note       text,
  ADD COLUMN IF NOT EXISTS user_id    uuid,
  ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT now();
`;

function extractFn(file: string, header: string, endMarker: string): string {
  const src = readMigration(file).sql.replace(/\r\n/g, "\n");
  const start = src.indexOf(header);
  const end = src.indexOf(endMarker, start);
  if (start < 0 || end < 0) throw new Error(`${header} not found in ${file}`);
  return src.slice(start, end + endMarker.length);
}

let db: TestDb;

const MOVE = "SELECT public.record_inventory_movement($1::jsonb) AS id";
const SIG = "public.record_inventory_movement(jsonb)";
const NOT_FOUND = "Product not found";
/** A variant of shop B's product P_B (shop A has none for it). */
const V_B = ID(2900);
/**
 * A shop B product WITHOUT sizes. P_B has a size (V_B, above), and since
 * 20261130180000 a product that has sizes refuses a movement that names none
 * ("Choose which size to adjust"), so the two tests below that move shop B's
 * stock at PRODUCT level use this one instead (their point is shop scoping and
 * id ownership, not sizes).
 */
const P_B_PLAIN = ID(2950);
const WRONG_LOCATION = "Location does not belong to this shop";

const movement = (o: Record<string, unknown>) =>
  JSON.stringify({
    shop_id: SHOP_A,
    movement_type: "ADJUSTMENT_IN",
    quantity: 1,
    ...o,
  });

/** Run the RPC as `user` (null = anon); returns the id or the error message. */
async function call(
  user: string | null,
  payload: string,
): Promise<{ id?: string; error?: string }> {
  await db.asUser(user);
  try {
    const rows = await db.query<{ id: string }>(MOVE, [payload]);
    return { id: rows[0]?.id };
  } catch (e) {
    await db.exec("ROLLBACK").catch(() => undefined);
    return { error: (e as Error).message };
  } finally {
    await db.asAdmin();
  }
}

const num = async (sql: string) => Number((await db.one<{ n: number }>(sql)).n);
const productQty = (p: string) =>
  num(`SELECT quantity AS n FROM public.products WHERE id = '${p}'`);
const levelQty = (p: string, room: string) =>
  num(
    `SELECT COALESCE(sum(quantity), 0) AS n FROM public.inventory_levels
      WHERE product_id = '${p}' AND room_id = '${room}'`,
  );
const variantQty = (v: string) =>
  num(`SELECT quantity AS n FROM public.product_variants WHERE id = '${v}'`);
const levelRows = () =>
  num("SELECT count(*) AS n FROM public.inventory_levels");
const ledgerRows = () =>
  num("SELECT count(*) AS n FROM public.inventory_movements");

/** Everything a cross-shop attempt must leave untouched. */
async function state() {
  return {
    pA: await productQty(P),
    pB: await productQty(P_B),
    bRoomOfB: await levelQty(P_B, R_B),
    pInB: await levelQty(P, R_B),
    v1: await variantQty(V1),
    vB: await variantQty(V_B),
    levels: await levelRows(),
    ledger: await ledgerRows(),
  };
}

beforeAll(async () => {
  db = await TestDb.create(featureMigrations());
  await db.asAdmin();
  await db.exec(SCHEMA_FOR_SYNC_RPCS);
  await db.exec(
    extractFn(
      "018_rpc_security_refactor.sql",
      "CREATE OR REPLACE FUNCTION public.record_customer_payment(",
      "$$ LANGUAGE plpgsql SECURITY DEFINER;",
    ),
  );
  await db.exec(
    readMigration("20261027161500_fix_record_inventory_movement_type_cast.sql")
      .sql,
  );
  for (const m of syncHardeningMigrations()) await db.exec(m.sql);
  await assertSyncHardeningLoaded(db);
  await db.exec(
    `INSERT INTO auth.users VALUES ('${U_C}');
     INSERT INTO public.shop_members VALUES ('${SHOP_A}', '${U_C}', 'owner');
     INSERT INTO public.product_variants (id, product_id, size, quantity)
       VALUES ('${V_B}', '${P_B}', '80Ah', 5);
     INSERT INTO public.products (id, shop_id, room_id, name, quantity)
       VALUES ('${P_B_PLAIN}', '${SHOP_B}', '${R_B}', 'Shop B tyre without sizes', 5);`,
  );
});
afterAll(async () => db?.close());

// ─── cross-shop references ────────────────────────────────────────────────────

describe("cross-shop location_id", () => {
  it("an inbound movement into another shop's room is refused and writes nothing", async () => {
    const before = await state();
    const r = await call(
      U_A,
      movement({ product_id: P, location_id: R_B, quantity: 3 }),
    );
    expect(r.error, JSON.stringify(r)).toBe(WRONG_LOCATION);
    expect(await state()).toEqual(before);
    expect(await levelQty(P, R_B)).toBe(0); // no shop-A row in shop B's room
  });

  it("an outbound movement from another shop's room is refused without disclosing any stock", async () => {
    const before = await state();
    const r = await call(
      U_A,
      movement({
        product_id: P,
        location_id: R_B,
        movement_type: "LOSS",
        quantity: 1,
      }),
    );
    expect(r.error, JSON.stringify(r)).toBe(WRONG_LOCATION);
    expect(r.error).not.toMatch(/available|Insufficient/i);
    expect(await state()).toEqual(before);
  });

  it("a non-existent room gives exactly the same error as another shop's room", async () => {
    const other = await call(
      U_A,
      movement({ product_id: P, location_id: R_B }),
    );
    const missing = await call(
      U_A,
      movement({ product_id: P, location_id: ID(2999) }),
    );
    expect(missing.error).toBe(other.error);
  });
});

describe("cross-shop product_id", () => {
  it("an inbound movement for another shop's product is refused and writes nothing", async () => {
    const before = await state();
    const r = await call(
      U_A,
      movement({ product_id: P_B, location_id: R_FRONT, quantity: 2 }),
    );
    expect(r.error, JSON.stringify(r)).toBe(NOT_FOUND);
    expect(await state()).toEqual(before);
  });

  it("an outbound movement for another shop's product reveals nothing about its stock", async () => {
    const before = await state();
    const r = await call(
      U_A,
      movement({
        product_id: P_B,
        location_id: R_FRONT,
        movement_type: "LOSS",
        quantity: 1,
      }),
    );
    expect(r.error, JSON.stringify(r)).toBe(NOT_FOUND);
    expect(r.error).not.toMatch(/available|Insufficient/i);
    expect(await state()).toEqual(before);
  });

  it("a non-existent product gives exactly the same error as another shop's product", async () => {
    const other = await call(U_A, movement({ product_id: P_B }));
    const missing = await call(U_A, movement({ product_id: ID(2998) }));
    expect(missing.error).toBe(other.error);
  });

  it("another shop's variant is refused too", async () => {
    // V1 belongs to P_VAR (shop A); pair it with shop B's product.
    const before = await state();
    const r = await call(
      U_A,
      movement({ product_id: P_B, variant_id: V1, location_id: R_FRONT }),
    );
    expect(r.error, JSON.stringify(r)).toBe(NOT_FOUND);
    expect(await state()).toEqual(before);
  });
});

describe("cross-shop room AND product together", () => {
  it("the original leak: B's room + B's product + an outbound type no longer returns B's stock level", async () => {
    // Before the fix this raised "Insufficient stock in chosen location
    // (available: 5, requested: 99)" for shop B's P_B in R_B.
    expect(await levelQty(P_B, R_B)).toBe(5);
    const before = await state();
    const r = await call(
      U_A,
      movement({
        product_id: P_B,
        location_id: R_B,
        movement_type: "LOSS",
        quantity: 99,
      }),
    );
    expect(r.error, JSON.stringify(r)).toBe(NOT_FOUND);
    expect(r.error).not.toMatch(/available|Insufficient|\b5\b/i);
    expect(await state()).toEqual(before);
  });

  it("an inbound movement for B's product into B's room changes nothing", async () => {
    const before = await state();
    const r = await call(
      U_A,
      movement({ product_id: P_B, location_id: R_B, quantity: 7 }),
    );
    expect(r.error, JSON.stringify(r)).toBe(NOT_FOUND);
    expect(await state()).toEqual(before);
  });

  it("claiming shop B as the shop is still 'Not authorized' for a non-member", async () => {
    const before = await state();
    const r = await call(
      U_A,
      movement({
        shop_id: SHOP_B,
        product_id: P_B,
        location_id: R_B,
        movement_type: "LOSS",
      }),
    );
    expect(r.error, JSON.stringify(r)).toMatch(/Not authorized/);
    expect(await state()).toEqual(before);
  });
});

// ─── legitimate same-shop movements ───────────────────────────────────────────

describe("valid same-shop movements", () => {
  it("inbound into a room of the shop: product total, room level and ledger all move", async () => {
    const id = ID(2100);
    const qty = await productQty(P);
    const back = await levelQty(P, R_BACK);
    const ledger = await ledgerRows();
    expect(
      await call(
        U_A,
        movement({ id, product_id: P, location_id: R_BACK, quantity: 3 }),
      ),
    ).toEqual({ id });
    expect(await productQty(P)).toBe(qty + 3);
    expect(await levelQty(P, R_BACK)).toBe(back + 3);
    expect(await ledgerRows()).toBe(ledger + 1);
    const row = await db.one<{ performed_by: string; quantity: number }>(
      `SELECT performed_by, quantity FROM public.inventory_movements WHERE id = '${id}'`,
    );
    expect(row).toEqual({ performed_by: U_A, quantity: 3 });
  });

  it("outbound from a room of the shop: product total and room level fall", async () => {
    const id = ID(2101);
    const qty = await productQty(P);
    const front = await levelQty(P, R_FRONT);
    expect(
      await call(
        U_A,
        movement({
          id,
          product_id: P,
          location_id: R_FRONT,
          movement_type: "LOSS",
          quantity: 2,
        }),
      ),
    ).toEqual({ id });
    expect(await productQty(P)).toBe(qty - 2);
    expect(await levelQty(P, R_FRONT)).toBe(front - 2);
  });

  it("without a location the product's own room is used", async () => {
    const id = ID(2102);
    const front = await levelQty(P, R_FRONT);
    expect(await call(U_A, movement({ id, product_id: P }))).toEqual({ id });
    expect(await levelQty(P, R_FRONT)).toBe(front + 1);
  });

  it("a variant of a product of the shop moves", async () => {
    const id = ID(2103);
    const before = await num(
      `SELECT quantity AS n FROM public.product_variants WHERE id = '${V1}'`,
    );
    expect(
      await call(
        U_A,
        movement({ id, product_id: P_VAR, variant_id: V1, quantity: 4 }),
      ),
    ).toEqual({ id });
    expect(
      await num(
        `SELECT quantity AS n FROM public.product_variants WHERE id = '${V1}'`,
      ),
    ).toBe(before + 4);
  });

  it("running out of stock in a room of the shop is still reported, with the shop's own level", async () => {
    const r = await call(
      U_A,
      movement({
        product_id: P,
        location_id: R_BACK,
        movement_type: "LOSS",
        quantity: 100000,
      }),
    );
    expect(r.error, JSON.stringify(r)).toMatch(
      /^Insufficient stock in chosen location \(available: \d+, requested: 100000\)$/,
    );
  });

  it("shop B's own member can still move shop B's stock", async () => {
    const id = ID(2104);
    const before = await productQty(P_B_PLAIN);
    expect(
      await call(
        U_B,
        movement({
          id,
          shop_id: SHOP_B,
          product_id: P_B_PLAIN,
          location_id: R_B,
          quantity: 2,
        }),
      ),
    ).toEqual({ id });
    expect(await productQty(P_B_PLAIN)).toBe(before + 2);
  });
});

// ─── variant ids ──────────────────────────────────────────────────────────────
//
// The product is validated against the shop up front; the variant is validated
// where it is locked (JOIN products ... AND v.product_id = v_product_id AND
// p.shop_id = v_shop_id). These pin that ordering: a variant that is not a
// variant of the named product, in the caller's shop, is refused, and the
// stock-lookup that runs before it is scoped to the caller's shop, so it can
// only ever report the caller's own levels. (These two cases behaved correctly
// before the shop-scope fix as well; they are regression tests, not
// reproductions.)

describe("variant ids", () => {
  const VARIANT_NOT_FOUND = "Variant not found";

  it("another shop's variant with the caller's OWN product is refused and nothing moves", async () => {
    const before = await state();
    const r = await call(
      U_A,
      movement({ product_id: P_VAR, variant_id: V_B, quantity: 3 }),
    );
    expect(r.error, JSON.stringify(r)).toBe(VARIANT_NOT_FOUND);
    expect(await state()).toEqual(before);
    expect(await variantQty(V_B)).toBe(5);
  });

  it("... also from a chosen room, where it never discloses the foreign variant's stock", async () => {
    const before = await state();
    const foreign = await call(
      U_A,
      movement({
        product_id: P_VAR,
        variant_id: V_B,
        location_id: R_FRONT,
        movement_type: "LOSS",
        quantity: 1,
      }),
    );
    const missing = await call(
      U_A,
      movement({
        product_id: P_VAR,
        variant_id: ID(2998),
        location_id: R_FRONT,
        movement_type: "LOSS",
        quantity: 1,
      }),
    );
    expect(foreign.error, JSON.stringify(foreign)).toBeDefined();
    expect(foreign.error).not.toMatch(/5/); // shop B's variant holds 5
    expect(foreign.error).toBe(missing.error); // no existence oracle
    expect(await state()).toEqual(before);
  });

  it("a foreign variant gives exactly the same error as one that does not exist", async () => {
    const foreign = await call(
      U_A,
      movement({ product_id: P_VAR, variant_id: V_B }),
    );
    const missing = await call(
      U_A,
      movement({ product_id: P_VAR, variant_id: ID(2997) }),
    );
    expect(missing.error).toBe(foreign.error);
  });

  it("a DIFFERENT product's variant inside the same shop is refused and nothing moves", async () => {
    // V1 is a variant of P_VAR; the caller names the shop's other product P.
    const before = await state();
    const r = await call(
      U_A,
      movement({ product_id: P, variant_id: V1, quantity: 3 }),
    );
    expect(r.error, JSON.stringify(r)).toBe(VARIANT_NOT_FOUND);
    expect(await state()).toEqual(before);
  });

  it("... also outbound from a chosen room: no stock moves on either product", async () => {
    const before = await state();
    const r = await call(
      U_A,
      movement({
        product_id: P,
        variant_id: V1,
        location_id: R_FRONT,
        movement_type: "LOSS",
        quantity: 1,
      }),
    );
    expect(r.error, JSON.stringify(r)).toBeDefined();
    expect(await state()).toEqual(before);
  });

  it("the correct pairing (own product + its own variant) still works", async () => {
    const id = ID(2950);
    const before = await variantQty(V1);
    expect(
      await call(
        U_A,
        movement({ id, product_id: P_VAR, variant_id: V1, quantity: 2 }),
      ),
    ).toEqual({ id });
    expect(await variantQty(V1)).toBe(before + 2);
  });
});

// ─── privileges ───────────────────────────────────────────────────────────────

describe("EXECUTE privileges and function settings", () => {
  it("anonymous execution is denied at the privilege check and moves nothing", async () => {
    const before = await state();
    const r = await call(null, movement({ product_id: P, quantity: 1 }));
    expect(r.error, JSON.stringify(r)).toMatch(
      /permission denied for function record_inventory_movement/i,
    );
    expect(await state()).toEqual(before);
  });

  it("EXECUTE: authenticated and service_role yes; anon and PUBLIC no", async () => {
    const r = await db.one<{
      auth: boolean;
      svc: boolean;
      anon: boolean;
      public_acl: boolean;
    }>(
      `SELECT has_function_privilege('authenticated', '${SIG}', 'EXECUTE') AS auth,
              has_function_privilege('service_role',  '${SIG}', 'EXECUTE') AS svc,
              has_function_privilege('anon',          '${SIG}', 'EXECUTE') AS anon,
              EXISTS (
                SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
                 WHERE p.oid = '${SIG}'::regprocedure AND a.grantee = 0
              ) AS public_acl`,
    );
    expect(r).toEqual({
      auth: true,
      svc: true,
      anon: false,
      public_acl: false,
    });
  });

  it("is SECURITY DEFINER with search_path = public, pg_temp; signature and return type unchanged", async () => {
    const r = await db.one<{
      definer: boolean;
      config: string[] | null;
      args: string;
      ret: string;
    }>(
      `SELECT p.prosecdef AS definer, p.proconfig AS config,
              pg_get_function_identity_arguments(p.oid) AS args,
              pg_get_function_result(p.oid) AS ret
         FROM pg_proc p WHERE p.oid = '${SIG}'::regprocedure`,
    );
    expect(r).toEqual({
      definer: true,
      config: ["search_path=public, pg_temp"],
      args: "p_movement jsonb",
      ret: "uuid",
    });
  });

  it("the service role can still execute it", async () => {
    await db.asAdmin();
    await db.exec("SET ROLE service_role");
    // auth.uid() is NULL for the service role: the function's own
    // authentication guard answers, not a privilege error.
    await db.pg.query("SELECT set_config('request.jwt.claim.sub', '', false)");
    let msg = "";
    try {
      await db.query(MOVE, [movement({ product_id: P })]);
    } catch (e) {
      msg = (e as Error).message;
    }
    await db.exec("ROLLBACK").catch(() => undefined);
    await db.asAdmin();
    expect(msg).toBe("Unauthenticated");
  });
});

// ─── idempotency (unchanged behaviour) ────────────────────────────────────────

describe("idempotent replay is unchanged", () => {
  it("the same creator replaying an applied movement (same id, or same key with a new id) gets the original and moves stock once", async () => {
    const id = ID(2200);
    const m = movement({
      id,
      product_id: P,
      location_id: R_FRONT,
      idempotency_key: "scope-retry",
    });
    const qty = await productQty(P);
    const ledger = await ledgerRows();
    expect(await call(U_A, m)).toEqual({ id });
    expect(await call(U_A, m)).toEqual({ id });
    expect(
      await call(
        U_A,
        movement({
          id: ID(2201),
          product_id: P,
          location_id: R_FRONT,
          idempotency_key: "scope-retry",
        }),
      ),
    ).toEqual({ id });
    expect(await productQty(P)).toBe(qty + 1);
    expect(await ledgerRows()).toBe(ledger + 1);
  });

  it("another member of the same shop using the id or key is still a conflict", async () => {
    const id = ID(2210);
    expect(
      await call(
        U_A,
        movement({
          id,
          product_id: P,
          location_id: R_FRONT,
          idempotency_key: "scope-squat",
        }),
      ),
    ).toEqual({ id });
    const qty = await productQty(P);
    const byId = await call(
      U_C,
      movement({ id, product_id: P, location_id: R_FRONT }),
    );
    const byKey = await call(
      U_C,
      movement({
        id: ID(2211),
        product_id: P,
        location_id: R_FRONT,
        idempotency_key: "scope-squat",
      }),
    );
    expect(byId.error, JSON.stringify(byId)).toMatch(/^Sync conflict: /);
    expect(byKey.error, JSON.stringify(byKey)).toMatch(/^Sync conflict: /);
    expect(await productQty(P)).toBe(qty);
  });

  it("an id already used by another shop is still a conflict", async () => {
    const id = ID(2220);
    expect(
      await call(
        U_B,
        movement({
          id,
          shop_id: SHOP_B,
          product_id: P_B_PLAIN,
          location_id: R_B,
        }),
      ),
    ).toEqual({ id });
    const qty = await productQty(P);
    const r = await call(
      U_A,
      movement({ id, product_id: P, location_id: R_FRONT }),
    );
    expect(r.error, JSON.stringify(r)).toMatch(/^Sync conflict: /);
    expect(await productQty(P)).toBe(qty);
  });
});
