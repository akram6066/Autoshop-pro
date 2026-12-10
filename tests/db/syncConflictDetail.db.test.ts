/**
 * The DATABASE half of the stable conflict code.
 *
 * Every explicit, creator-scoped conflict raised by the sync RPCs carries
 *   SQLSTATE 23505  and  DETAIL = 'sync_conflict'
 * (PostgREST returns the DETAIL as error.details). /api/sync turns that pair
 * into the code "idempotency_conflict" for a recovery command, so the client
 * never has to recognise a conflict by the wording of the message. A RAW
 * unique violation is also 23505 but has NO such DETAIL: it must not be
 * mistaken for a conflict (it can be a harmless same-creator race).
 *
 * Covers the four recoverable RPCs (the recovery path) plus the others that
 * raise the same conflict.
 *
 * The mapping from this pair to the codes is pinned, with the same inputs, in
 * src/test/recoveryClassification.test.ts (the DB test config has no `@/`
 * alias, so the shared module is not imported here).
 *
 * PGlite has ONE connection; real PostgREST error shapes are not exercised.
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
  S_A,
  SI_A,
} from "./harness";

const X = U_A; // the original creator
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
    `INSERT INTO auth.users VALUES ('${Y}');
     INSERT INTO public.shop_members VALUES ('${SHOP_A}', '${Y}', 'owner');`,
  );
});
afterAll(async () => db?.close());

interface Op {
  name: string;
  run: (user: string) => Promise<Outcome>;
}
const ops: Op[] = (() => {
  const saleId = ID(5000);
  const payId = ID(5010);
  const mvId = ID(5020);
  const retId = ID(5030);
  return [
    {
      name: "record_sale",
      run: (u) =>
        as(u, "SELECT public.record_sale($1::jsonb, $2::jsonb) AS id", [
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
              id: ID(5001),
              sale_id: saleId,
              product_id: P,
              room_id: R_FRONT,
              quantity: 1,
              unit_price: 100,
            },
          ]),
        ]),
    },
    {
      name: "record_customer_payment",
      run: (u) =>
        as(u, "SELECT public.record_customer_payment($1::jsonb) AS id", [
          JSON.stringify({
            id: payId,
            shop_id: SHOP_A,
            customer_id: C_A,
            amount: 40,
          }),
        ]),
    },
    {
      name: "record_inventory_movement",
      run: (u) =>
        as(u, "SELECT public.record_inventory_movement($1::jsonb) AS id", [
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
    },
    {
      name: "process_customer_return",
      run: (u) =>
        as(u, "SELECT public.process_customer_return($1::jsonb) AS id", [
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
    },
  ];
})();

describe.each(ops.map((o) => [o.name, o] as const))("%s", (_name, op) => {
  it("another creator's conflict carries SQLSTATE 23505 and DETAIL 'sync_conflict', (which /api/sync maps to idempotency_conflict)", async () => {
    expect((await op.run(X)).error).toBeUndefined(); // X applies it
    const conflict = await op.run(Y); // Y reuses the original ids
    expect(conflict.error, JSON.stringify(conflict)).toBeDefined();
    expect(conflict.error!.code).toBe("23505");
    expect(conflict.error!.detail).toBe("sync_conflict");
    expect(conflict.error!.message).toMatch(/^Sync conflict: /);
  });
});

// ─── the idempotency-KEY conflict paths ───────────────────────────────────────
//
// The id paths are covered above. These run the KEY paths of the recoverable
// RPCs at runtime: the same key reused by ANOTHER creator (or another shop) is
// an explicit conflict (23505 + DETAIL 'sync_conflict'); the same creator
// reusing its own key is an idempotent replay. record_customer_payment has no
// idempotency key (its only identity is the payment id, covered above).

describe("idempotency-KEY conflicts at runtime", () => {
  const CONFLICT = /^Sync conflict: /;
  const expectConflict = (r: Outcome, what: RegExp) => {
    expect(r.error, JSON.stringify(r)).toBeDefined();
    expect(r.error!.code).toBe("23505");
    expect(r.error!.detail).toBe("sync_conflict");
    expect(r.error!.message).toMatch(CONFLICT);
    expect(r.error!.message).toMatch(what);
  };

  describe("record_sale", () => {
    const SALE = "SELECT public.record_sale($1::jsonb, $2::jsonb) AS id";
    const sale = (
      saleId: string,
      key: string,
      shop = SHOP_A,
      product = P,
      room = R_FRONT,
    ) => [
      JSON.stringify({
        id: saleId,
        shop_id: shop,
        total_amount: 10,
        amount_paid: 10,
        payment_method: "cash",
        idempotency_key: key,
      }),
      JSON.stringify([
        {
          id: ID(Number(saleId.slice(-4)) + 1),
          sale_id: saleId,
          product_id: product,
          room_id: room,
          quantity: 1,
          unit_price: 10,
        },
      ]),
    ];

    it("another member using X's key with a NEW sale id is a key conflict; X's own reuse is a replay", async () => {
      const K = "key-sale-1";
      expect(await as(X, SALE, sale(ID(5200), K))).toEqual({ id: ID(5200) });
      expectConflict(await as(Y, SALE, sale(ID(5210), K)), /idempotency key/);
      // X again, new id, same key: the original sale id comes back, nothing new
      expect(await as(X, SALE, sale(ID(5220), K))).toEqual({ id: ID(5200) });
      expect(
        await db.one<{ n: number }>(
          "SELECT count(*)::int AS n FROM public.sales WHERE idempotency_key = 'key-sale-1'",
        ),
      ).toEqual({ n: 1 });
    });

    it("a member of ANOTHER shop using the key is a key conflict too (the key is globally unique)", async () => {
      const K = "key-sale-2";
      expect(await as(X, SALE, sale(ID(5230), K))).toEqual({ id: ID(5230) });
      expectConflict(
        await as(U_B, SALE, sale(ID(5240), K, SHOP_B, P_B, R_B)),
        /idempotency key/,
      );
    });
  });

  describe("record_inventory_movement", () => {
    const MOVE = "SELECT public.record_inventory_movement($1::jsonb) AS id";
    const mv = (
      movId: string,
      key: string,
      shop = SHOP_A,
      product = P,
      room = R_FRONT,
    ) => [
      JSON.stringify({
        id: movId,
        shop_id: shop,
        product_id: product,
        location_id: room,
        movement_type: "ADJUSTMENT_IN",
        quantity: 1,
        idempotency_key: key,
      }),
    ];

    it("another member using X's key with a NEW movement id is a key conflict; X's own reuse is a replay", async () => {
      const K = "key-mv-1";
      expect(await as(X, MOVE, mv(ID(5300), K))).toEqual({ id: ID(5300) });
      expectConflict(await as(Y, MOVE, mv(ID(5310), K)), /idempotency key/);
      expect(await as(X, MOVE, mv(ID(5320), K))).toEqual({ id: ID(5300) });
      expect(
        await db.one<{ n: number }>(
          "SELECT count(*)::int AS n FROM public.inventory_movements WHERE idempotency_key = 'key-mv-1'",
        ),
      ).toEqual({ n: 1 });
    });

    it("a member of ANOTHER shop with the same key is NOT a conflict: the key is unique per shop", async () => {
      const K = "key-mv-2";
      expect(await as(X, MOVE, mv(ID(5330), K))).toEqual({ id: ID(5330) });
      expect(await as(U_B, MOVE, mv(ID(5340), K, SHOP_B, P_B, R_B))).toEqual({
        id: ID(5340),
      });
    });
  });

  describe("process_customer_return", () => {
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

    it("another member using X's key with a NEW return id is a key conflict; X's own reuse is a replay", async () => {
      const K = "key-ret-1";
      expect(await as(X, RETURN, back(ID(5400), K))).toEqual({ id: ID(5400) });
      expectConflict(await as(Y, RETURN, back(ID(5410), K)), /idempotency key/);
      expect(await as(X, RETURN, back(ID(5420), K))).toEqual({ id: ID(5400) });
      expect(
        await db.one<{ n: number }>(
          "SELECT count(*)::int AS n FROM public.customer_returns WHERE idempotency_key = 'key-ret-1'",
        ),
      ).toEqual({ n: 1 });
    });
  });
});

describe("a sale item id used by another sale is an explicit conflict", () => {
  it("an item id reused by a DIFFERENT sale of the same creator is 23505 + DETAIL 'sync_conflict' (which /api/sync maps to idempotency_conflict)", async () => {
    const itemId = ID(5100);
    const sale = (saleId: string) => [
      JSON.stringify({
        id: saleId,
        shop_id: SHOP_A,
        total_amount: 10,
        amount_paid: 10,
        payment_method: "cash",
        idempotency_key: saleId,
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
    const sql = "SELECT public.record_sale($1::jsonb, $2::jsonb) AS id";
    expect((await as(X, sql, sale(ID(5101)))).error).toBeUndefined();
    // a DIFFERENT sale re-using that sale item id: the item's global primary key
    // would fire; record_sale reports it as an explicit conflict instead
    const conflict = await as(X, sql, sale(ID(5102)));
    expect(conflict.error, JSON.stringify(conflict)).toBeDefined();
    expect(conflict.error!.code).toBe("23505");
    expect(conflict.error!.detail).toBe("sync_conflict");
    expect(conflict.error!.message).toMatch(
      /^Sync conflict: this sale item id is already used by another sale\./,
    );
  });
});

describe("every 'Sync conflict:' raise in the migrations carries the marker", () => {
  it.each([
    "20261113170000_scope_sync_idempotency_to_creator.sql",
    "20261113180000_reserve_system_ledger_idempotency_keys.sql",
    "20261117120000_sale_item_id_conflict.sql",
    "20261107190000_room_aware_pos_sales_and_transfer_hardening.sql",
    "20261107140000_customer_returns_and_delete_customer.sql",
  ])("%s", (file) => {
    const sql = readMigration(file).sql;
    const raises = [
      ...sql.matchAll(/RAISE EXCEPTION 'Sync conflict:[^;]*;/g),
    ].map((m) => m[0]);
    expect(raises.length).toBeGreaterThan(0);
    for (const r of raises) {
      expect(r).toContain("USING ERRCODE = '23505', DETAIL = 'sync_conflict';");
    }
  });
});
