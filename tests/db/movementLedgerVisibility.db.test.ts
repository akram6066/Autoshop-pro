/**
 * What the client's ledger lookup (src/lib/sync/movementLookup.ts) can and cannot
 * see, and what a REPLAY of a movement does, on the REAL migration definitions.
 *
 * The lookup reads public.inventory_movements as the signed-in user through
 * PostgREST, so it is subject to row-level security. Under that policy an EMPTY
 * answer is ambiguous: the row may not exist, or the caller may not be allowed to
 * see it (not a member of that shop any more, another shop). That is why the
 * client treats an empty / failed read as INCONCLUSIVE and decides an unknown
 * outcome only by replaying the original command, whose answer comes from the
 * server's own idempotency rules (asserted at the bottom).
 *
 * Scope and honesty: this runs the policy / grant statements and the RPC bodies
 * taken verbatim from supabase/migrations on an in-process PostgreSQL 16
 * (PGlite). It is NOT the production database; whether production still carries
 * exactly these policies and grants is NOT verified here. PGlite has one
 * connection, so it cannot show real concurrent commits.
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
  R_FRONT,
  P,
} from "./harness";

const U_C = ID(3); // second member of shop A
const MOVEMENT_ID = ID(9001);
const KEY = "adj_visibility_1";
/** the columns src/lib/sync/movementOutcome.ts LEDGER_COLUMNS selects */
const COLUMNS =
  "id, shop_id, product_id, variant_id, movement_type, quantity, idempotency_key, performed_by";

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

/** The ledger migration's own RLS + privilege statements, verbatim. */
function ledgerAccessSql(): string {
  const src = readMigration(
    "20261008130000_inventory_movements_ledger.sql",
  ).sql.replace(/\r\n/g, "\n");
  const start = src.indexOf(
    "ALTER TABLE public.inventory_movements ENABLE ROW LEVEL SECURITY;",
  );
  const endMarker =
    "GRANT SELECT ON public.inventory_movements TO authenticated;";
  const end = src.indexOf(endMarker, start);
  if (start < 0 || end < 0)
    throw new Error("ledger access statements not found");
  return src.slice(start, end + endMarker.length);
}

let db: TestDb;

/** The lookup's two queries, run as `user`; returns rows, or the error message. */
async function lookup(
  user: string | null,
): Promise<{ byId: unknown[]; byKey: unknown[] } | { error: string }> {
  await db.asUser(user);
  try {
    const byId = await db.query(
      `SELECT ${COLUMNS} FROM public.inventory_movements WHERE id = $1`,
      [MOVEMENT_ID],
    );
    const byKey = await db.query(
      `SELECT ${COLUMNS} FROM public.inventory_movements WHERE shop_id = $1 AND idempotency_key = $2`,
      [SHOP_A, KEY],
    );
    return { byId, byKey };
  } catch (e) {
    await db.exec("ROLLBACK").catch(() => undefined);
    return { error: (e as Error).message };
  } finally {
    await db.asAdmin();
  }
}

const payload = (o: Record<string, unknown> = {}) =>
  JSON.stringify({
    id: MOVEMENT_ID,
    shop_id: SHOP_A,
    product_id: P,
    location_id: R_FRONT,
    movement_type: "ADJUSTMENT_IN",
    quantity: 2,
    idempotency_key: KEY,
    ...o,
  });

async function record(
  user: string,
  p: string,
): Promise<{ id?: string; error?: string }> {
  await db.asUser(user);
  try {
    const rows = await db.query<{ id: string }>(
      "SELECT public.record_inventory_movement($1::jsonb) AS id",
      [p],
    );
    return { id: rows[0]?.id };
  } catch (e) {
    await db.exec("ROLLBACK").catch(() => undefined);
    return { error: (e as Error).message };
  } finally {
    await db.asAdmin();
  }
}

const count = async () =>
  Number(
    (
      await db.one<{ n: number }>(
        "SELECT count(*) AS n FROM public.inventory_movements",
      )
    ).n,
  );
const stock = async () =>
  Number(
    (
      await db.one<{ n: number }>(
        `SELECT quantity AS n FROM public.products WHERE id = '${P}'`,
      )
    ).n,
  );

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
  await db.exec(ledgerAccessSql()); // the deployed ledger policy + grants
  await db.exec(
    `INSERT INTO auth.users VALUES ('${U_C}');
     INSERT INTO public.shop_members VALUES ('${SHOP_A}', '${U_C}', 'staff');`,
  );
  // the movement under test, recorded by U_A through the real RPC
  const r = await record(U_A, payload());
  if (!r.id) throw new Error(`setup movement failed: ${r.error}`);
});
afterAll(async () => db?.close());

describe("what the lookup can see under the ledger's row-level security", () => {
  it("a member of the shop reads the exact row, by id and by (shop, key)", async () => {
    for (const member of [U_A, U_C]) {
      const r = await lookup(member);
      expect("error" in r, JSON.stringify(r)).toBe(false);
      const { byId, byKey } = r as {
        byId: Array<Record<string, unknown>>;
        byKey: unknown[];
      };
      expect(byId).toHaveLength(1);
      expect(byKey).toEqual(byId);
      expect(byId[0]).toMatchObject({
        id: MOVEMENT_ID,
        shop_id: SHOP_A,
        product_id: P,
        idempotency_key: KEY,
        performed_by: U_A,
        quantity: 2,
      });
    }
  });

  it("a member of ANOTHER shop gets an EMPTY answer with no error: the row exists but is invisible (empty is not 'absent')", async () => {
    expect(await count()).toBe(1);
    const r = await lookup(U_B);
    expect(r).toEqual({ byId: [], byKey: [] });
  });

  it("a user removed from the shop gets an EMPTY answer, no error, although the movement exists", async () => {
    await db.asAdmin();
    await db.exec(
      `DELETE FROM public.shop_members WHERE shop_id = '${SHOP_A}' AND user_id = '${U_C}'`,
    );
    try {
      expect(await lookup(U_C)).toEqual({ byId: [], byKey: [] });
    } finally {
      await db.exec(
        `INSERT INTO public.shop_members VALUES ('${SHOP_A}', '${U_C}', 'staff')`,
      );
    }
  });

  it("anon cannot read the ledger at all: the answer is an ERROR, never rows", async () => {
    const r = await lookup(null);
    expect("error" in r).toBe(true);
  });

  it("authenticated users cannot write the ledger directly (only the RPCs do)", async () => {
    await db.asUser(U_A);
    const msg = await db.tryExec(
      `INSERT INTO public.inventory_movements (id, shop_id, product_id, movement_type, quantity, idempotency_key, performed_by)
       VALUES ('${ID(9002)}', '${SHOP_A}', '${P}', 'ADJUSTMENT_IN', 1, 'direct', '${U_A}')`,
    );
    await db.asAdmin();
    expect(msg).toMatch(/permission denied/i);
  });
});

describe("what a REPLAY of the original command does (the evidence discard relies on)", () => {
  it("the same creator replaying the same id + key gets success, and nothing is applied again", async () => {
    const before = { rows: await count(), qty: await stock() };
    const r = await record(U_A, payload());
    expect(r).toEqual({ id: MOVEMENT_ID });
    expect({ rows: await count(), qty: await stock() }).toEqual(before);
  });

  it("the replay is answered even for a user who can no longer SEE the row through RLS (it is decided server-side)", async () => {
    // U_B is not a member of shop A: not authorized, a refusal that proves nothing (unknown), never success
    const r = await record(U_B, payload());
    expect(r.id).toBeUndefined();
    expect(r.error).toMatch(/Not authorized/);
  });

  it("another member of the shop using the same id gets an explicit sync conflict, and nothing changes", async () => {
    const before = { rows: await count(), qty: await stock() };
    const r = await record(U_C, payload());
    expect(r.id).toBeUndefined();
    expect(r.error).toMatch(/Sync conflict/);
    expect({ rows: await count(), qty: await stock() }).toEqual(before);
  });

  it("a replay under a new id but the same key by the same creator returns the ORIGINAL id (applied once)", async () => {
    const before = { rows: await count(), qty: await stock() };
    const r = await record(U_A, payload({ id: ID(9003) }));
    expect(r).toEqual({ id: MOVEMENT_ID });
    expect({ rows: await count(), qty: await stock() }).toEqual(before);
  });
});
