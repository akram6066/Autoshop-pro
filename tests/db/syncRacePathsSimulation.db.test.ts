/**
 * What a request sees when it gets PAST the idempotency pre-checks: a
 * single-connection SIMULATION of a lost race. NOT a concurrency test.
 *
 * In production two identical requests can both pass the pre-checks before
 * either commits (the pre-checks only see committed rows). The loser then
 * collides on the database's own constraints. PGlite has ONE connection, so a
 * real race cannot be run here. As in syncReplayIdempotency.db.test.ts, the
 * simulation loads each RPC from 20261113170000 with its pre-checks switched
 * off (exactly the state a racing request is in), applies the operation once,
 * and then sends the second request. This documents what the second request
 * would see; it does NOT prove how real concurrent transactions order, wait or
 * time out (that needs real concurrent Postgres).
 *
 * What it shows, per recoverable RPC:
 *   process_customer_return  the claim INSERT ... ON CONFLICT DO NOTHING is
 *                            lost; ANOTHER creator gets the explicit conflict
 *                            (23505 + DETAIL 'sync_conflict', the lost-claim
 *                            path), the SAME creator gets the original id back;
 *   record_sale / record_customer_payment / record_inventory_movement
 *                            a plain INSERT fails with a RAW unique violation
 *                            (23505 WITHOUT that DETAIL). /api/sync classifies
 *                            it duplicate_key (blocked, re-approval needs the
 *                            cause-fixed confirmation), not as the terminal
 *                            idempotency_conflict, because a raw violation can
 *                            also be a harmless same-creator race. On the next
 *                            attempt the pre-checks see the committed row and
 *                            raise the explicit conflict (or replay).
 * In every case the loser changes nothing.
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
  SYNC_HARDENING_MIGRATIONS,
  ret,
  ID,
  U_A,
  SHOP_A,
  R_FRONT,
  P,
  C_A,
  S_A,
  SI_A,
} from "./harness";

const X = U_A; // original creator
const Y = ID(3); // another member of shop A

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

/** A function definition, verbatim, from `header` to the end of its body. */
function extractFnBody(file: string, header: string): string {
  const src = readMigration(file).sql.replace(/\r\n/g, "\n");
  const start = src.indexOf(header);
  const open = src.indexOf("$$", start);
  const close = src.indexOf("$$", open + 2);
  const end = src.indexOf(";", close);
  if (start < 0 || open < 0 || close < 0 || end < 0) {
    throw new Error(`${header} not found in ${file}`);
  }
  return src.slice(start, end + 1);
}

/** Switch off one pre-check: `needle` must occur exactly once. */
function disable(sql: string, needle: string, replacement: string): string {
  const count = sql.split(needle).length - 1;
  if (count !== 1) {
    throw new Error(`pre-check not found exactly once (${count}): ${needle}`);
  }
  return sql.replace(needle, replacement);
}
/** disable() for an `IF FOUND THEN` pre-check: same text, never taken. */
const off = (sql: string, needle: string) =>
  disable(sql, needle, needle.replace("IF FOUND THEN", "IF false THEN"));

const HARDENED_SOURCE = SYNC_HARDENING_MIGRATIONS.find((m) =>
  m.startsWith("20261113170000"),
)!;

let db: TestDb;

interface Failure {
  code?: string;
  detail?: string | null;
  message: string;
}
type Outcome = { id?: string; error?: Failure };

async function as(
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
    const err = e as { code?: string; detail?: string | null; message: string };
    return {
      error: { code: err.code, detail: err.detail, message: err.message },
    };
  } finally {
    await db.asAdmin();
  }
}

const num = async (sql: string) => Number((await db.one<{ n: number }>(sql)).n);

beforeAll(async () => {
  db = await TestDb.create(featureMigrations());
  await db.asAdmin();
  await db.exec(SCHEMA_FOR_SYNC_RPCS);
  for (const m of syncHardeningMigrations()) await db.exec(m.sql);
  await db.exec(
    `INSERT INTO auth.users VALUES ('${Y}');
     INSERT INTO public.shop_members VALUES ('${SHOP_A}', '${Y}', 'owner');`,
  );

  // ── the same RPCs with their pre-checks switched off (a racing request) ──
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

  let mv = extractFnBody(
    HARDENED_SOURCE,
    "CREATE OR REPLACE FUNCTION public.record_inventory_movement(",
  );
  mv = off(
    mv,
    "  IF FOUND THEN\n    IF v_existing_shop = v_shop_id AND v_existing_user = v_user THEN\n      RETURN v_movement_id;",
  );
  mv = off(
    mv,
    "    IF FOUND THEN\n      IF v_existing_user = v_user THEN\n        RETURN v_movement_id;",
  );
  await db.exec(mv);

  let back = extractFnBody(
    HARDENED_SOURCE,
    "CREATE OR REPLACE FUNCTION public.process_customer_return(",
  );
  back = disable(
    back,
    "WHERE id = v_return_id\n       AND (shop_id IS DISTINCT FROM v_shop_id OR user_id IS DISTINCT FROM v_user_id)",
    "WHERE false",
  );
  back = disable(
    back,
    "     WHERE shop_id = v_shop_id\n       AND idempotency_key = v_idempotency_key\n       AND user_id IS DISTINCT FROM v_user_id",
    "     WHERE false",
  );
  back = off(
    back,
    "   WHERE id = v_return_id AND shop_id = v_shop_id AND user_id = v_user_id;\n  IF FOUND THEN",
  );
  back = off(
    back,
    "       AND user_id = v_user_id\n     LIMIT 1;\n    IF FOUND THEN",
  );
  back = off(
    back,
    "          AND idempotency_key = v_idempotency_key))\n   LIMIT 1;\n  IF FOUND THEN",
  );
  await db.exec(back);

  // The switched-off bodies are the hardened ones, never older definitions.
  // These suites deliberately install precheck-disabled copies of the
  // 20261113170000 bodies (a racing request), so the 20261125100000
  // validation is not what they exercise (see salesFinancialIntegrity.db.test.ts).
  await assertSyncHardeningLoaded(db, { salesIntegrity: false });
});
afterAll(async () => db?.close());

const RAW = /duplicate key value violates unique constraint/;
const expectRaw = (r: Outcome) => {
  expect(r.error, JSON.stringify(r)).toBeDefined();
  expect(r.error!.code).toBe("23505");
  expect(r.error!.detail ?? "").not.toBe("sync_conflict");
  expect(r.error!.message).toMatch(RAW);
  expect(r.error!.message).not.toMatch(/^Sync conflict: /);
};

// ─── process_customer_return: the lost-claim path ─────────────────────────────

describe("process_customer_return past its pre-checks (the claim is lost)", () => {
  const RETURN = "SELECT public.process_customer_return($1::jsonb) AS id";
  const back = (retId: string, key: string) => [
    JSON.stringify(
      ret({
        id: retId,
        sale_id: S_A,
        sale_item_id: SI_A,
        quantity: 1,
        idempotency_key: key,
      }),
    ),
  ];
  const state = async () => ({
    returns: await num("SELECT count(*) AS n FROM public.customer_returns"),
    returned: await num(
      `SELECT returned_quantity AS n FROM public.sale_items WHERE id = '${SI_A}'`,
    ),
    stock: await num(
      `SELECT quantity AS n FROM public.products WHERE id = '${P}'`,
    ),
  });
  const LOST_CLAIM =
    /^Sync conflict: this return id or idempotency key is already used by another shop or user/;

  it("ANOTHER creator reusing the return id gets the explicit conflict (23505 + DETAIL 'sync_conflict') and changes nothing", async () => {
    expect(await as(X, RETURN, back(ID(6000), "race-ret-1"))).toEqual({
      id: ID(6000),
    });
    const applied = await state();

    const loser = await as(Y, RETURN, back(ID(6000), "race-ret-1b"));
    expect(loser.error, JSON.stringify(loser)).toBeDefined();
    expect(loser.error!.code).toBe("23505");
    expect(loser.error!.detail).toBe("sync_conflict");
    expect(loser.error!.message).toMatch(LOST_CLAIM);
    expect(await state()).toEqual(applied);
  });

  it("ANOTHER creator reusing only the idempotency KEY (new return id) loses the claim the same way", async () => {
    expect(await as(X, RETURN, back(ID(6010), "race-ret-2"))).toEqual({
      id: ID(6010),
    });
    const applied = await state();

    const loser = await as(Y, RETURN, back(ID(6011), "race-ret-2"));
    expect(loser.error, JSON.stringify(loser)).toBeDefined();
    expect(loser.error!.code).toBe("23505");
    expect(loser.error!.detail).toBe("sync_conflict");
    expect(loser.error!.message).toMatch(LOST_CLAIM);
    expect(await state()).toEqual(applied);
  });

  it("the SAME creator racing its own request gets the ORIGINAL id back with no effect (not a conflict)", async () => {
    expect(await as(X, RETURN, back(ID(6020), "race-ret-3"))).toEqual({
      id: ID(6020),
    });
    const applied = await state();
    expect(await as(X, RETURN, back(ID(6020), "race-ret-3"))).toEqual({
      id: ID(6020),
    });
    expect(await state()).toEqual(applied);
  });
});

// ─── plain INSERTs: a RAW unique violation, not the explicit conflict ─────────

describe("record_sale / record_customer_payment / record_inventory_movement past their pre-checks", () => {
  it("record_sale: the loser hits sales_pkey (RAW 23505, no DETAIL) and changes nothing", async () => {
    const SALE = "SELECT public.record_sale($1::jsonb, $2::jsonb) AS id";
    const sale = (saleId: string, itemId: string, key: string) => [
      JSON.stringify({
        id: saleId,
        shop_id: SHOP_A,
        total_amount: 10,
        amount_paid: 10,
        payment_method: "cash",
        idempotency_key: key,
      }),
      JSON.stringify([
        {
          id: itemId,
          sale_id: saleId,
          product_id: P,
          room_id: R_FRONT,
          quantity: 1,
          unit_price: 10,
        },
      ]),
    ];
    expect(await as(X, SALE, sale(ID(6100), ID(6101), "race-sale-1"))).toEqual({
      id: ID(6100),
    });
    const before = {
      sales: await num("SELECT count(*) AS n FROM public.sales"),
      stock: await num(
        `SELECT quantity AS n FROM public.products WHERE id = '${P}'`,
      ),
    };
    expectRaw(await as(Y, SALE, sale(ID(6100), ID(6102), "race-sale-1b")));
    expect({
      sales: await num("SELECT count(*) AS n FROM public.sales"),
      stock: await num(
        `SELECT quantity AS n FROM public.products WHERE id = '${P}'`,
      ),
    }).toEqual(before);
  });

  it("record_sale: reusing only the idempotency key hits the key's unique constraint (RAW 23505)", async () => {
    const SALE = "SELECT public.record_sale($1::jsonb, $2::jsonb) AS id";
    const sale = (saleId: string, itemId: string, key: string) => [
      JSON.stringify({
        id: saleId,
        shop_id: SHOP_A,
        total_amount: 10,
        amount_paid: 10,
        payment_method: "cash",
        idempotency_key: key,
      }),
      JSON.stringify([
        {
          id: itemId,
          sale_id: saleId,
          product_id: P,
          room_id: R_FRONT,
          quantity: 1,
          unit_price: 10,
        },
      ]),
    ];
    expect(await as(X, SALE, sale(ID(6110), ID(6111), "race-sale-2"))).toEqual({
      id: ID(6110),
    });
    expectRaw(await as(Y, SALE, sale(ID(6112), ID(6113), "race-sale-2")));
  });

  it("record_customer_payment: the loser hits customer_payments_pkey (RAW 23505) and the balance moves once", async () => {
    const PAY = "SELECT public.record_customer_payment($1::jsonb) AS id";
    const pay = [
      JSON.stringify({
        id: ID(6200),
        shop_id: SHOP_A,
        customer_id: C_A,
        amount: 40,
      }),
    ];
    expect(await as(X, PAY, pay)).toEqual({ id: ID(6200) });
    const balance = await num(
      `SELECT balance AS n FROM public.customers WHERE id = '${C_A}'`,
    );
    expectRaw(await as(Y, PAY, pay));
    expect(
      await num(
        `SELECT balance AS n FROM public.customers WHERE id = '${C_A}'`,
      ),
    ).toBe(balance);
  });

  it("record_inventory_movement: the loser (same id, or same key) hits the ledger's unique constraint (RAW 23505); stock moves once", async () => {
    const MOVE = "SELECT public.record_inventory_movement($1::jsonb) AS id";
    const mv = (movId: string, key: string) => [
      JSON.stringify({
        id: movId,
        shop_id: SHOP_A,
        product_id: P,
        location_id: R_FRONT,
        movement_type: "ADJUSTMENT_IN",
        quantity: 1,
        idempotency_key: key,
      }),
    ];
    expect(await as(X, MOVE, mv(ID(6300), "race-mv-1"))).toEqual({
      id: ID(6300),
    });
    const stock = await num(
      `SELECT quantity AS n FROM public.products WHERE id = '${P}'`,
    );
    expectRaw(await as(Y, MOVE, mv(ID(6300), "race-mv-1b"))); // same id
    expectRaw(await as(Y, MOVE, mv(ID(6301), "race-mv-1"))); // same key, new id
    expect(
      await num(`SELECT quantity AS n FROM public.products WHERE id = '${P}'`),
    ).toBe(stock);
  });
});
