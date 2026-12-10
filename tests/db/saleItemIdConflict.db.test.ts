/**
 * sale_items.id is a GLOBAL primary key. record_sale must answer a sale item id
 * that is already used by another sale with the stable
 *
 *   SQLSTATE 23505  +  DETAIL 'sync_conflict'  +  "Sync conflict: ..."
 *
 * (the pair every other explicit conflict carries; /api/sync and the client
 * classify it as permanent) and the WHOLE call must roll back: no sale row, no
 * earlier line, no stock / room-level change, no customer balance change, no
 * stock_movements or ledger rows. Migration: 20261117120000_sale_item_id_conflict.sql.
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
  C_A,
  SI_A,
} from "./harness";

const U_C = ID(3); // a second member of shop A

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

interface Failure {
  code?: string;
  detail?: string | null;
  message: string;
}
type Outcome = { id?: string; error?: Failure };

async function as(
  user: string,
  sale: Record<string, unknown>,
  items: Array<Record<string, unknown>>,
): Promise<Outcome> {
  await db.asUser(user);
  try {
    const rows = await db.query<{ id: string }>(
      "SELECT public.record_sale($1::jsonb, $2::jsonb) AS id",
      [JSON.stringify(sale), JSON.stringify(items)],
    );
    return { id: rows[0]?.id };
  } catch (e) {
    await db.exec("ROLLBACK").catch(() => undefined);
    const err = e as { code?: string; detail?: string | null; message: string };
    return {
      error: { code: err.code, detail: err.detail, message: err.message },
    };
  } finally {
    await db.asAdmin();
  }
}

const saleOf = (id: string, o: Record<string, unknown> = {}) => ({
  id,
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

/** Everything a sale can touch, as one comparable value. */
async function state() {
  await db.asAdmin();
  const one = async (sql: string) =>
    JSON.stringify(await db.query<Record<string, unknown>>(sql));
  return {
    sales: await one(
      "SELECT id, shop_id, user_id, total_amount, amount_paid FROM public.sales ORDER BY id",
    ),
    items: await one(
      "SELECT id, sale_id, product_id, room_id, quantity FROM public.sale_items ORDER BY id",
    ),
    products: await one("SELECT id, quantity FROM public.products ORDER BY id"),
    variants: await one(
      "SELECT id, quantity FROM public.product_variants ORDER BY id",
    ),
    levels: await one(
      "SELECT room_id, product_id, quantity FROM public.inventory_levels ORDER BY room_id, product_id",
    ),
    customers: await one(
      "SELECT id, balance FROM public.customers ORDER BY id",
    ),
    stockMovements: await one(
      "SELECT count(*)::int AS n, COALESCE(sum(delta), 0)::int AS d FROM public.stock_movements",
    ),
    ledger: await one(
      "SELECT idempotency_key, reference_id, quantity FROM public.inventory_movements ORDER BY id",
    ),
  };
}

function expectConflict(r: Outcome) {
  expect(r.id, JSON.stringify(r)).toBeUndefined();
  expect(r.error, JSON.stringify(r)).toBeDefined();
  expect(r.error!.code).toBe("23505");
  expect(r.error!.detail).toBe("sync_conflict");
  expect(r.error!.message).toMatch(
    /^Sync conflict: this sale item id is already used by another sale\. The sale was not recorded\.$/,
  );
  // no constraint / table name may leak into the message
  expect(r.error!.message).not.toMatch(
    /sale_items_pkey|duplicate key|unique constraint/i,
  );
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
     INSERT INTO public.shop_members VALUES ('${SHOP_A}', '${U_C}', 'owner');`,
  );
  // Plenty of stock so no test depends on what an earlier one consumed
  // (totals and room levels stay consistent: 60 + 40 = 100).
  await db.exec(
    `SELECT set_config('app.skip_level_sync', 'on', false);
     UPDATE public.products SET quantity = 100 WHERE id = '${P}';
     UPDATE public.inventory_levels SET quantity = 60 WHERE product_id = '${P}' AND room_id = '${R_FRONT}';
     UPDATE public.inventory_levels SET quantity = 40 WHERE product_id = '${P}' AND room_id = '${R_BACK}';
     SELECT set_config('app.skip_level_sync', 'off', false);`,
  );
});
afterAll(async () => db?.close());

describe("the migration is the one under test", () => {
  it("record_sale is the 20261117120000 definition", async () => {
    await db.asAdmin();
    const r = await db.one<{ ok: boolean }>(
      `SELECT position('this sale item id is already used by another sale' in prosrc) > 0 AS ok
         FROM pg_proc WHERE proname = 'record_sale' AND pronamespace = 'public'::regnamespace`,
    );
    expect(r.ok).toBe(true);
  });
});

describe("an item id used by another sale is a stable sync_conflict", () => {
  it("same shop, different member: 23505 + sync_conflict, nothing changes (credit sale)", async () => {
    const iid = ID(7001);
    expect(await as(U_A, saleOf(ID(7002)), [lineOf({ id: iid })])).toEqual({
      id: ID(7002),
    });

    const before = await state();
    // a CREDIT sale, so the customer balance would move if anything leaked
    const r = await as(
      U_C,
      saleOf(ID(7003), { customer_id: C_A, total_amount: 300, amount_paid: 0 }),
      [lineOf({ id: iid, unit_price: 300 })],
    );
    expectConflict(r);
    expect(await state()).toEqual(before);
  });

  it("the collision on a LATER line rolls back the earlier lines too (stock, room levels, ledger)", async () => {
    const taken = ID(7010);
    expect(await as(U_A, saleOf(ID(7011)), [lineOf({ id: taken })])).toEqual({
      id: ID(7011),
    });

    const before = await state();
    const r = await as(
      U_C,
      // 2 + 1 + 1 units at 100 = 400 (the total must match the lines)
      saleOf(ID(7012), {
        customer_id: C_A,
        total_amount: 400,
        amount_paid: 100,
      }),
      [
        lineOf({ id: ID(7013), quantity: 2, room_id: R_FRONT }), // would succeed on its own
        lineOf({ id: ID(7014), quantity: 1, room_id: R_BACK }), // would succeed on its own
        lineOf({ id: taken, quantity: 1 }), // the collision
      ],
    );
    expectConflict(r);
    expect(await state()).toEqual(before);
    // and the first sale is intact
    await db.asAdmin();
    const first = await db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.inventory_movements WHERE reference_id = '${ID(7011)}'`,
    );
    expect(first.n).toBe(1);
  });

  it("an item id already in the seed data (SI_A) is refused the same way", async () => {
    const before = await state();
    expectConflict(await as(U_A, saleOf(ID(7020)), [lineOf({ id: SI_A })]));
    expect(await state()).toEqual(before);
  });

  it("across shops (the key is global): same conflict, shop B's data untouched", async () => {
    const iid = ID(7030);
    expect(await as(U_A, saleOf(ID(7031)), [lineOf({ id: iid })])).toEqual({
      id: ID(7031),
    });
    const before = await state();
    const r = await as(U_B, saleOf(ID(7032), { shop_id: SHOP_B }), [
      lineOf({ id: iid, product_id: P_B, room_id: R_B }),
    ]);
    expectConflict(r);
    expect(await state()).toEqual(before);
  });

  it("the same item id listed twice in one payload is refused and records nothing", async () => {
    const before = await state();
    const dup = ID(7040);
    expectConflict(
      await as(U_A, saleOf(ID(7041), { total_amount: 200, amount_paid: 200 }), [
        lineOf({ id: dup }),
        lineOf({ id: dup, room_id: R_BACK }),
      ]),
    );
    expect(await state()).toEqual(before);
  });

  it("is stable: the same payload keeps answering with the same conflict", async () => {
    const iid = ID(7050);
    await as(U_A, saleOf(ID(7051)), [lineOf({ id: iid })]);
    const before = await state();
    for (let i = 0; i < 3; i++) {
      expectConflict(await as(U_C, saleOf(ID(7052)), [lineOf({ id: iid })]));
    }
    expect(await state()).toEqual(before);
  });
});

describe("legitimate paths are unchanged", () => {
  it("a replay of an applied sale still returns its id and changes nothing", async () => {
    const sale = saleOf(ID(7060));
    const items = [lineOf({ id: ID(7061) })];
    expect(await as(U_A, sale, items)).toEqual({ id: ID(7060) });
    const before = await state();
    for (let i = 0; i < 3; i++) {
      expect(await as(U_A, sale, items)).toEqual({ id: ID(7060) });
    }
    expect(await state()).toEqual(before);
  });

  it("after a conflict the same sale id succeeds at once with fresh item ids", async () => {
    const taken = ID(7070);
    await as(U_A, saleOf(ID(7071)), [lineOf({ id: taken })]);
    expectConflict(await as(U_C, saleOf(ID(7072)), [lineOf({ id: taken })]));
    expect(await as(U_C, saleOf(ID(7072)), [lineOf({ id: ID(7073) })])).toEqual(
      {
        id: ID(7072),
      },
    );
  });

  it("lines without client item ids (server-generated ids) still work", async () => {
    const r = await as(
      U_A,
      saleOf(ID(7080), { total_amount: 200, amount_paid: 200 }),
      [lineOf(), lineOf({ room_id: R_BACK })],
    );
    expect(r).toEqual({ id: ID(7080) });
    await db.asAdmin();
    const n = await db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.sale_items WHERE sale_id = '${ID(7080)}'`,
    );
    expect(n.n).toBe(2);
  });

  it("other failures keep their own errors (not turned into a sync_conflict)", async () => {
    // 9999 units at 100: the total matches the line, so stock is what refuses it
    const r = await as(
      U_A,
      saleOf(ID(7090), { total_amount: 999900, amount_paid: 999900 }),
      [lineOf({ id: ID(7091), quantity: 9999 })],
    );
    expect(r.error?.message).toMatch(/Insufficient stock/);
    expect(r.error?.detail ?? "").not.toBe("sync_conflict");
  });
});
