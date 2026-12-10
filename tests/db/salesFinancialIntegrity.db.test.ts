/**
 * 20261125100000_sales_financial_integrity.sql
 *
 * record_sale validates the money it is given (items, total, payment, delivery),
 * ignores a client-supplied status, and never restricts the price of a line;
 * record_customer_payment rejects non-positive amounts and keeps the single
 * customers.balance ledger (debt cleared first, excess = credit, exactly once
 * per payment id); process_customer_return derives the refund from the
 * original sale line.
 *
 * The database is the deployed shape: featureMigrations(), the sync hardening
 * set, then the migration under test.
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
  SHOP_A,
  SHOP_B,
  R_FRONT,
  R_BACK,
  P,
  S_A,
  SI_A,
} from "./harness";

const U_OWNER = ID(3); // owner of SHOP A (U_A is staff)

const SCHEMA_FOR_SYNC_RPCS = `
ALTER TABLE public.sales
  ADD COLUMN IF NOT EXISTS payment_method   text,
  ADD COLUMN IF NOT EXISTS delivery_address text,
  ADD COLUMN IF NOT EXISTS synced           boolean,
  ADD COLUMN IF NOT EXISTS created_at       timestamptz DEFAULT now(),
  ADD COLUMN IF NOT EXISTS idempotency_key  text UNIQUE,
  ADD COLUMN IF NOT EXISTS invoice_number   text,
  ADD COLUMN IF NOT EXISTS status           text NOT NULL DEFAULT 'completed';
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

interface Failure {
  code?: string;
  message: string;
}
type Outcome = { id?: string; error?: Failure };

async function run(
  user: string,
  sql: string,
  params: unknown[],
): Promise<Outcome> {
  await db.asUser(user);
  try {
    const rows = await db.query<{ id: string }>(sql, params);
    return { id: rows[0]?.id };
  } catch (e) {
    await db.exec("ROLLBACK").catch(() => undefined);
    const err = e as { code?: string; message: string };
    return { error: { code: err.code, message: err.message } };
  } finally {
    await db.asAdmin();
  }
}

const sell = (user: string, sale: Record<string, unknown>, items: unknown) =>
  run(user, "SELECT public.record_sale($1::jsonb, $2::jsonb) AS id", [
    JSON.stringify(sale),
    JSON.stringify(items),
  ]);
const pay = (user: string, payment: Record<string, unknown>) =>
  run(user, "SELECT public.record_customer_payment($1::jsonb) AS id", [
    JSON.stringify(payment),
  ]);
const giveBack = (user: string, payload: Record<string, unknown>) =>
  run(user, "SELECT public.process_customer_return($1::jsonb) AS id", [
    JSON.stringify(payload),
  ]);

let seq = 9000;
const nid = () => ID(++seq);

const saleOf = (o: Record<string, unknown> = {}) => ({
  id: nid(),
  shop_id: SHOP_A,
  total_amount: 100,
  amount_paid: 100,
  payment_method: "cash",
  ...o,
});
const lineOf = (o: Record<string, unknown> = {}) => ({
  product_id: P,
  room_id: R_FRONT,
  quantity: 1,
  unit_price: 100,
  ...o,
});

async function newCustomer(balance: number): Promise<string> {
  const id = nid();
  await db.asAdmin();
  await db.exec(
    `INSERT INTO public.customers (id, shop_id, name, balance) VALUES ('${id}', '${SHOP_A}', 'C${id.slice(-4)}', ${balance})`,
  );
  return id;
}
const balanceOf = async (id: string) =>
  Number(
    (
      await db.one<{ b: string }>(
        `SELECT balance::text AS b FROM public.customers WHERE id = '${id}'`,
      )
    ).b,
  );
const count = async (sql: string) =>
  Number((await db.one<{ n: number }>(sql)).n);
const stockOf = async () =>
  Number(
    (
      await db.one<{ q: number }>(
        `SELECT quantity AS q FROM public.products WHERE id = '${P}'`,
      )
    ).q,
  );

function invalid(r: Outcome, text: RegExp) {
  expect(r.id, JSON.stringify(r)).toBeUndefined();
  expect(r.error, JSON.stringify(r)).toBeDefined();
  expect(r.error!.code).toBe("22023");
  expect(r.error!.message).toMatch(/^Invalid /);
  expect(r.error!.message).toMatch(text);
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
  // syncHardeningMigrations() ends with the migration under test.
  for (const m of syncHardeningMigrations()) await db.exec(m.sql);
  await assertSyncHardeningLoaded(db);
  await db.exec(
    `INSERT INTO auth.users VALUES ('${U_OWNER}');
     INSERT INTO public.shop_members VALUES ('${SHOP_A}', '${U_OWNER}', 'owner');
     UPDATE public.products SET price = 100 WHERE id = '${P}';
     SELECT set_config('app.skip_level_sync', 'on', false);
     UPDATE public.products SET quantity = 1000 WHERE id = '${P}';
     UPDATE public.inventory_levels SET quantity = 600 WHERE product_id = '${P}' AND room_id = '${R_FRONT}';
     UPDATE public.inventory_levels SET quantity = 400 WHERE product_id = '${P}' AND room_id = '${R_BACK}';
     SELECT set_config('app.skip_level_sync', 'off', false);`,
  );
}, 120_000);
afterAll(async () => db?.close());

describe("the migration is the one under test", () => {
  it("record_sale, record_customer_payment and process_customer_return carry the new rules", async () => {
    const rows = await db.query<{ fn: string; ok: boolean }>(
      `SELECT proname AS fn, position('sales-integrity:begin' in prosrc) > 0 AS ok
         FROM pg_proc WHERE pronamespace = 'public'::regnamespace
          AND proname IN ('record_sale','record_customer_payment','process_customer_return')`,
    );
    expect(rows).toHaveLength(3);
    for (const r of rows) expect(r.ok, r.fn).toBe(true);
  });
});

describe("sale validation", () => {
  it("rejects an empty sale (no items, or items that are not an array) and writes nothing", async () => {
    const before = await count("SELECT count(*) AS n FROM public.sales");
    invalid(
      await sell(U_A, saleOf({ total_amount: 0, amount_paid: 0 }), []),
      /no items/,
    );
    invalid(
      await sell(U_A, saleOf({ total_amount: 0, amount_paid: 0 }), {}),
      /no items/,
    );
    expect(await count("SELECT count(*) AS n FROM public.sales")).toBe(before);
  });

  it("rejects a negative amount paid, with or without a customer; nothing moves", async () => {
    const c = await newCustomer(0);
    const stock = await stockOf();
    invalid(
      await sell(U_A, saleOf({ customer_id: c, amount_paid: -50 }), [lineOf()]),
      /cannot be negative/,
    );
    invalid(
      await sell(U_A, saleOf({ amount_paid: -1 }), [lineOf()]),
      /cannot be negative/,
    );
    expect(await balanceOf(c)).toBe(0);
    expect(await stockOf()).toBe(stock);
  });

  it("rejects an amount paid above the total: extra money is a customer payment", async () => {
    const c = await newCustomer(0);
    invalid(
      await sell(U_A, saleOf({ customer_id: c, amount_paid: 150 }), [lineOf()]),
      /cannot exceed the sale total/,
    );
    expect(await balanceOf(c)).toBe(0);
  });

  it("a credit or partly paid sale needs a customer: debt cannot be lost silently", async () => {
    const stock = await stockOf();
    invalid(
      await sell(U_A, saleOf({ payment_method: "credit", amount_paid: 0 }), [
        lineOf(),
      ]),
      /needs a customer/,
    );
    invalid(
      await sell(U_A, saleOf({ payment_method: "partial", amount_paid: 40 }), [
        lineOf(),
      ]),
      /needs a customer/,
    );
    expect(await stockOf()).toBe(stock);
  });

  it("rejects a total that does not match the items", async () => {
    invalid(
      await sell(U_A, saleOf({ total_amount: 150, amount_paid: 150 }), [
        lineOf(),
      ]),
      /does not match the items/,
    );
    invalid(
      await sell(U_A, saleOf({ total_amount: 60, amount_paid: 60 }), [
        lineOf(),
      ]),
      /does not match the items/,
    );
    invalid(
      await sell(U_A, saleOf({ total_amount: -5, amount_paid: 0 }), [lineOf()]),
      /total must be 0 or more/,
    );
  });

  it("rejects an item without a price, with a negative price, or without a quantity", async () => {
    invalid(
      await sell(U_A, saleOf(), [lineOf({ unit_price: null })]),
      /needs a quantity and a price/,
    );
    invalid(
      await sell(U_A, saleOf(), [lineOf({ unit_price: -1 })]),
      /needs a quantity and a price/,
    );
    invalid(
      await sell(U_A, saleOf(), [lineOf({ quantity: null })]),
      /needs a quantity and a price/,
    );
  });

  it("delivery fee sent: the total must be items + fee exactly", async () => {
    const ok = saleOf({
      total_amount: 130,
      amount_paid: 130,
      delivery_fee: 30,
      delivery_address: "Nairobi",
    });
    expect((await sell(U_A, ok, [lineOf()])).id).toBe(ok.id);
    invalid(
      await sell(
        U_A,
        saleOf({ total_amount: 130, amount_paid: 130, delivery_fee: 20 }),
        [lineOf()],
      ),
      /items plus the delivery fee/,
    );
    invalid(
      await sell(
        U_A,
        saleOf({ total_amount: 100, amount_paid: 100, delivery_fee: 30 }),
        [lineOf()],
      ),
      /items plus the delivery fee/,
    );
    invalid(
      await sell(
        U_A,
        saleOf({ total_amount: 70, amount_paid: 70, delivery_fee: -30 }),
        [lineOf()],
      ),
      /fee cannot be negative/,
    );
    const zeroFee = saleOf({ delivery_fee: 0 });
    expect((await sell(U_A, zeroFee, [lineOf()])).id).toBe(zeroFee.id);
  });

  it("older payload without delivery_fee (fee only folded into the total): allowed only for a delivery", async () => {
    const legacy = saleOf({
      total_amount: 130,
      amount_paid: 130,
      delivery_address: "Westlands",
    });
    expect((await sell(U_A, legacy, [lineOf()])).id).toBe(legacy.id);
    invalid(
      await sell(U_A, saleOf({ total_amount: 130, amount_paid: 130 }), [
        lineOf(),
      ]),
      /does not match the items/,
    );
    invalid(
      await sell(
        U_A,
        saleOf({
          total_amount: 90,
          amount_paid: 90,
          delivery_address: "Westlands",
        }),
        [lineOf()],
      ),
      /less than the items/,
    );
  });

  const feeOf = async (id: string) =>
    (
      await db.one<{ f: string | null }>(
        `SELECT delivery_fee::text AS f FROM public.sales WHERE id = '${id}'`,
      )
    ).f;

  it("delivery_fee is stored: 0 without delivery, the entered fee (no cap) with it", async () => {
    const none = saleOf({ delivery_fee: 0 });
    expect((await sell(U_A, none, [lineOf()])).id).toBe(none.id);
    expect(Number(await feeOf(none.id as string))).toBe(0);
    const big = saleOf({
      total_amount: 50100,
      amount_paid: 50100,
      delivery_fee: 50000,
      delivery_address: "Mombasa",
    });
    expect((await sell(U_A, big, [lineOf()])).id).toBe(big.id);
    expect(Number(await feeOf(big.id as string))).toBe(50000);
  });

  it("legacy payload without the key is never refused for lacking it; the fee is derived and stored", async () => {
    const plain = saleOf();
    expect((await sell(U_A, plain, [lineOf()])).id).toBe(plain.id);
    expect(Number(await feeOf(plain.id as string))).toBe(0);
    const legacy = saleOf({
      total_amount: 175,
      amount_paid: 175,
      delivery_address: "Westlands",
    });
    expect((await sell(U_A, legacy, [lineOf()])).id).toBe(legacy.id);
    expect(Number(await feeOf(legacy.id as string))).toBe(75);
  });

  it("a present but malformed delivery_fee is refused and nothing is recorded", async () => {
    for (const bad of ["30", "abc", null, true, [30], { v: 30 }]) {
      const s = saleOf({
        total_amount: 130,
        amount_paid: 130,
        delivery_fee: bad,
        delivery_address: "X",
      });
      invalid(await sell(U_A, s, [lineOf()]), /delivery fee must be a number/);
      expect(
        await count(
          `SELECT count(*)::int AS n FROM public.sales WHERE id = '${s.id}'`,
        ),
      ).toBe(0);
    }
  });

  it("a LEGACY sale (no fingerprint) still replays with its id even if the fee in the retry is malformed", async () => {
    const s = saleOf({
      total_amount: 130,
      amount_paid: 130,
      delivery_fee: 30,
      delivery_address: "X",
    });
    expect((await sell(U_A, s, [lineOf()])).id).toBe(s.id);
    await db.asAdmin();
    await db.exec(
      `UPDATE public.sales SET payload_hash = NULL WHERE id = '${s.id}'`,
    );
    expect(
      (await sell(U_A, { ...s, delivery_fee: "oops" }, [lineOf()])).id,
    ).toBe(s.id);
    expect(Number(await feeOf(s.id as string))).toBe(30);
  });

  it("a replay with a malformed fee is an explicit idempotency mismatch for a fingerprinted sale (20261205100000)", async () => {
    const s = saleOf({
      total_amount: 130,
      amount_paid: 130,
      delivery_fee: 30,
      delivery_address: "X",
    });
    expect((await sell(U_A, s, [lineOf()])).id).toBe(s.id);
    const r = await sell(U_A, { ...s, delivery_fee: "oops" }, [lineOf()]);
    expect(r.id).toBeUndefined();
    expect(r.error!.code).toBe("23505");
    expect(r.error!.message).toMatch(/^Idempotency conflict: this sale/);
    expect(Number(await feeOf(s.id as string))).toBe(30);
  });

  it("the table refuses a negative fee even from a direct write", async () => {
    await db.asAdmin();
    await expect(
      db.exec(
        `UPDATE public.sales SET delivery_fee = -1 WHERE id = (SELECT id FROM public.sales LIMIT 1)`,
      ),
    ).rejects.toThrow(/sales_delivery_fee_nonnegative/);
  });

  it("several lines and fractional prices sum correctly", async () => {
    const s = saleOf({ total_amount: 30.1, amount_paid: 30.1 });
    expect(
      (
        await sell(U_A, s, [
          lineOf({ quantity: 2, unit_price: 10.05 }),
          lineOf({ unit_price: 10 }),
        ])
      ).id,
    ).toBe(s.id);
  });

  it("a sale at KES 0 (an unpriced product that is given away) is accepted without a customer", async () => {
    const s = saleOf({ total_amount: 0, amount_paid: 0 });
    expect((await sell(U_A, s, [lineOf({ unit_price: 0 })])).id).toBe(s.id);
  });
});

describe("staff pricing stays free", () => {
  it("staff sell above AND below the catalog price (100) in one sale; actual prices are stored", async () => {
    const s = saleOf({ total_amount: 40 + 2 * 250, amount_paid: 540 });
    const r = await sell(U_A, s, [
      lineOf({
        unit_price: 40,
        original_price: 100,
        override_reason: "discount",
      }),
      lineOf({
        quantity: 2,
        unit_price: 250,
        original_price: 100,
        override_reason: "markup",
      }),
    ]);
    expect(r.id).toBe(s.id);
    const rows = await db.query<{
      unit_price: string;
      original_price: string;
      override_reason: string;
    }>(
      `SELECT unit_price::text, original_price::text, override_reason FROM public.sale_items WHERE sale_id = '${s.id}' ORDER BY unit_price`,
    );
    expect(
      rows
        .map((x) => [
          Number(x.unit_price),
          Number(x.original_price),
          x.override_reason,
        ])
        .sort((a, b) => Number(a[0]) - Number(b[0])),
    ).toEqual([
      [40, 100, "discount"],
      [250, 100, "markup"],
    ]);
  });

  it("an unpriced (catalog 0) product sold at a staff-entered price", async () => {
    const s = saleOf({ total_amount: 700, amount_paid: 700 });
    expect(
      (
        await sell(U_A, s, [
          lineOf({
            unit_price: 700,
            original_price: 0,
            override_reason: "agreed",
          }),
        ])
      ).id,
    ).toBe(s.id);
  });
});

describe("sale status", () => {
  it("a client-supplied voided status is ignored: the sale is completed and can be voided properly", async () => {
    const s = saleOf({ status: "voided" });
    const stock = await stockOf();
    expect((await sell(U_A, s, [lineOf()])).id).toBe(s.id);
    expect(
      (
        await db.one<{ status: string }>(
          `SELECT status FROM public.sales WHERE id = '${s.id}'`,
        )
      ).status,
    ).toBe("completed");
    expect(await stockOf()).toBe(stock - 1);

    // the real void workflow still works (owner), and restores the stock
    await db.asUser(U_OWNER);
    expect(
      await db.tryExec(`SELECT public.void_sale('${s.id}', '${SHOP_A}')`),
    ).toBeNull();
    await db.asAdmin();
    expect(await stockOf()).toBe(stock);
  });

  it("void_sale as the owner voids a normal sale once and restores stock + debt", async () => {
    const c = await newCustomer(0);
    const s = saleOf({ customer_id: c, total_amount: 100, amount_paid: 40 });
    expect((await sell(U_A, s, [lineOf()])).id).toBe(s.id);
    expect(await balanceOf(c)).toBe(-60);
    const stock = await stockOf();

    await db.asUser(U_OWNER);
    expect(
      await db.tryExec(`SELECT public.void_sale('${s.id}', '${SHOP_A}')`),
    ).toBeNull();
    await db.asAdmin();
    expect(await balanceOf(c)).toBe(0);
    expect(await stockOf()).toBe(stock + 1);
    expect(
      (
        await db.one<{ status: string }>(
          `SELECT status FROM public.sales WHERE id = '${s.id}'`,
        )
      ).status,
    ).toBe("voided");
  });
});

describe("replays are still idempotent (validation runs after the replay check)", () => {
  it("a replay of an accepted sale returns its id, even if the SAME request would be refused now (the stock is gone)", async () => {
    // a dedicated product with exactly one unit, so nothing shared is drained
    const solo = nid();
    await db.asAdmin();
    await db.exec(
      `INSERT INTO public.products (id, shop_id, room_id, name, sku, category, quantity, price)
         VALUES ('${solo}', '${SHOP_A}', '${R_FRONT}', 'Solo', 'SOLO-${solo.slice(-4)}', 'T', 1, 100);
       INSERT INTO public.inventory_levels (shop_id, room_id, product_id, quantity) VALUES ('${SHOP_A}', '${R_FRONT}', '${solo}', 1)
         ON CONFLICT DO NOTHING;`,
    );
    const line = lineOf({ product_id: solo });
    const s = saleOf();
    expect((await sell(U_A, s, [line])).id).toBe(s.id);
    // the same request, as a NEW sale, would be refused now ...
    const refused = await sell(U_A, saleOf(), [line]);
    expect(refused.error?.message).toMatch(/Insufficient stock/);
    // ... but its replay is answered first, and moves nothing
    expect((await sell(U_A, s, [line])).id).toBe(s.id);
    const left = Number(
      (
        await db.one<{ q: number }>(
          `SELECT quantity AS q FROM public.products WHERE id = '${solo}'`,
        )
      ).q,
    );
    expect(left).toBe(0);
  });

  it("a replay with a payload that would be refused now: a LEGACY sale keeps replaying, a fingerprinted one is the mismatch", async () => {
    const s = saleOf();
    const stock = await stockOf();
    expect((await sell(U_A, s, [lineOf()])).id).toBe(s.id);
    const bad = await sell(U_A, { ...s, amount_paid: -5 }, []);
    expect(bad.error!.code).toBe("23505");
    expect(bad.error!.message).toMatch(/^Idempotency conflict: this sale/);
    await db.asAdmin();
    await db.exec(
      `UPDATE public.sales SET payload_hash = NULL WHERE id = '${s.id}'`,
    );
    expect((await sell(U_A, { ...s, amount_paid: -5 }, [])).id).toBe(s.id);
    expect(await stockOf()).toBe(stock - 1);
  });
});

describe("customer payments and credit (single balance ledger)", () => {
  it("exact payment clears the debt", async () => {
    const c = await newCustomer(-300);
    const r = await pay(U_A, {
      id: nid(),
      shop_id: SHOP_A,
      customer_id: c,
      amount: 300,
    });
    expect(r.error).toBeUndefined();
    expect(await balanceOf(c)).toBe(0);
  });

  it("partial payment leaves the rest as debt", async () => {
    const c = await newCustomer(-300);
    await pay(U_A, { id: nid(), shop_id: SHOP_A, customer_id: c, amount: 100 });
    expect(await balanceOf(c)).toBe(-200);
  });

  it("overpayment clears the debt first and the excess becomes credit", async () => {
    const c = await newCustomer(-300);
    await pay(U_A, { id: nid(), shop_id: SHOP_A, customer_id: c, amount: 500 });
    expect(await balanceOf(c)).toBe(200);
  });

  it("paying a customer who owes nothing creates credit", async () => {
    const c = await newCustomer(0);
    await pay(U_A, { id: nid(), shop_id: SHOP_A, customer_id: c, amount: 250 });
    expect(await balanceOf(c)).toBe(250);
  });

  it("offline retries of the same payment never add the credit twice", async () => {
    const c = await newCustomer(-300);
    const payment = { id: nid(), shop_id: SHOP_A, customer_id: c, amount: 500 };
    expect((await pay(U_A, payment)).id).toBe(payment.id);
    for (let i = 0; i < 4; i++)
      expect((await pay(U_A, payment)).id).toBe(payment.id);
    expect(await balanceOf(c)).toBe(200);
    expect(
      await count(
        `SELECT count(*) AS n FROM public.customer_payments WHERE id = '${payment.id}'`,
      ),
    ).toBe(1);
  });

  it("the same payment id from ANOTHER user is a conflict and changes nothing", async () => {
    const c = await newCustomer(-300);
    const payment = { id: nid(), shop_id: SHOP_A, customer_id: c, amount: 100 };
    expect((await pay(U_A, payment)).id).toBe(payment.id);
    const r = await pay(U_OWNER, payment);
    expect(r.error?.code).toBe("23505");
    expect(await balanceOf(c)).toBe(-200);
  });

  it("rejects zero and negative payments; the balance does not move", async () => {
    const c = await newCustomer(-300);
    invalid(
      await pay(U_A, {
        id: nid(),
        shop_id: SHOP_A,
        customer_id: c,
        amount: -50,
      }),
      /greater than 0/,
    );
    invalid(
      await pay(U_A, { id: nid(), shop_id: SHOP_A, customer_id: c, amount: 0 }),
      /greater than 0/,
    );
    invalid(
      await pay(U_A, { id: nid(), shop_id: SHOP_A, customer_id: c }),
      /greater than 0/,
    );
    expect(await balanceOf(c)).toBe(-300);
  });

  it("a payment for a customer of another shop is refused (unchanged)", async () => {
    const other = ID(51);
    const r = await pay(U_A, {
      id: nid(),
      shop_id: SHOP_A,
      customer_id: other,
      amount: 10,
    });
    expect(r.error?.code).toBe("42501");
    expect(SHOP_B).toBeDefined();
  });

  it("existing credit pays for a later purchase (credit sale draws it down), a partial sale then goes into debt, a cash sale leaves it alone", async () => {
    const c = await newCustomer(-300);
    await pay(U_A, { id: nid(), shop_id: SHOP_A, customer_id: c, amount: 500 }); // +200 credit
    expect(await balanceOf(c)).toBe(200);

    // credit sale of 150, nothing paid: the credit is used, no debt
    const s1 = saleOf({
      customer_id: c,
      payment_method: "credit",
      total_amount: 150,
      amount_paid: 0,
    });
    expect((await sell(U_A, s1, [lineOf({ unit_price: 150 })])).id).toBe(s1.id);
    expect(await balanceOf(c)).toBe(50);

    // fully paid cash sale: credit untouched
    const s2 = saleOf({ customer_id: c, total_amount: 100, amount_paid: 100 });
    expect((await sell(U_A, s2, [lineOf()])).id).toBe(s2.id);
    expect(await balanceOf(c)).toBe(50);

    // partial sale: 300 total, 100 paid -> 200 unpaid, taken from the credit first
    const s3 = saleOf({
      customer_id: c,
      payment_method: "partial",
      total_amount: 300,
      amount_paid: 100,
    });
    expect((await sell(U_A, s3, [lineOf({ unit_price: 300 })])).id).toBe(s3.id);
    expect(await balanceOf(c)).toBe(-150);
  });

  it("a replayed sale does not take the credit twice", async () => {
    const c = await newCustomer(200);
    const s = saleOf({
      customer_id: c,
      payment_method: "credit",
      total_amount: 150,
      amount_paid: 0,
    });
    for (let i = 0; i < 3; i++)
      expect((await sell(U_A, s, [lineOf({ unit_price: 150 })])).id).toBe(s.id);
    expect(await balanceOf(c)).toBe(50);
  });
});

describe("refunds are capped by the original sale line", () => {
  // SI_A: 20 units sold at 150 in sale S_A (seed). The customer is C_A.
  const C_A = ID(50);
  const back = (o: Record<string, unknown> = {}) => ({
    id: nid(),
    shop_id: SHOP_A,
    product_id: P,
    quantity: 2,
    refund_method: "credit",
    customer_id: C_A,
    sale_id: S_A,
    sale_item_id: SI_A,
    ...o,
  });

  it("a refund above quantity x the sold price is rejected; nothing changes", async () => {
    const bal = await balanceOf(C_A);
    const n = await count("SELECT count(*) AS n FROM public.customer_returns");
    invalid(
      await giveBack(U_A, back({ unit_price: 150, refund_amount: 301 })),
      /cannot exceed 300/,
    );
    expect(await balanceOf(C_A)).toBe(bal);
    expect(
      await count("SELECT count(*) AS n FROM public.customer_returns"),
    ).toBe(n);
  });

  it("an inflated payload unit price is ignored: the sold price (150) is used", async () => {
    const bal = await balanceOf(C_A);
    const r = await giveBack(U_A, back({ unit_price: 9999 }));
    expect(r.error).toBeUndefined();
    expect(await balanceOf(C_A)).toBe(bal + 300);
    const row = await db.one<{ unit_price: string; refund_amount: string }>(
      `SELECT unit_price::text, refund_amount::text FROM public.customer_returns WHERE id = '${r.id}'`,
    );
    expect([Number(row.unit_price), Number(row.refund_amount)]).toEqual([
      150, 300,
    ]);
  });

  it("an inflated payload price together with a matching inflated refund is rejected", async () => {
    invalid(
      await giveBack(U_A, back({ unit_price: 9999, refund_amount: 19998 })),
      /cannot exceed 300/,
    );
  });

  it("the exact value and a smaller refund are accepted; credit follows the refund", async () => {
    const bal = await balanceOf(C_A);
    expect(
      (await giveBack(U_A, back({ refund_amount: 300 }))).error,
    ).toBeUndefined();
    expect(
      (await giveBack(U_A, back({ quantity: 1, refund_amount: 50 }))).error,
    ).toBeUndefined();
    expect(await balanceOf(C_A)).toBe(bal + 350);
  });

  it("a negative refund is rejected", async () => {
    invalid(await giveBack(U_A, back({ refund_amount: -1 })), /cannot exceed/);
  });

  it("a discounted sale line caps the refund at the price it was ACTUALLY sold at", async () => {
    const s = saleOf({ total_amount: 40, amount_paid: 40, customer_id: C_A });
    expect(
      (
        await sell(U_A, s, [
          lineOf({
            unit_price: 40,
            original_price: 100,
            override_reason: "discount",
          }),
        ])
      ).id,
    ).toBe(s.id);
    const item = await db.one<{ id: string }>(
      `SELECT id FROM public.sale_items WHERE sale_id = '${s.id}'`,
    );
    invalid(
      await giveBack(
        U_A,
        back({
          sale_id: s.id,
          sale_item_id: item.id,
          quantity: 1,
          unit_price: 100,
          refund_amount: 100,
        }),
      ),
      /cannot exceed 40/,
    );
    expect(
      (
        await giveBack(
          U_A,
          back({
            sale_id: s.id,
            sale_item_id: item.id,
            quantity: 1,
            refund_amount: 40,
          }),
        )
      ).error,
    ).toBeUndefined();
  });

  it("a marked-up line may be refunded up to its marked-up price", async () => {
    const s = saleOf({ total_amount: 250, amount_paid: 250, customer_id: C_A });
    expect(
      (
        await sell(U_A, s, [
          lineOf({
            unit_price: 250,
            original_price: 100,
            override_reason: "markup",
          }),
        ])
      ).id,
    ).toBe(s.id);
    const item = await db.one<{ id: string }>(
      `SELECT id FROM public.sale_items WHERE sale_id = '${s.id}'`,
    );
    expect(
      (
        await giveBack(
          U_A,
          back({
            sale_id: s.id,
            sale_item_id: item.id,
            quantity: 1,
            refund_amount: 250,
          }),
        )
      ).error,
    ).toBeUndefined();
  });

  it("a replay of an accepted return returns its id (no second credit)", async () => {
    const payload = back({ quantity: 1, refund_amount: 100 });
    const bal = await balanceOf(C_A);
    expect((await giveBack(U_A, payload)).id).toBe(payload.id);
    expect((await giveBack(U_A, payload)).id).toBe(payload.id);
    expect(await balanceOf(C_A)).toBe(bal + 100);
  });

  it("existing guards are unchanged: over-return quantity, other shop's sale", async () => {
    invalid(await giveBack(U_A, back({ quantity: 500 })), /still returnable/);
    const r = await giveBack(
      U_A,
      back({ sale_id: ID(61), sale_item_id: ID(71) }),
    );
    expect(r.error?.code).toBe("42501");
    expect(U_OWNER).toBeDefined();
  });
});

describe("the refund beneficiary is derived from the original sale", () => {
  const C_A = ID(50); // customer of the seeded sale S_A / SI_A
  const back = (o: Record<string, unknown> = {}) => ({
    id: nid(),
    shop_id: SHOP_A,
    product_id: P,
    quantity: 1,
    refund_amount: 100,
    refund_method: "credit",
    sale_id: S_A,
    sale_item_id: SI_A,
    ...o,
  });
  const returnCount = () =>
    count("SELECT count(*) AS n FROM public.customer_returns");
  const returnedQty = async () =>
    Number(
      (
        await db.one<{ q: number }>(
          `SELECT returned_quantity AS q FROM public.sale_items WHERE id = '${SI_A}'`,
        )
      ).q,
    );

  it("a payload naming ANOTHER customer of the shop is rejected: nobody is credited, nothing is recorded", async () => {
    const other = await newCustomer(-40);
    const [balA, n, q] = [
      await balanceOf(C_A),
      await returnCount(),
      await returnedQty(),
    ];
    invalid(
      await giveBack(U_A, back({ customer_id: other })),
      /customer does not match the sale/,
    );
    expect(await balanceOf(other)).toBe(-40);
    expect(await balanceOf(C_A)).toBe(balA);
    expect(await returnCount()).toBe(n);
    expect(await returnedQty()).toBe(q); // the return counter did not move either
  });

  it("the matching customer is credited", async () => {
    const bal = await balanceOf(C_A);
    const r = await giveBack(U_A, back({ customer_id: C_A }));
    expect(r.error).toBeUndefined();
    expect(await balanceOf(C_A)).toBe(bal + 100);
    const row = await db.one<{ customer_id: string }>(
      `SELECT customer_id FROM public.customer_returns WHERE id = '${r.id}'`,
    );
    expect(row.customer_id).toBe(C_A);
  });

  it("no customer in the payload on a customer's sale: the sale's customer is credited (derived), recorded against them", async () => {
    const bal = await balanceOf(C_A);
    const r = await giveBack(U_A, back({ customer_id: null }));
    expect(r.error).toBeUndefined();
    expect(await balanceOf(C_A)).toBe(bal + 100);
    const row = await db.one<{ customer_id: string }>(
      `SELECT customer_id FROM public.customer_returns WHERE id = '${r.id}'`,
    );
    expect(row.customer_id).toBe(C_A);
  });

  describe("walk-in sale (no customer)", () => {
    async function walkIn() {
      const s = saleOf({ total_amount: 100, amount_paid: 100 }); // no customer_id
      expect((await sell(U_A, s, [lineOf()])).id).toBe(s.id);
      const item = await db.one<{ id: string }>(
        `SELECT id FROM public.sale_items WHERE sale_id = '${s.id}'`,
      );
      return { saleId: s.id as string, itemId: item.id };
    }

    it("naming any customer is rejected (a walk-in sale has nobody to credit)", async () => {
      const { saleId, itemId } = await walkIn();
      const other = await newCustomer(0);
      invalid(
        await giveBack(
          U_A,
          back({ sale_id: saleId, sale_item_id: itemId, customer_id: other }),
        ),
        /customer does not match the sale/,
      );
      expect(await balanceOf(other)).toBe(0);
    });

    it("without a customer the return is recorded and no balance moves anywhere", async () => {
      const { saleId, itemId } = await walkIn();
      const total = async () =>
        Number(
          (
            await db.one<{ t: string }>(
              "SELECT COALESCE(sum(balance),0)::text AS t FROM public.customers",
            )
          ).t,
        );
      const before = await total();
      const r = await giveBack(
        U_A,
        back({ sale_id: saleId, sale_item_id: itemId, customer_id: null }),
      );
      expect(r.error).toBeUndefined();
      expect(await total()).toBe(before);
      expect(await returnCount()).toBeGreaterThan(0);
    });
  });

  it("a cash refund moves no customer balance, with the matching customer or none", async () => {
    const bal = await balanceOf(C_A);
    expect(
      (await giveBack(U_A, back({ customer_id: C_A, refund_method: "cash" })))
        .error,
    ).toBeUndefined();
    expect(
      (await giveBack(U_A, back({ customer_id: null, refund_method: "cash" })))
        .error,
    ).toBeUndefined();
    expect(await balanceOf(C_A)).toBe(bal);
  });

  it("a customer of ANOTHER shop is still refused as before", async () => {
    const r = await giveBack(U_A, back({ customer_id: ID(51) }));
    expect(r.error).toBeDefined();
    expect(await balanceOf(ID(51))).toBe(0);
  });

  it("idempotent retries: the same return, repeated, credits once", async () => {
    const payload = back({ customer_id: C_A });
    const bal = await balanceOf(C_A);
    for (let i = 0; i < 4; i++)
      expect((await giveBack(U_A, payload)).id).toBe(payload.id);
    expect(await balanceOf(C_A)).toBe(bal + 100);
    expect(
      await count(
        `SELECT count(*) AS n FROM public.customer_returns WHERE id = '${payload.id}'`,
      ),
    ).toBe(1);
  });

  it("a retry of an ACCEPTED return naming another customer is an explicit idempotency mismatch; no extra credit", async () => {
    const other = await newCustomer(0);
    const first = back({ customer_id: C_A });
    expect((await giveBack(U_A, first)).id).toBe(first.id);
    const bal = await balanceOf(C_A);
    const r = await giveBack(U_A, { ...first, customer_id: other });
    expect(r.id).toBeUndefined();
    expect(r.error!.code).toBe("23505");
    expect(r.error!.message).toMatch(/^Idempotency conflict: this return/);
    expect(await balanceOf(C_A)).toBe(bal);
    expect(await balanceOf(other)).toBe(0);
  });

  it("a LEGACY return (no fingerprint) still answers with its id even if the retry names another customer; no extra credit", async () => {
    const other = await newCustomer(0);
    const first = back({ customer_id: C_A });
    expect((await giveBack(U_A, first)).id).toBe(first.id);
    await db.asAdmin();
    await db.exec(
      `UPDATE public.customer_returns SET payload_hash = NULL WHERE id = '${first.id}'`,
    );
    const bal = await balanceOf(C_A);
    expect((await giveBack(U_A, { ...first, customer_id: other })).id).toBe(
      first.id,
    );
    expect(await balanceOf(C_A)).toBe(bal);
    expect(await balanceOf(other)).toBe(0);
  });

  it("a rejected mismatch can be retried correctly with the same ids (nothing was claimed)", async () => {
    const other = await newCustomer(0);
    const payload = back({ customer_id: other });
    invalid(await giveBack(U_A, payload), /customer does not match the sale/);
    const bal = await balanceOf(C_A);
    expect((await giveBack(U_A, { ...payload, customer_id: C_A })).id).toBe(
      payload.id,
    );
    expect(await balanceOf(C_A)).toBe(bal + 100);
  });
});
