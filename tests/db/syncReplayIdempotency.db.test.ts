/**
 * Replay safety of the money / stock RPCs that /api/sync executes.
 *
 * Scenario: a sync request reached the server and committed, but the client
 * never saw the response (e.g. the user signed out mid-request). The entry
 * stays pending and is re-sent later with the SAME ids / idempotency keys
 * (see offlineQueueRetention.test.tsx T27). These tests replay the identical
 * payload against the real function bodies and assert nothing applies twice.
 *
 * Function bodies under test (read verbatim from supabase/migrations):
 *   record_sale, transfer_stock   20261107190000_room_aware_pos_sales_and_transfer_hardening.sql
 *   record_customer_payment       018_rpc_security_refactor.sql
 *   process_customer_return       covered by customerReturns.db.test.ts
 *                                 ("retry with same id…", "idempotency_key replay…")
 *
 * The shared PGlite baseline (tests/db/sql/baseline_schema.sql) only models
 * what the returns feature needs, so this file adds — locally, in beforeAll —
 * the columns / tables these functions write to, with the same keys as
 * production (PKs, and sales.idempotency_key UNIQUE from 049) and nothing more.
 *
 * Limitation: PGlite is a single connection, so replays are SEQUENTIAL. Two
 * truly concurrent identical requests are not exercised here.
 *
 * Run with: npm run test:db
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  TestDb,
  featureMigrations,
  ROOM_MIGRATION,
  readMigration,
  syncHardeningMigrations,
  assertSyncHardeningLoaded,
  SYNC_HARDENING_MIGRATIONS,
  ret,
  snapshot,
  ID,
  U_A,
  SHOP_A,
  R_FRONT,
  R_BACK,
  P,
  C_A,
} from "./harness";

const PAYMENT_SOURCE = "018_rpc_security_refactor.sql";
const INVENTORY_MOVEMENT_SOURCE =
  "20261027161500_fix_record_inventory_movement_type_cast.sql";
const STOCK_MOVEMENT_SOURCE = "20261008130000_inventory_movements_ledger.sql";

/** One function definition copied verbatim from a migration file. */
function extractFn(file: string, header: string): string {
  const src = readMigration(file).sql;
  const start = src.indexOf(header);
  const endMarker = "$$ LANGUAGE plpgsql SECURITY DEFINER;";
  const end = src.indexOf(endMarker, start);
  if (start < 0 || end < 0) throw new Error(`${header} not found in ${file}`);
  return src.slice(start, end + endMarker.length);
}

/** record_customer_payment exactly as defined in 018 (latest definition). */
const recordCustomerPaymentFn = () =>
  extractFn(
    PAYMENT_SOURCE,
    "CREATE OR REPLACE FUNCTION public.record_customer_payment(",
  );

/** Columns / tables written by the functions under test, absent from the baseline. */
const SCHEMA_FOR_SYNC_RPCS = `
ALTER TABLE public.sales
  ADD COLUMN IF NOT EXISTS payment_method   text,
  ADD COLUMN IF NOT EXISTS delivery_address text,
  ADD COLUMN IF NOT EXISTS synced           boolean,
  ADD COLUMN IF NOT EXISTS created_at       timestamptz DEFAULT now(),
  -- UNIQUE as in production (049_production_fixes.sql:121).
  ADD COLUMN IF NOT EXISTS idempotency_key  text UNIQUE,
  ADD COLUMN IF NOT EXISTS invoice_number   text;
ALTER TABLE public.sale_items
  ADD COLUMN IF NOT EXISTS original_price  numeric,
  ADD COLUMN IF NOT EXISTS override_reason text;
ALTER TABLE public.customer_payments
  ADD COLUMN IF NOT EXISTS note       text,
  ADD COLUMN IF NOT EXISTS user_id    uuid,
  ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT now();
CREATE TABLE IF NOT EXISTS public.stock_transfers (
  id             uuid PRIMARY KEY,
  from_shop_id   uuid,
  to_shop_id     uuid,
  from_room_id   uuid,
  to_room_id     uuid,
  user_id        uuid,
  reason         text,
  transfer_date  timestamptz,
  from_shop_name text,
  to_shop_name   text,
  from_room_name text,
  to_room_name   text,
  created_at     timestamptz DEFAULT now()
);
CREATE TABLE IF NOT EXISTS public.stock_transfer_items (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transfer_id     uuid REFERENCES public.stock_transfers ON DELETE CASCADE,
  product_id      uuid,
  variant_id      uuid,
  dest_product_id uuid,
  dest_variant_id uuid,
  quantity        integer,
  product_name    text,
  variant_size    text,
  sku             text
);
`;

const SALE_ID = ID(900);
const SALE_ITEM_ID = ID(901);
const SALE_KEY = ID(902); // queue entry id == idempotency_key
const PAYMENT_ID = ID(910);
const TRANSFER_ID = ID(920);

interface State {
  product_qty: number;
  front: number;
  back: number;
  balance: number;
  sales: number;
  sale_items: number;
  payments: number;
  transfers: number;
  transfer_items: number;
  ledger: number;
}

async function state(db: TestDb): Promise<State> {
  const r = await db.one<Record<string, unknown>>(
    `SELECT
       (SELECT quantity FROM public.products WHERE id = $1)                         AS product_qty,
       (SELECT quantity FROM public.inventory_levels WHERE product_id = $1 AND room_id = $2) AS front,
       (SELECT quantity FROM public.inventory_levels WHERE product_id = $1 AND room_id = $3) AS back,
       (SELECT balance  FROM public.customers WHERE id = $4)                        AS balance,
       (SELECT count(*) FROM public.sales WHERE id = $5)                            AS sales,
       (SELECT count(*) FROM public.sale_items WHERE sale_id = $5)                  AS sale_items,
       (SELECT count(*) FROM public.customer_payments WHERE id = $6)                AS payments,
       (SELECT count(*) FROM public.stock_transfers WHERE id = $7)                  AS transfers,
       (SELECT count(*) FROM public.stock_transfer_items WHERE transfer_id = $7)    AS transfer_items,
       (SELECT count(*) FROM public.inventory_movements WHERE product_id = $1)      AS ledger`,
    [P, R_FRONT, R_BACK, C_A, SALE_ID, PAYMENT_ID, TRANSFER_ID],
  );
  return Object.fromEntries(
    Object.entries(r).map(([k, v]) => [k, Number(v)]),
  ) as unknown as State;
}

/** Calls fn as U_A; returns its result or the error message. */
async function asA(
  db: TestDb,
  sql: string,
  params: unknown[],
): Promise<{ id?: string; error?: string }> {
  await db.asUser(U_A);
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

const sale = JSON.stringify({
  id: SALE_ID,
  shop_id: SHOP_A,
  user_id: U_A,
  total_amount: 150,
  amount_paid: 0, // 150 on credit -> balance moves exactly once
  customer_id: C_A,
  payment_method: "credit",
  idempotency_key: SALE_KEY,
  created_at: "2026-11-12T08:00:00.000Z",
});
const items = JSON.stringify([
  {
    id: SALE_ITEM_ID,
    sale_id: SALE_ID,
    product_id: P,
    room_id: R_FRONT,
    quantity: 1,
    unit_price: 150,
  },
]);
const payment = JSON.stringify({
  id: PAYMENT_ID,
  shop_id: SHOP_A,
  customer_id: C_A,
  user_id: U_A,
  amount: 100,
  created_at: "2026-11-12T09:00:00.000Z",
});

const SALE_SQL = "SELECT public.record_sale($1::jsonb, $2::jsonb) AS id";
const PAYMENT_SQL = "SELECT public.record_customer_payment($1::jsonb) AS id";
const TRANSFER_SQL = `SELECT public.transfer_stock(
  p_transfer_id => $1::uuid, p_source_product_id => $2::uuid, p_variant_id => NULL,
  p_from_room_id => $3::uuid, p_dest_shop_id => $4::uuid, p_dest_room_id => $5::uuid,
  p_quantity => 1, p_reason => 'replay test', p_transfer_date => NULL) AS id`;
const TRANSFER_ARGS = [TRANSFER_ID, P, R_FRONT, SHOP_A, R_BACK];

describe("sync replay: an accepted command re-sent with the same keys applies once", () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await TestDb.create(featureMigrations());
    await db.asAdmin();
    await db.exec(SCHEMA_FOR_SYNC_RPCS);
    await db.exec(recordCustomerPaymentFn());
    // Latest record_inventory_movement (whole file) + record_stock_movement
    // wrapper, verbatim.
    await db.exec(readMigration(INVENTORY_MOVEMENT_SOURCE).sql);
    await db.exec(
      extractFn(
        STOCK_MOVEMENT_SOURCE,
        "CREATE OR REPLACE FUNCTION public.record_stock_movement(",
      ),
    );
    // The definitions that will be deployed (Phase 1 + 1b), applied last.
    for (const m of syncHardeningMigrations()) await db.exec(m.sql);
    await assertSyncHardeningLoaded(db);
  });
  afterAll(async () => db?.close());

  it("runs against the hardened (20261113170000) sync RPC definitions", async () => {
    await assertSyncHardeningLoaded(db);
  });

  it("RECORD_SALE: replay (same sale id + idempotency_key) returns the original id and changes nothing", async () => {
    const s0 = await state(db);
    const first = await asA(db, SALE_SQL, [sale, items]);
    expect(first, JSON.stringify(first)).toEqual({ id: SALE_ID });
    const s1 = await state(db);
    expect(s1.sales).toBe(1);
    expect(s1.sale_items).toBe(1);
    expect(s1.product_qty).toBe(s0.product_qty - 1);
    expect(s1.front).toBe(s0.front - 1);
    expect(s1.balance).toBe(s0.balance - 150);

    const replay = await asA(db, SALE_SQL, [sale, items]);
    expect(replay, JSON.stringify(replay)).toEqual({ id: SALE_ID });
    expect(await state(db)).toEqual(s1);
  });

  it("RECORD_SALE: replay that matches only on idempotency_key also returns the original sale", async () => {
    const before = await state(db);
    const sameKeyNewId = JSON.stringify({ ...JSON.parse(sale), id: ID(903) });
    const r = await asA(db, SALE_SQL, [sameKeyNewId, items]);
    expect(r, JSON.stringify(r)).toEqual({ id: SALE_ID });
    expect(await state(db)).toEqual(before);
  });

  it("RECORD_CUSTOMER_PAYMENT: replay (same payment id) returns the original id and changes nothing", async () => {
    const s0 = await state(db);
    const first = await asA(db, PAYMENT_SQL, [payment]);
    expect(first, JSON.stringify(first)).toEqual({ id: PAYMENT_ID });
    const s1 = await state(db);
    expect(s1.payments).toBe(1);
    expect(s1.balance).toBe(s0.balance + 100);

    const replay = await asA(db, PAYMENT_SQL, [payment]);
    expect(replay, JSON.stringify(replay)).toEqual({ id: PAYMENT_ID });
    expect(await state(db)).toEqual(s1);
  });

  // transfer_stock RETURNS the destination product id (same-shop move: P),
  // both on the first call and on the idempotent early return.
  it("TRANSFER_STOCK: replay (same transferId) returns the same result and moves stock once", async () => {
    const s0 = await state(db);
    const first = await asA(db, TRANSFER_SQL, TRANSFER_ARGS);
    expect(first, JSON.stringify(first)).toEqual({ id: P });
    const s1 = await state(db);
    expect(s1.transfers).toBe(1);
    expect(s1.transfer_items).toBe(1);
    expect(s1.front).toBe(s0.front - 1);
    expect(s1.back).toBe(s0.back + 1);
    expect(s1.product_qty).toBe(s0.product_qty); // same-shop move

    const replay = await asA(db, TRANSFER_SQL, TRANSFER_ARGS);
    expect(replay, JSON.stringify(replay)).toEqual({ id: P });
    expect(await state(db)).toEqual(s1);
  });

  it("RECORD_INVENTORY_MOVEMENT: replay (same id + idempotency_key) returns the original id and moves stock once", async () => {
    const mv = JSON.stringify({
      id: ID(930),
      shop_id: SHOP_A,
      product_id: P,
      location_id: R_FRONT,
      movement_type: "ADJUSTMENT_OUT",
      quantity: 1,
      idempotency_key: "adj_replay",
    });
    const SQL = "SELECT public.record_inventory_movement($1::jsonb) AS id";
    const s0 = await state(db);
    const first = await asA(db, SQL, [mv]);
    expect(first, JSON.stringify(first)).toEqual({ id: ID(930) });
    const s1 = await state(db);
    expect(s1.product_qty).toBe(s0.product_qty - 1);
    expect(s1.front).toBe(s0.front - 1);
    expect(s1.ledger).toBe(s0.ledger + 1);

    expect(await asA(db, SQL, [mv])).toEqual({ id: ID(930) });
    expect(await state(db)).toEqual(s1);
  });

  it("RECORD_STOCK_MOVEMENT: replay (same movement id, no idempotency_key — as /api/sync sends it) moves stock once", async () => {
    const mv = JSON.stringify({
      id: ID(940),
      shop_id: SHOP_A,
      product_id: P,
      location_id: R_FRONT,
      type: "IN",
      delta: 2,
      reason: "restock",
      device_id: "t",
      user_id: U_A,
    });
    const SQL = "SELECT public.record_stock_movement($1::jsonb) AS id";
    const s0 = await state(db);
    const first = await asA(db, SQL, [mv]);
    expect(first, JSON.stringify(first)).toEqual({ id: ID(940) });
    const s1 = await state(db);
    expect(s1.product_qty).toBe(s0.product_qty + 2);
    expect(s1.front).toBe(s0.front + 2);

    expect(await asA(db, SQL, [mv])).toEqual({ id: ID(940) });
    expect(await state(db)).toEqual(s1);
  });
});

// ─── Concurrent-replay backstop ───────────────────────────────────────────────
//
// In a real race (two tabs, or a lost response + retry) the second call can
// run its idempotency prechecks BEFORE the first commits, so the prechecks
// pass. What then keeps money / stock from applying twice is the claim
// INSERT hitting a primary / unique key: Postgres makes the second INSERT
// wait for the first transaction and then raise 23505, which aborts the
// whole RPC (none of these functions has an EXCEPTION handler).
//
// PGlite has one connection, so the waiting itself cannot be exercised here
// and these tests do NOT prove concurrency safety. They prove the rest
// deterministically, against the DEPLOYED bodies (20261113170000 for the
// four hardened RPCs; 20261107190000 for transfer_stock, which the hardening
// does not change): each function is loaded with its idempotency prechecks
// switched off (exactly the state a racing call is in), called once, then
// called again with the same keys. The second call must fail with a
// duplicate-key error and leave NO effect behind — even in
// record_inventory_movement, which changes stock BEFORE its ledger INSERT.
//
// process_customer_return's gate is a claim INSERT ... ON CONFLICT DO
// NOTHING followed by a lookup: a racing duplicate by the SAME creator gets
// the original id back with no effect; anyone else gets a "Sync conflict".

/** A function definition, verbatim, from `header` to the end of its body. */
function extractFnBody(file: string, header: string): string {
  const src = readMigration(file).sql.replace(/\r\n/g, "\n");
  const start = src.indexOf(header);
  const open = src.indexOf("$$", start);
  const close = src.indexOf("$$", open + 2);
  const end = src.indexOf(";", close);
  if (start < 0 || open < 0 || close < 0 || end < 0)
    throw new Error(`${header} not found in ${file}`);
  return src.slice(start, end + 1);
}

/** Switch off one precheck: `needle` must occur exactly once. */
function disable(sql: string, needle: string, replacement: string): string {
  const count = sql.split(needle).length - 1;
  if (count !== 1)
    throw new Error(`precheck not found exactly once (${count}): ${needle}`);
  return sql.replace(needle, replacement);
}

/** disable() for an `IF FOUND THEN` precheck: same text, never taken. */
const off = (sql: string, needle: string) =>
  disable(sql, needle, needle.replace("IF FOUND THEN", "IF false THEN"));

const DUPLICATE_KEY = /duplicate key value violates unique constraint/;

/** The final hardening migration: source of the deployed sync RPC bodies. */
const HARDENED_SOURCE = SYNC_HARDENING_MIGRATIONS.find((m) =>
  m.startsWith("20261113170000"),
)!;

/** A second member of shop A, for the return gate's other-creator case. */
const U_C = ID(3);

describe("concurrent-replay backstop: a call that raced past the prechecks applies nothing", () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await TestDb.create(featureMigrations());
    await db.asAdmin();
    await db.exec(SCHEMA_FOR_SYNC_RPCS);
    for (const m of syncHardeningMigrations()) await db.exec(m.sql);
    await db.exec(
      `INSERT INTO auth.users VALUES ('${U_C}');
       INSERT INTO public.shop_members VALUES ('${SHOP_A}', '${U_C}', 'owner');`,
    );

    let sale = extractFnBody(
      HARDENED_SOURCE,
      "CREATE OR REPLACE FUNCTION public.record_sale(",
    );
    sale = off(
      sale,
      "  IF FOUND THEN\n    IF v_existing_shop = v_shop_id AND v_existing_user = auth.uid() THEN\n      RETURN v_sale_id;",
    );
    sale = off(
      sale,
      "    IF FOUND THEN\n      IF v_existing_shop = v_shop_id AND v_existing_user = auth.uid() THEN\n        RETURN v_existing_sale_id;",
    );
    await db.exec(sale);

    let pay = extractFnBody(
      HARDENED_SOURCE,
      "CREATE OR REPLACE FUNCTION public.record_customer_payment(",
    );
    pay = off(
      pay,
      "  IF FOUND THEN\n    IF v_existing_shop = v_shop_id AND v_existing_user = auth.uid() THEN\n      RETURN v_payment_id;",
    );
    await db.exec(pay);

    let transfer = extractFnBody(
      ROOM_MIGRATION,
      "CREATE OR REPLACE FUNCTION public.transfer_stock(",
    );
    transfer = disable(
      transfer,
      "   WHERE id = p_transfer_id;\n  IF FOUND THEN",
      "   WHERE id = p_transfer_id;\n  IF false THEN",
    );
    transfer = disable(
      transfer,
      "IF EXISTS (SELECT 1 FROM public.stock_transfers WHERE id = p_transfer_id) THEN",
      "IF false THEN",
    );
    await db.exec(transfer);

    let movement = extractFnBody(
      HARDENED_SOURCE,
      "CREATE OR REPLACE FUNCTION public.record_inventory_movement(",
    );
    movement = off(
      movement,
      "  IF FOUND THEN\n    IF v_existing_shop = v_shop_id AND v_existing_user = v_user THEN\n      RETURN v_movement_id;",
    );
    movement = off(
      movement,
      "    IF FOUND THEN\n      IF v_existing_user = v_user THEN\n        RETURN v_movement_id;",
    );
    await db.exec(movement);

    let returnFn = extractFnBody(
      HARDENED_SOURCE,
      "CREATE OR REPLACE FUNCTION public.process_customer_return(",
    );
    returnFn = disable(
      returnFn,
      "WHERE id = v_return_id\n       AND (shop_id IS DISTINCT FROM v_shop_id OR user_id IS DISTINCT FROM v_user_id)",
      "WHERE false",
    );
    returnFn = disable(
      returnFn,
      "     WHERE shop_id = v_shop_id\n       AND idempotency_key = v_idempotency_key\n       AND user_id IS DISTINCT FROM v_user_id",
      "     WHERE false",
    );
    returnFn = off(
      returnFn,
      "   WHERE id = v_return_id AND shop_id = v_shop_id AND user_id = v_user_id;\n  IF FOUND THEN",
    );
    returnFn = off(
      returnFn,
      "       AND user_id = v_user_id\n     LIMIT 1;\n    IF FOUND THEN",
    );
    returnFn = off(
      returnFn,
      "          AND idempotency_key = v_idempotency_key))\n   LIMIT 1;\n  IF FOUND THEN",
    );
    await db.exec(returnFn);

    await db.exec(
      extractFn(
        STOCK_MOVEMENT_SOURCE,
        "CREATE OR REPLACE FUNCTION public.record_stock_movement(",
      ),
    );
    // The switched-off bodies are the hardened ones, never older definitions.
    // These suites deliberately install precheck-disabled copies of the
    // 20261113170000 bodies (a racing request), so the 20261125100000
    // validation is not what they exercise (see salesFinancialIntegrity.db.test.ts).
    await assertSyncHardeningLoaded(db, { salesIntegrity: false });
  });
  afterAll(async () => db?.close());

  /** First call applies; the racing duplicate fails and changes nothing. */
  async function expectSecondCallRejected(
    sql: string,
    first: unknown[],
    second: unknown[] = first,
  ) {
    const s0 = await state(db);
    const r1 = await asA(db, sql, first);
    expect(r1.error, JSON.stringify(r1)).toBeUndefined();
    const s1 = await state(db);
    expect(s1, "first call must change state").not.toEqual(s0);

    const r2 = await asA(db, sql, second);
    expect(r2.error, JSON.stringify(r2)).toMatch(DUPLICATE_KEY);
    expect(await state(db)).toEqual(s1);
  }

  it("RECORD_SALE (same sale id): sales_pkey rejects the racer; stock, room level and credit move once", async () => {
    await expectSecondCallRejected(SALE_SQL, [sale, items]);
  });

  it("RECORD_SALE (same idempotency_key, new sale id): the UNIQUE key rejects the racer", async () => {
    const before = await state(db);
    const otherId = JSON.stringify({ ...JSON.parse(sale), id: ID(904) });
    const otherItems = JSON.stringify([
      { ...JSON.parse(items)[0], id: ID(905), sale_id: ID(904) },
    ]);
    const r = await asA(db, SALE_SQL, [otherId, otherItems]);
    expect(r.error, JSON.stringify(r)).toMatch(DUPLICATE_KEY);
    expect(await state(db)).toEqual(before);
  });

  it("RECORD_CUSTOMER_PAYMENT (same payment id): the balance moves once", async () => {
    await expectSecondCallRejected(PAYMENT_SQL, [payment]);
  });

  it("TRANSFER_STOCK (same transferId): stock moves between rooms once", async () => {
    await expectSecondCallRejected(TRANSFER_SQL, TRANSFER_ARGS);
  });

  it("RECORD_INVENTORY_MOVEMENT (same id): the stock change made before the ledger INSERT is rolled back", async () => {
    const mv = JSON.stringify({
      id: ID(950),
      shop_id: SHOP_A,
      product_id: P,
      location_id: R_FRONT,
      movement_type: "ADJUSTMENT_OUT",
      quantity: 1,
      idempotency_key: "race_adj_1",
    });
    await expectSecondCallRejected(
      "SELECT public.record_inventory_movement($1::jsonb) AS id",
      [mv],
    );
  });

  it("RECORD_INVENTORY_MOVEMENT (same idempotency_key, no client id): uq_inventory_movements_idempotency rejects the racer", async () => {
    const mv = JSON.stringify({
      shop_id: SHOP_A,
      product_id: P,
      location_id: R_FRONT,
      movement_type: "ADJUSTMENT_IN",
      quantity: 3,
      idempotency_key: "race_adj_2",
    });
    await expectSecondCallRejected(
      "SELECT public.record_inventory_movement($1::jsonb) AS id",
      [mv],
    );
  });

  it("RECORD_STOCK_MOVEMENT (wrapper, same movement id): stock moves once", async () => {
    const mv = JSON.stringify({
      id: ID(960),
      shop_id: SHOP_A,
      product_id: P,
      location_id: R_FRONT,
      type: "IN",
      delta: 2,
      reason: "restock",
      device_id: "t",
      user_id: U_A,
    });
    await expectSecondCallRejected(
      "SELECT public.record_stock_movement($1::jsonb) AS id",
      [mv],
    );
  });
  it("runs against the hardened (20261113170000) bodies with their prechecks switched off", async () => {
    // precheck-disabled copies of the 20261113170000 bodies, by design (see beforeAll)
    await assertSyncHardeningLoaded(db, { salesIntegrity: false });
  });

  /** Run process_customer_return as `user`; id or error message. */
  async function returnAs(user: string, payload: unknown) {
    await db.asUser(user);
    try {
      const rows = await db.query<{ id: string }>(
        "SELECT public.process_customer_return($1::jsonb) AS id",
        [JSON.stringify(payload)],
      );
      return { id: rows[0]?.id };
    } catch (e) {
      await db.exec("ROLLBACK").catch(() => undefined);
      return { error: (e as Error).message };
    } finally {
      await db.asAdmin();
    }
  }

  it("PROCESS_CUSTOMER_RETURN (same id, same creator): the claim gate returns the original id and changes nothing", async () => {
    const payload = ret({ id: ID(970), room_id: R_FRONT, quantity: 1 });
    expect(await returnAs(U_A, payload)).toEqual({ id: ID(970) });
    const s1 = await snapshot(db);
    expect(await returnAs(U_A, payload)).toEqual({ id: ID(970) });
    expect(await snapshot(db)).toEqual(s1);
  });

  it("PROCESS_CUSTOMER_RETURN (same idempotency_key, new id, same creator): the claim gate returns the ORIGINAL id", async () => {
    const payload = ret({
      id: ID(971),
      room_id: R_FRONT,
      quantity: 1,
      idempotency_key: "race-ret-key",
    });
    expect(await returnAs(U_A, payload)).toEqual({ id: ID(971) });
    const s1 = await snapshot(db);
    expect(await returnAs(U_A, { ...payload, id: ID(972) })).toEqual({
      id: ID(971),
    });
    expect(await snapshot(db)).toEqual(s1);
  });

  it("PROCESS_CUSTOMER_RETURN (same id, ANOTHER member of the shop): the claim gate raises a Sync conflict with no effect", async () => {
    const payload = ret({ id: ID(973), room_id: R_FRONT, quantity: 1 });
    expect(await returnAs(U_A, payload)).toEqual({ id: ID(973) });
    const s1 = await snapshot(db);
    const r = await returnAs(U_C, payload);
    expect(r.error, JSON.stringify(r)).toMatch(/^Sync conflict: /);
    expect(await snapshot(db)).toEqual(s1);
  });
});
