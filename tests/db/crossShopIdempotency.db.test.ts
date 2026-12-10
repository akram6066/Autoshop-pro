/**
 * Phase 1 + 1b: cross-shop and same-creator idempotency in the sync RPCs.
 *
 * Before 20261113160000, record_sale / record_customer_payment looked up an
 * existing id / idempotency key BEFORE checking shop membership, and four RPCs
 * matched ids across shops. A non-member could confirm another shop's ids
 * (R1, R4), learn another shop's sale id from its key (R2), and anyone who
 * learned a pending id could use it first in their own shop so the real
 * operation later reported SUCCESS without being applied (R3, R5, R6, R7).
 *
 * Required now:
 *   * membership is checked before any idempotency lookup;
 *   * id / key matches count only within the caller's shop;
 *   * an id / key that belongs to another shop raises a "Sync conflict"
 *     error — never success for an operation that was not applied;
 *   * Phase 1b: within the shop, an existing id / key is an idempotent replay
 *     only for its recorded CREATOR; another member using it first is a
 *     conflict too ("same-shop squatting" cases below);
 *   * legitimate same-user retries of an applied operation still return the
 *     original id and change nothing.
 *
 * Definitions under test: the current production bodies (featureMigrations()
 * plus 018 / 20261027161500, as in syncReplayIdempotency.db.test.ts), then
 * the hardening migrations (20261113160000 + 20261113170000) on top.
 * assertSyncHardeningLoaded() proves the final bodies are the ones tested.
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
  ret,
  snapshot,
  ID,
  U_A,
  U_B,
  SHOP_A,
  SHOP_B,
  R_FRONT,
  R_B,
  P,
  P_B,
  C_A,
  C_B,
  S_A,
} from "./harness";

/** A second member of shop A (owner), for same-shop collisions. */
const U_C = ID(3);

/**
 * Columns / tables the sync RPCs write that the shared PGlite baseline lacks
 * (same keys as production; mirrors syncReplayIdempotency.db.test.ts).
 */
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

/** One function definition, verbatim, from a migration file. */
function extractFn(file: string, header: string, endMarker: string): string {
  const src = readMigration(file).sql.replace(/\r\n/g, "\n");
  const start = src.indexOf(header);
  const end = src.indexOf(endMarker, start);
  if (start < 0 || end < 0) throw new Error(`${header} not found in ${file}`);
  return src.slice(start, end + endMarker.length);
}

let db: TestDb;

/** Run `sql` as `user`; returns the id or the error message. */
async function as(
  user: string,
  sql: string,
  params: unknown[],
): Promise<{ id?: string; error?: string }> {
  await db.asUser(user);
  try {
    const rows = await db.query<{ id: string }>(sql, params);
    return { id: rows[0]?.id };
  } catch (e) {
    await db.exec("ROLLBACK").catch(() => undefined);
    return { error: (e as Error).message };
  } finally {
    await db.asAdmin();
  }
}

const SALE = "SELECT public.record_sale($1::jsonb, $2::jsonb) AS id";
const PAY = "SELECT public.record_customer_payment($1::jsonb) AS id";
const MOVE = "SELECT public.record_inventory_movement($1::jsonb) AS id";
const STOCK_MOVE = "SELECT public.record_stock_movement($1::jsonb) AS id";
const RETURN = "SELECT public.process_customer_return($1::jsonb) AS id";

const CONFLICT = /^Sync conflict: /;
const NOT_AUTHORIZED = /Not authorized/;

const sale = (o: Record<string, unknown>) =>
  JSON.stringify({
    total_amount: 100,
    amount_paid: 100,
    payment_method: "cash",
    ...o,
  });
const items = (
  saleId: string,
  product: string,
  room: string,
  itemId?: string,
  unitPrice = 100,
) =>
  JSON.stringify([
    {
      id: itemId ?? crypto.randomUUID(),
      sale_id: saleId,
      product_id: product,
      room_id: room,
      quantity: 1,
      unit_price: unitPrice,
    },
  ]);
const payment = (id: string, shop: string, customer: string, amount: number) =>
  JSON.stringify({ id, shop_id: shop, customer_id: customer, amount });
const movement = (o: Record<string, unknown>) =>
  JSON.stringify({ movement_type: "ADJUSTMENT_IN", quantity: 1, ...o });

const num = async (sql: string) => Number((await db.one<{ n: number }>(sql)).n);
const productQty = (p: string) =>
  num(`SELECT quantity AS n FROM public.products WHERE id = '${p}'`);
const balance = (c: string) =>
  num(`SELECT balance AS n FROM public.customers WHERE id = '${c}'`);
const salesWithId = (id: string) =>
  num(`SELECT count(*) AS n FROM public.sales WHERE id = '${id}'`);

beforeAll(async () => {
  db = await TestDb.create(featureMigrations());
  await db.asAdmin();
  await db.exec(SCHEMA_FOR_SYNC_RPCS);
  // Current production definitions not in featureMigrations().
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
  await db.exec(
    extractFn(
      "20261008130000_inventory_movements_ledger.sql",
      "CREATE OR REPLACE FUNCTION public.record_stock_movement(",
      "$$ LANGUAGE plpgsql SECURITY DEFINER;",
    ),
  );
  // The fixes under test, in order; then prove they are what is loaded.
  for (const m of syncHardeningMigrations()) await db.exec(m.sql);
  await assertSyncHardeningLoaded(db);
  await db.exec(
    `INSERT INTO auth.users VALUES ('${U_C}');
     INSERT INTO public.shop_members VALUES ('${SHOP_A}', '${U_C}', 'owner');`,
  );
});
afterAll(async () => db?.close());

// ─── record_sale ──────────────────────────────────────────────────────────────

describe("record_sale", () => {
  it("R1: a non-member gets 'Not authorized' for another shop's KNOWN sale id, exactly as for an unknown one", async () => {
    const known = await as(U_B, SALE, [
      sale({ id: S_A, shop_id: SHOP_A }),
      "[]",
    ]);
    const unknown = await as(U_B, SALE, [
      sale({ id: ID(1800), shop_id: SHOP_A }),
      "[]",
    ]);
    expect(known.error, JSON.stringify(known)).toMatch(NOT_AUTHORIZED);
    expect(unknown.error, JSON.stringify(unknown)).toMatch(NOT_AUTHORIZED);
  });

  it("R2: another shop's idempotency key is a conflict and never reveals that shop's sale id", async () => {
    const aSale = ID(1810);
    const first = await as(U_A, SALE, [
      sale({ id: aSale, shop_id: SHOP_A, idempotency_key: "phase1-key-A" }),
      items(aSale, P, R_FRONT),
    ]);
    expect(first, JSON.stringify(first)).toEqual({ id: aSale });

    const qtyB = await productQty(P_B);
    const r = await as(U_B, SALE, [
      sale({ id: ID(1811), shop_id: SHOP_B, idempotency_key: "phase1-key-A" }),
      items(ID(1811), P_B, R_B),
    ]);
    expect(r.error, JSON.stringify(r)).toMatch(CONFLICT);
    expect(r.id).toBeUndefined();
    expect(await salesWithId(ID(1811))).toBe(0);
    expect(await productQty(P_B)).toBe(qtyB);
  });

  it("R3: a sale id already used by another shop is a conflict — never a success that recorded nothing", async () => {
    const id = ID(1820);
    expect(
      await as(U_B, SALE, [sale({ id, shop_id: SHOP_B }), items(id, P_B, R_B)]),
    ).toEqual({ id });

    const qtyA = await productQty(P);
    const r = await as(U_A, SALE, [
      sale({ id, shop_id: SHOP_A }),
      items(id, P, R_FRONT),
    ]);
    expect(r.error, JSON.stringify(r)).toMatch(CONFLICT);
    expect(
      await num(
        `SELECT count(*) AS n FROM public.sales WHERE id = '${id}' AND shop_id = '${SHOP_A}'`,
      ),
    ).toBe(0);
    expect(await productQty(P)).toBe(qtyA);
  });

  it("same-shop retry of an APPLIED sale (same id + key) returns the original id and changes nothing", async () => {
    const id = ID(1830);
    const s = sale({
      id,
      shop_id: SHOP_A,
      idempotency_key: "phase1-retry",
      total_amount: 150,
      amount_paid: 0,
      customer_id: C_A,
    });
    // total 150 = one line at 150 (the total must match the lines)
    const it_ = items(id, P, R_FRONT, ID(1831), 150);
    expect(await as(U_A, SALE, [s, it_])).toEqual({ id });
    const before = { qty: await productQty(P), bal: await balance(C_A) };

    expect(await as(U_A, SALE, [s, it_])).toEqual({ id });
    expect({ qty: await productQty(P), bal: await balance(C_A) }).toEqual(
      before,
    );
  });

  it("same-shop retry matching only on idempotency_key (new sale id, same content) returns the ORIGINAL sale", async () => {
    const before = await productQty(P);
    // the same sale as 1830 (total 150, nothing paid, customer C_A, one line at 150), resent under
    // a new sale id and new line ids: the same request, so the original comes back
    const r = await as(U_A, SALE, [
      sale({
        id: ID(1832),
        shop_id: SHOP_A,
        idempotency_key: "phase1-retry",
        total_amount: 150,
        amount_paid: 0,
        customer_id: C_A,
      }),
      items(ID(1832), P, R_FRONT, ID(1833), 150),
    ]);
    expect(r).toEqual({ id: ID(1830) });
    expect(await salesWithId(ID(1832))).toBe(0);
    expect(await productQty(P)).toBe(before);
  });

  it("same idempotency_key with DIFFERENT content is an explicit idempotency mismatch, not a silent success (20261205100000)", async () => {
    const before = await productQty(P);
    const r = await as(U_A, SALE, [
      sale({ id: ID(1834), shop_id: SHOP_A, idempotency_key: "phase1-retry" }),
      items(ID(1834), P, R_FRONT),
    ]);
    expect(r.id).toBeUndefined();
    expect(r.error).toMatch(
      /^Idempotency conflict: this sale was already recorded with different details/,
    );
    expect(await salesWithId(ID(1834))).toBe(0);
    expect(await productQty(P)).toBe(before);
  });
});

// ─── record_customer_payment ──────────────────────────────────────────────────

describe("record_customer_payment", () => {
  it("R4: a non-member gets 'Not authorized' for another shop's KNOWN payment id, exactly as for an unknown one", async () => {
    const pid = ID(1840);
    expect(await as(U_A, PAY, [payment(pid, SHOP_A, C_A, 10)])).toEqual({
      id: pid,
    });
    const known = await as(U_B, PAY, [payment(pid, SHOP_A, C_A, 10)]);
    const unknown = await as(U_B, PAY, [payment(ID(1841), SHOP_A, C_A, 10)]);
    expect(known.error, JSON.stringify(known)).toMatch(NOT_AUTHORIZED);
    expect(unknown.error, JSON.stringify(unknown)).toMatch(NOT_AUTHORIZED);
  });

  it("R5: a payment id already used by another shop is a conflict; the customer's balance never moves", async () => {
    const pid = ID(1850);
    expect(await as(U_B, PAY, [payment(pid, SHOP_B, C_B, 5)])).toEqual({
      id: pid,
    });
    const before = await balance(C_A);
    const r = await as(U_A, PAY, [payment(pid, SHOP_A, C_A, 200)]);
    expect(r.error, JSON.stringify(r)).toMatch(CONFLICT);
    expect(await balance(C_A)).toBe(before);
  });

  it("same-shop retry of an APPLIED payment returns the original id and moves the balance once", async () => {
    const pid = ID(1860);
    const before = await balance(C_A);
    expect(await as(U_A, PAY, [payment(pid, SHOP_A, C_A, 25)])).toEqual({
      id: pid,
    });
    expect(await balance(C_A)).toBe(before + 25);
    expect(await as(U_A, PAY, [payment(pid, SHOP_A, C_A, 25)])).toEqual({
      id: pid,
    });
    expect(await balance(C_A)).toBe(before + 25);
  });
});

// ─── record_inventory_movement / record_stock_movement ────────────────────────

describe("record_inventory_movement", () => {
  it("R6: a movement id already used by another shop is a conflict; stock never moves", async () => {
    const id = ID(1870);
    expect(
      await as(U_B, MOVE, [
        movement({
          id,
          shop_id: SHOP_B,
          product_id: P_B,
          location_id: R_B,
          idempotency_key: "p1-b",
        }),
      ]),
    ).toEqual({ id });
    const before = await productQty(P);
    const r = await as(U_A, MOVE, [
      movement({
        id,
        shop_id: SHOP_A,
        product_id: P,
        location_id: R_FRONT,
        idempotency_key: "p1-a",
      }),
    ]);
    expect(r.error, JSON.stringify(r)).toMatch(CONFLICT);
    expect(await productQty(P)).toBe(before);
  });

  it("R6 (wrapper): record_stock_movement inherits the conflict", async () => {
    const id = ID(1871);
    expect(
      await as(U_B, STOCK_MOVE, [
        JSON.stringify({
          id,
          shop_id: SHOP_B,
          product_id: P_B,
          location_id: R_B,
          type: "IN",
          delta: 1,
          reason: "restock",
        }),
      ]),
    ).toEqual({ id });
    const before = await productQty(P);
    const r = await as(U_A, STOCK_MOVE, [
      JSON.stringify({
        id,
        shop_id: SHOP_A,
        product_id: P,
        location_id: R_FRONT,
        type: "IN",
        delta: 1,
        reason: "restock",
      }),
    ]);
    expect(r.error, JSON.stringify(r)).toMatch(CONFLICT);
    expect(await productQty(P)).toBe(before);
  });

  it("a non-member is refused before any lookup", async () => {
    const r = await as(U_B, MOVE, [
      movement({
        id: ID(1870),
        shop_id: SHOP_A,
        product_id: P,
        location_id: R_FRONT,
      }),
    ]);
    expect(r.error, JSON.stringify(r)).toMatch(NOT_AUTHORIZED);
  });

  it("same-shop retry of an APPLIED movement (same id, or same key with a new id) returns the original and moves stock once", async () => {
    const id = ID(1880);
    const m = movement({
      id,
      shop_id: SHOP_A,
      product_id: P,
      location_id: R_FRONT,
      idempotency_key: "p1-retry",
    });
    const before = await productQty(P);
    expect(await as(U_A, MOVE, [m])).toEqual({ id });
    expect(await productQty(P)).toBe(before + 1);
    expect(await as(U_A, MOVE, [m])).toEqual({ id });
    expect(
      await as(U_A, MOVE, [
        movement({
          id: ID(1881),
          shop_id: SHOP_A,
          product_id: P,
          location_id: R_FRONT,
          idempotency_key: "p1-retry",
        }),
      ]),
    ).toEqual({ id });
    expect(await productQty(P)).toBe(before + 1);
  });
});

// ─── process_customer_return ──────────────────────────────────────────────────

describe("process_customer_return", () => {
  it("R7: a return id already used by another shop is a conflict — never a success with no effect", async () => {
    await db.exec(
      `INSERT INTO public.customer_returns (id, shop_id, product_id, quantity)
       VALUES ('${ID(1890)}', '${SHOP_B}', '${P_B}', 1)`,
    );
    const before = await snapshot(db);
    const r = await as(U_A, RETURN, [
      JSON.stringify(
        ret({
          id: ID(1890),
          room_id: R_FRONT,
          quantity: 1,
          customer_id: null,
          refund_method: "cash",
        }),
      ),
    ]);
    expect(r.error, JSON.stringify(r)).toMatch(CONFLICT);
    const { returns: _a, ...a } = before;
    const { returns: _b, ...b } = await snapshot(db);
    expect(b).toEqual(a);
  });

  it("same-shop retry of an APPLIED return (same id, or same key with a new id) returns the original and changes nothing", async () => {
    const payload = ret({
      id: ID(1891),
      room_id: R_FRONT,
      quantity: 1,
      idempotency_key: "p1-return",
    });
    const first = await as(U_A, RETURN, [JSON.stringify(payload)]);
    expect(first, JSON.stringify(first)).toEqual({ id: ID(1891) });
    const after = await snapshot(db);

    expect(await as(U_A, RETURN, [JSON.stringify(payload)])).toEqual({
      id: ID(1891),
    });
    expect(
      await as(U_A, RETURN, [JSON.stringify({ ...payload, id: ID(1892) })]),
    ).toEqual({ id: ID(1891) });
    expect(await snapshot(db)).toEqual(after);
  });
});

// ─── Function security settings ───────────────────────────────────────────────

describe("function security settings after the migration", () => {
  const settings = (sig: string) =>
    db.one<{
      definer: boolean;
      config: string[] | null;
      auth: boolean;
      anon: boolean;
    }>(
      `SELECT p.prosecdef AS definer, p.proconfig AS config,
              has_function_privilege('authenticated', '${sig}', 'EXECUTE') AS auth,
              has_function_privilege('anon', '${sig}', 'EXECUTE') AS anon
         FROM pg_proc p WHERE p.oid = '${sig}'::regprocedure`,
    );

  it("record_customer_payment now pins search_path = public, pg_temp", async () => {
    expect(
      await settings("public.record_customer_payment(jsonb)"),
    ).toMatchObject({
      definer: true,
      config: ["search_path=public, pg_temp"],
      auth: true,
    });
  });

  it("record_sale and process_customer_return keep their exact previous settings and grants; record_inventory_movement is pinned and revoked from anon", async () => {
    expect(await settings("public.record_sale(jsonb,jsonb)")).toMatchObject({
      definer: true,
      config: ["search_path=public"],
      auth: true,
    });
    // Pinned and revoked from PUBLIC / anon in 20261113170000; the full
    // privilege and shop-scope checks are in inventoryMovementShopScope.db.test.ts.
    expect(
      await settings("public.record_inventory_movement(jsonb)"),
    ).toMatchObject({
      definer: true,
      config: ["search_path=public, pg_temp"],
      auth: true,
      anon: false,
    });
    expect(
      await settings("public.process_customer_return(jsonb)"),
    ).toMatchObject({
      definer: true,
      config: ["search_path=public, pg_temp"],
      auth: true,
      anon: false,
    });
  });
});

// ─── Phase 1b: same-shop squatting ────────────────────────────────────────────
//
// U_C, another member (owner) of shop A, uses an id / key first. U_A's real
// operation with that id / key must fail visibly — never return success for
// something that was not applied — while U_C's own retry stays idempotent.

describe("Phase 1b: same-shop squatting (another member of the SAME shop used the id first)", () => {
  it("loads the 20261113170000 definitions", async () => {
    await assertSyncHardeningLoaded(db);
  });

  it("sale id: U_A's sale is a conflict, stock moves only for U_C's sale, U_C's retry is idempotent", async () => {
    const id = ID(2300);
    const q0 = await productQty(P);
    const cSale = [
      sale({ id, shop_id: SHOP_A }),
      items(id, P, R_FRONT, ID(2301)),
    ];
    expect(await as(U_C, SALE, cSale)).toEqual({ id });
    const r = await as(U_A, SALE, [
      sale({ id, shop_id: SHOP_A }),
      items(id, P, R_FRONT),
    ]);
    expect(r.error, JSON.stringify(r)).toMatch(CONFLICT);
    expect(await productQty(P)).toBe(q0 - 1);
    expect(
      await num(
        `SELECT count(*) AS n FROM public.sales WHERE id = '${id}' AND user_id = '${U_C}'`,
      ),
    ).toBe(1);
    expect(await as(U_C, SALE, cSale)).toEqual({ id }); // creator replay
    expect(await productQty(P)).toBe(q0 - 1);
  });

  it("sale idempotency key: another member's key is a conflict and reveals nothing", async () => {
    const q0 = await productQty(P);
    expect(
      await as(U_C, SALE, [
        sale({
          id: ID(2310),
          shop_id: SHOP_A,
          idempotency_key: "p1b-sale-key",
        }),
        items(ID(2310), P, R_FRONT),
      ]),
    ).toEqual({ id: ID(2310) });
    const r = await as(U_A, SALE, [
      sale({ id: ID(2311), shop_id: SHOP_A, idempotency_key: "p1b-sale-key" }),
      items(ID(2311), P, R_FRONT),
    ]);
    expect(r.error, JSON.stringify(r)).toMatch(CONFLICT);
    expect(r.id).toBeUndefined();
    expect(await salesWithId(ID(2311))).toBe(0);
    expect(await productQty(P)).toBe(q0 - 1);
  });

  it("an OWNER cannot replay a staff member's applied sale either (no workflow needs it)", async () => {
    const id = ID(2320);
    const s = [sale({ id, shop_id: SHOP_A }), items(id, P, R_FRONT, ID(2321))];
    expect(await as(U_A, SALE, s)).toEqual({ id });
    const q1 = await productQty(P);
    const r = await as(U_C, SALE, s);
    expect(r.error, JSON.stringify(r)).toMatch(CONFLICT);
    expect(await productQty(P)).toBe(q1);
  });

  it("payment id: U_A's payment is a conflict, the balance moves only by U_C's amount, U_C's retry is idempotent", async () => {
    const pid = ID(2330);
    const b0 = await balance(C_A);
    expect(await as(U_C, PAY, [payment(pid, SHOP_A, C_A, 5)])).toEqual({
      id: pid,
    });
    const r = await as(U_A, PAY, [payment(pid, SHOP_A, C_A, 200)]);
    expect(r.error, JSON.stringify(r)).toMatch(CONFLICT);
    expect(await balance(C_A)).toBe(b0 + 5);
    expect(await as(U_C, PAY, [payment(pid, SHOP_A, C_A, 5)])).toEqual({
      id: pid,
    });
    expect(await balance(C_A)).toBe(b0 + 5);
  });

  it("movement id: U_A's movement is a conflict, stock moves only for U_C, U_C's retry is idempotent", async () => {
    const id = ID(2340);
    const q0 = await productQty(P);
    const cMove = movement({
      id,
      shop_id: SHOP_A,
      product_id: P,
      location_id: R_FRONT,
      quantity: 1,
      idempotency_key: "p1b-c-1",
    });
    expect(await as(U_C, MOVE, [cMove])).toEqual({ id });
    const r = await as(U_A, MOVE, [
      movement({
        id,
        shop_id: SHOP_A,
        product_id: P,
        location_id: R_FRONT,
        quantity: 4,
        idempotency_key: "p1b-a-1",
      }),
    ]);
    expect(r.error, JSON.stringify(r)).toMatch(CONFLICT);
    expect(await productQty(P)).toBe(q0 + 1);
    expect(await as(U_C, MOVE, [cMove])).toEqual({ id });
    expect(await productQty(P)).toBe(q0 + 1);
  });

  it("movement idempotency key: another member's key (with a new id) is a conflict", async () => {
    const q0 = await productQty(P);
    expect(
      await as(U_C, MOVE, [
        movement({
          id: ID(2350),
          shop_id: SHOP_A,
          product_id: P,
          location_id: R_FRONT,
          idempotency_key: "p1b-mkey",
        }),
      ]),
    ).toEqual({ id: ID(2350) });
    const r = await as(U_A, MOVE, [
      movement({
        id: ID(2351),
        shop_id: SHOP_A,
        product_id: P,
        location_id: R_FRONT,
        idempotency_key: "p1b-mkey",
      }),
    ]);
    expect(r.error, JSON.stringify(r)).toMatch(CONFLICT);
    expect(await productQty(P)).toBe(q0 + 1);
  });

  it("wrapper record_stock_movement inherits the same-shop conflict", async () => {
    const id = ID(2355);
    const sm = (o: Record<string, unknown>) =>
      JSON.stringify({
        id,
        shop_id: SHOP_A,
        product_id: P,
        location_id: R_FRONT,
        type: "IN",
        reason: "restock",
        ...o,
      });
    expect(await as(U_C, STOCK_MOVE, [sm({ delta: 1 })])).toEqual({ id });
    const q1 = await productQty(P);
    const r = await as(U_A, STOCK_MOVE, [sm({ delta: 3 })]);
    expect(r.error, JSON.stringify(r)).toMatch(CONFLICT);
    expect(await productQty(P)).toBe(q1);
  });

  it("return id: U_A's return is a conflict with no effect, U_C's retry is idempotent", async () => {
    const cRet = JSON.stringify(
      ret({ id: ID(2360), room_id: R_FRONT, quantity: 1 }),
    );
    expect(await as(U_C, RETURN, [cRet])).toEqual({ id: ID(2360) });
    const s1 = await snapshot(db);
    const r = await as(U_A, RETURN, [
      JSON.stringify(ret({ id: ID(2360), room_id: R_FRONT, quantity: 2 })),
    ]);
    expect(r.error, JSON.stringify(r)).toMatch(CONFLICT);
    expect(await snapshot(db)).toEqual(s1);
    expect(await as(U_C, RETURN, [cRet])).toEqual({ id: ID(2360) });
    expect(await snapshot(db)).toEqual(s1);
  });

  it("return idempotency key: another member's key (with a new id) is a conflict with no effect", async () => {
    expect(
      await as(U_C, RETURN, [
        JSON.stringify(
          ret({
            id: ID(2370),
            room_id: R_FRONT,
            quantity: 1,
            idempotency_key: "p1b-rkey",
          }),
        ),
      ]),
    ).toEqual({ id: ID(2370) });
    const s1 = await snapshot(db);
    const r = await as(U_A, RETURN, [
      JSON.stringify(
        ret({
          id: ID(2371),
          room_id: R_FRONT,
          quantity: 1,
          idempotency_key: "p1b-rkey",
        }),
      ),
    ]);
    expect(r.error, JSON.stringify(r)).toMatch(CONFLICT);
    expect(await snapshot(db)).toEqual(s1);
  });
});
