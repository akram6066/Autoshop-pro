/**
 * Owner-reviewed recovery: the DATABASE is what stops a duplicate.
 *
 * A recovered operation is re-sent under its ORIGINAL ids by the approving
 * owner. Everything the UI and the local queue do (one Dexie transaction, a
 * deterministic local key, BroadcastChannel) protects one device only; the
 * guarantee that a recovery can never apply an operation twice, or on behalf
 * of a second approver, comes from the creator-scoped idempotency of the four
 * recoverable RPCs (20261113170000):
 *
 *   record_sale, record_customer_payment, record_inventory_movement,
 *   process_customer_return
 *
 * For each of them, with X = the original staff member, Y = the approving
 * owner and Z = a second owner (another device):
 *   * X's operation was already applied  -> Y's recovery is a CONFLICT and
 *     changes nothing (never "success", never applied twice);
 *   * it was not applied                 -> Y's recovery applies it, recorded
 *     under Y (never X: the original actor is not attributed);
 *   * Y repeats it                       -> idempotent, changes nothing;
 *   * Z recovers it afterwards           -> CONFLICT;
 *   * X replays the original afterwards  -> CONFLICT (X can never apply it
 *     after Y did).
 *
 * PGlite has ONE connection: this does not prove two truly concurrent
 * recoveries. Run with: npm run test:db
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  TestDb,
  featureMigrations,
  readMigration,
  syncHardeningMigrations,
  assertSyncHardeningLoaded,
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

/** X: the original staff member (U_A is a staff member of shop A). */
const X = U_A;
/** Y: the approving owner. Z: a second owner. */
const Y = ID(3);
const Z = ID(4);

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

const num = async (sql: string) => Number((await db.one<{ n: number }>(sql)).n);

interface Op {
  name: string;
  /** Run the recoverable RPC as `user` with the operation's ORIGINAL ids. */
  run: (user: string) => Promise<{ id?: string; error?: string }>;
  /** The operation id (what a replay must return). */
  opId: string;
  /** Who the database recorded as the creator, or null if not applied. */
  creator: () => Promise<string | null>;
  /** A snapshot of everything the operation changes. */
  state: () => Promise<unknown>;
}

const one = async (sql: string): Promise<string | null> => {
  const rows = await db.query<{ u: string | null }>(sql);
  return rows[0]?.u ?? null;
};

/** The four operations with ids unique to one scenario (`offset`). */
function operations(offset: number): Op[] {
  const saleId = ID(4000 + offset);
  const sale: Op = {
    name: "record_sale (RECORD_SALE)",
    opId: saleId,
    run: (user) =>
      as(user, "SELECT public.record_sale($1::jsonb, $2::jsonb) AS id", [
        JSON.stringify({
          id: saleId,
          shop_id: SHOP_A,
          total_amount: 100,
          amount_paid: 100,
          payment_method: "cash",
          idempotency_key: saleId,
        }),
        JSON.stringify([
          {
            id: ID(4001 + offset),
            sale_id: saleId,
            product_id: P,
            room_id: R_FRONT,
            quantity: 1,
            unit_price: 100,
          },
        ]),
      ]),
    creator: () =>
      one(`SELECT user_id::text AS u FROM public.sales WHERE id = '${saleId}'`),
    state: async () => ({
      sales: await num("SELECT count(*) AS n FROM public.sales"),
      items: await num("SELECT count(*) AS n FROM public.sale_items"),
      stock: await num(
        `SELECT quantity AS n FROM public.products WHERE id = '${P}'`,
      ),
    }),
  };

  const payId = ID(4010 + offset);
  const payment: Op = {
    name: "record_customer_payment (RECORD_CUSTOMER_PAYMENT)",
    opId: payId,
    run: (user) =>
      as(user, "SELECT public.record_customer_payment($1::jsonb) AS id", [
        JSON.stringify({
          id: payId,
          shop_id: SHOP_A,
          customer_id: C_A,
          amount: 40,
        }),
      ]),
    creator: () =>
      one(
        `SELECT user_id::text AS u FROM public.customer_payments WHERE id = '${payId}'`,
      ),
    state: async () => ({
      payments: await num("SELECT count(*) AS n FROM public.customer_payments"),
      balance: await num(
        `SELECT balance AS n FROM public.customers WHERE id = '${C_A}'`,
      ),
    }),
  };

  const mvId = ID(4020 + offset);
  const movement: Op = {
    name: "record_inventory_movement (RECORD_INVENTORY_MOVEMENT)",
    opId: mvId,
    run: (user) =>
      as(user, "SELECT public.record_inventory_movement($1::jsonb) AS id", [
        JSON.stringify({
          id: mvId,
          shop_id: SHOP_A,
          product_id: P,
          location_id: R_FRONT,
          movement_type: "ADJUSTMENT_IN",
          quantity: 3,
          idempotency_key: mvId,
        }),
      ]),
    creator: () =>
      one(
        `SELECT performed_by::text AS u FROM public.inventory_movements WHERE id = '${mvId}'`,
      ),
    state: async () => ({
      ledger: await num("SELECT count(*) AS n FROM public.inventory_movements"),
      stock: await num(
        `SELECT quantity AS n FROM public.products WHERE id = '${P}'`,
      ),
    }),
  };

  const retId = ID(4030 + offset);
  const sendBack: Op = {
    name: "process_customer_return (PROCESS_CUSTOMER_RETURN)",
    opId: retId,
    run: (user) =>
      as(user, "SELECT public.process_customer_return($1::jsonb) AS id", [
        JSON.stringify(
          ret({
            id: retId,
            sale_id: S_A,
            sale_item_id: SI_A,
            quantity: 1,
            idempotency_key: retId,
          }),
        ),
      ]),
    creator: () =>
      one(
        `SELECT user_id::text AS u FROM public.customer_returns WHERE id = '${retId}'`,
      ),
    state: async () => ({
      returns: await num("SELECT count(*) AS n FROM public.customer_returns"),
      stock: await num(
        `SELECT quantity AS n FROM public.products WHERE id = '${P}'`,
      ),
      returned: await num(
        `SELECT returned_quantity AS n FROM public.sale_items WHERE id = '${SI_A}'`,
      ),
    }),
  };
  return [sale, payment, movement, sendBack];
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
    `INSERT INTO auth.users VALUES ('${Y}'), ('${Z}');
     INSERT INTO public.shop_members VALUES
       ('${SHOP_A}', '${Y}', 'owner'),
       ('${SHOP_A}', '${Z}', 'owner');`,
  );
});
afterAll(async () => db?.close());

const CONFLICT = /^Sync conflict: /;

describe.each(operations(0).map((o) => o.name))("%s", (name) => {
  const pick = (offset: number) =>
    operations(offset).find((o) => o.name === name)!;

  it("already applied by the original staff member: the owner's recovery is a CONFLICT, changes nothing and never re-attributes", async () => {
    const op = pick(0);
    // X applied it (the response was lost, so it stayed in the queue)
    expect(await op.run(X)).toEqual({ id: op.opId });
    expect(await op.creator()).toBe(X);
    const after = await op.state();

    const recovered = await op.run(Y);
    expect(recovered.error, JSON.stringify(recovered)).toMatch(CONFLICT);
    expect(await op.state()).toEqual(after);
    expect(await op.creator()).toBe(X);
  });

  it("not applied before: the owner's recovery applies it under the OWNER, a repeat is idempotent, a second owner and the original staff member then get a CONFLICT", async () => {
    const op = pick(100);
    expect(await op.creator()).toBeNull();

    // Y recovers it under the ORIGINAL ids
    expect(await op.run(Y)).toEqual({ id: op.opId });
    expect(await op.creator()).toBe(Y); // the owner, never the original actor X
    expect(await op.creator()).not.toBe(X);
    const applied = await op.state();

    // Y repeats it (lost response / reconnect): idempotent, nothing changes
    expect(await op.run(Y)).toEqual({ id: op.opId });
    expect(await op.state()).toEqual(applied);

    // Z, a second owner on another device, recovers the same operation
    const second = await op.run(Z);
    expect(second.error, JSON.stringify(second)).toMatch(CONFLICT);

    // the original staff member's own queue can never apply it afterwards
    const original = await op.run(X);
    expect(original.error, JSON.stringify(original)).toMatch(CONFLICT);

    expect(await op.state()).toEqual(applied);
    expect(await op.creator()).toBe(Y);
  });

  it("the first of two approvers wins, the second is refused: whichever owner reaches the server first", async () => {
    const op = pick(200);
    expect(await op.run(Z)).toEqual({ id: op.opId });
    const applied = await op.state();
    const lost = await op.run(Y);
    expect(lost.error, JSON.stringify(lost)).toMatch(CONFLICT);
    expect(await op.state()).toEqual(applied);
    expect(await op.creator()).toBe(Z);
  });
});
