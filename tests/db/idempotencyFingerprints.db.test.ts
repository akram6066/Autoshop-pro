/**
 * 20261205100000_idempotency_payload_fingerprints.sql on PostgreSQL 16 (PGlite): the upgrade path.
 *
 * Rows are created FIRST, under the previous function bodies (so they are genuine legacy rows with
 * a NULL payload_hash); then the migration is applied; then:
 *   - the legacy rows replay with ANY payload, exactly as before (record_sale,
 *     record_customer_payment, process_customer_return, record_inventory_movement);
 *   - new rows get a v1 fingerprint; the same request replays; a different request under the
 *     same id is 23505 / idempotency_mismatch and applies nothing;
 *   - another user is still the sync conflict; the helpers are not executable by client roles.
 *
 * Limits: PGlite is one connection, so the concurrent races are NOT tested here; they are tested
 * with real separate sessions in tests/docker/*.docker.test.ts (npm run test:docker).
 *
 * Run with: npm run test:db
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ID, P, R_BACK, SHOP_A, TestDb, U_A, U_B } from "./harness";
import { chainSql, fullChainDb } from "./fullChain";
import { seedUsers } from "./roleHelpers";

const NEW = "20261205100000_idempotency_payload_fingerprints.sql";
const U_C = ID(3);
const CUST = ID(4400);

let db: TestDb;
let n = 7000;
const nid = () => ID(n++);

type Res = { v?: string; error?: string; code?: string; detail?: string };
async function call(
  user: string | null,
  sql: string,
  ...args: unknown[]
): Promise<Res> {
  await db.asUser(user);
  try {
    const rows = await db.query<{ v: string }>(
      sql,
      args.map((a) => JSON.stringify(a)),
    );
    return { v: rows[0]?.v };
  } catch (e) {
    await db.exec("ROLLBACK").catch(() => undefined);
    const err = e as Error & { code?: string; detail?: string };
    return { error: err.message, code: err.code, detail: err.detail };
  } finally {
    await db.asAdmin();
  }
}
const sale = (u: string | null, s: object, items: object[]) =>
  call(u, "SELECT public.record_sale($1::jsonb, $2::jsonb) AS v", s, items);
const payment = (u: string | null, p: object) =>
  call(u, "SELECT public.record_customer_payment($1::jsonb) AS v", p);
const ret = (u: string | null, r: object) =>
  call(u, "SELECT public.process_customer_return($1::jsonb) AS v", r);
const move = (u: string | null, m: object) =>
  call(u, "SELECT public.record_inventory_movement($1::jsonb) AS v", m);

const num = async (q: string) => Number((await db.one<{ n: number }>(q)).n);
const stock = () =>
  num(`SELECT quantity AS n FROM public.products WHERE id = '${P}'`);
const balance = () =>
  num(`SELECT balance AS n FROM public.customers WHERE id = '${CUST}'`);
const hash = async (table: string, rowId: string) =>
  (
    await db.one<{ h: string | null }>(
      `SELECT payload_hash AS h FROM public.${table} WHERE id = '${rowId}'`,
    )
  ).h;

const mkSale = (o: Record<string, unknown> = {}) => ({
  id: nid(),
  shop_id: SHOP_A,
  total_amount: 200,
  amount_paid: 200,
  payment_method: "cash",
  ...o,
});
const items = (sid: string, itemId = nid()) => [
  {
    id: itemId,
    sale_id: sid,
    product_id: P,
    room_id: R_BACK,
    quantity: 2,
    unit_price: 100,
  },
];
const mkPay = (o: Record<string, unknown> = {}) => ({
  id: nid(),
  shop_id: SHOP_A,
  customer_id: CUST,
  amount: 500,
  note: "n",
  ...o,
});
const mkMove = (o: Record<string, unknown> = {}) => {
  const id = (o.id as string) ?? nid();
  return {
    id,
    shop_id: SHOP_A,
    product_id: P,
    location_id: R_BACK,
    movement_type: "RESTOCK",
    quantity: 5,
    idempotency_key: `adj_${id}`,
    ...o,
  };
};

// legacy rows, made before the migration
let LEG_SALE: ReturnType<typeof mkSale>;
let LEG_PAY: ReturnType<typeof mkPay>;
let LEG_MOVE: ReturnType<typeof mkMove>;
let LEG_RET: Record<string, unknown>;
let RET_SALE_ITEM: string;
let RET_SALE: string;

beforeAll(async () => {
  // The whole chain up to (not including) the migration under test: the previous function bodies.
  db = await fullChainDb({ before: NEW });
  await seedUsers(db, [
    [U_A, "a@t.test"],
    [U_B, "b@t.test"],
    [U_C, "c@t.test"],
  ]);
  await db.exec(
    `INSERT INTO public.shops (id, name) VALUES ('${SHOP_A}', 'A');
     INSERT INTO public.shop_members (shop_id, user_id, role) VALUES ('${SHOP_A}', '${U_A}', 'owner'), ('${SHOP_A}', '${U_C}', 'owner');
     INSERT INTO public.rooms (id, shop_id, name) VALUES ('${R_BACK}', '${SHOP_A}', 'Back');
     INSERT INTO public.products (id, shop_id, room_id, name, sku, category, quantity, price) VALUES ('${P}', '${SHOP_A}', '${R_BACK}', 'Tyre', 'SKU', 'T', 1000, 100);
     INSERT INTO public.inventory_levels (shop_id, room_id, product_id, quantity) VALUES ('${SHOP_A}', '${R_BACK}', '${P}', 1000) ON CONFLICT DO NOTHING;
     INSERT INTO public.customers (id, shop_id, name) VALUES ('${CUST}', '${SHOP_A}', 'Cust');`,
  );

  LEG_SALE = mkSale();
  expect((await sale(U_A, LEG_SALE, items(LEG_SALE.id))).error).toBeUndefined();
  LEG_PAY = mkPay();
  expect((await payment(U_A, LEG_PAY)).error).toBeUndefined();
  LEG_MOVE = mkMove();
  expect((await move(U_A, LEG_MOVE)).error).toBeUndefined();
  // a sale to return from, and a return recorded under the old body
  RET_SALE = nid();
  RET_SALE_ITEM = nid();
  const rs = mkSale({ id: RET_SALE, total_amount: 1000, amount_paid: 1000 });
  expect(
    (
      await sale(U_A, rs, [
        {
          id: RET_SALE_ITEM,
          sale_id: RET_SALE,
          product_id: P,
          room_id: R_BACK,
          quantity: 10,
          unit_price: 100,
        },
      ])
    ).error,
  ).toBeUndefined();
  LEG_RET = {
    id: nid(),
    shop_id: SHOP_A,
    sale_id: RET_SALE,
    sale_item_id: RET_SALE_ITEM,
    product_id: P,
    room_id: R_BACK,
    quantity: 2,
    refund_amount: 200,
    refund_method: "cash",
  };
  expect((await ret(U_A, LEG_RET)).error).toBeUndefined();

  await db.exec(chainSql(NEW));
}, 300_000);
afterAll(async () => db?.close());

describe("the migration on top of existing data", () => {
  it("adds the nullable column to the four tables and leaves every existing row NULL", async () => {
    for (const [t, id] of [
      ["sales", LEG_SALE.id],
      ["customer_payments", LEG_PAY.id],
      ["inventory_movements", LEG_MOVE.id],
      ["customer_returns", LEG_RET.id as string],
    ] as const) {
      expect(await hash(t, id), t).toBeNull();
    }
    const cols = await db.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.columns WHERE table_schema='public' AND column_name='payload_hash' AND data_type='text' AND is_nullable='YES' ORDER BY 1`,
    );
    expect(cols.map((c) => c.table_name)).toEqual(
      expect.arrayContaining([
        "sales",
        "inventory_movements",
        "customer_payments",
        "customer_returns",
      ]),
    );
  });

  it("is idempotent (a second run changes nothing) and the helpers are internal", async () => {
    await db.exec(chainSql(NEW));
    for (const fn of [
      "_idem_num(text)",
      "_idem_int(text)",
      "_idem_int8(text)",
      "_idem_uuid(text,text)",
      "_idem_hash(jsonb)",
      "_sale_payload_hash(jsonb,jsonb)",
      "_movement_payload_hash(jsonb)",
      "_payment_payload_hash(jsonb)",
      "_return_payload_hash(jsonb)",
    ]) {
      for (const role of ["anon", "authenticated", "service_role"]) {
        const r = await db.one<{ ok: boolean }>(
          `SELECT has_function_privilege('${role}', 'public.${fn}', 'EXECUTE') AS ok`,
        );
        expect(r.ok, `${role} ${fn}`).toBe(false);
      }
    }
  });

  it("the four RPCs keep signature, SECURITY DEFINER and grants", async () => {
    for (const sig of [
      "record_sale(jsonb, jsonb)",
      "record_customer_payment(jsonb)",
      "process_customer_return(jsonb)",
      "record_inventory_movement(jsonb)",
    ]) {
      const r = await db.one<{
        definer: boolean;
        auth: boolean;
        anon: boolean;
      }>(
        `SELECT p.prosecdef AS definer, has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth, has_function_privilege('anon', p.oid, 'EXECUTE') AS anon
           FROM pg_proc p WHERE p.oid = 'public.${sig}'::regprocedure`,
      );
      expect(r, sig).toEqual({ definer: true, auth: true, anon: false });
    }
  });
});

describe("LEGACY rows (NULL hash) replay with ANY payload, exactly as before", () => {
  it("record_sale", async () => {
    const s0 = await stock();
    const r = await sale(
      U_A,
      { ...LEG_SALE, total_amount: 9999, amount_paid: 9999 },
      items(LEG_SALE.id),
    );
    expect(r, JSON.stringify(r)).toEqual({ v: LEG_SALE.id });
    expect(await stock()).toBe(s0);
  });
  it("record_customer_payment", async () => {
    const b0 = await balance();
    expect(await payment(U_A, { ...LEG_PAY, amount: 12345 })).toEqual({
      v: LEG_PAY.id,
    });
    expect(await balance()).toBe(b0);
  });
  it("process_customer_return", async () => {
    const s0 = await stock();
    expect(
      await ret(U_A, { ...LEG_RET, quantity: 5, refund_amount: 500 }),
    ).toEqual({ v: LEG_RET.id });
    expect(await stock()).toBe(s0);
  });
  it("record_inventory_movement (including a different type and the negative payload of Stage 3)", async () => {
    const s0 = await stock();
    for (const o of [
      { quantity: 99 },
      { movement_type: "LOSS" },
      { quantity: -5 },
    ]) {
      expect(await move(U_A, { ...LEG_MOVE, ...o }), JSON.stringify(o)).toEqual(
        { v: LEG_MOVE.id },
      );
    }
    expect(await stock()).toBe(s0);
  });
  it("and the legacy rows stay NULL (a replay never writes a hash)", async () => {
    expect(await hash("sales", LEG_SALE.id)).toBeNull();
    expect(await hash("inventory_movements", LEG_MOVE.id)).toBeNull();
  });
});

describe("NEW rows carry a v1 fingerprint; the same request replays, a different one is a mismatch", () => {
  const V1 = /^v1:[0-9a-f]{64}$/;

  it("record_sale", async () => {
    const s = mkSale();
    const it = items(s.id);
    expect(await sale(U_A, s, it)).toEqual({ v: s.id });
    expect(await hash("sales", s.id)).toMatch(V1);
    const s0 = await stock();
    expect(
      await sale(
        U_A,
        {
          ...s,
          idempotency_key: nid(),
          created_at: "2026-12-01T00:00:00Z",
          user_id: U_B,
        },
        it,
      ),
    ).toEqual({ v: s.id });
    const bad = await sale(U_A, { ...s, total_amount: 300, amount_paid: 300 }, [
      { ...it[0], quantity: 3 },
    ]);
    expect(bad.code).toBe("23505");
    expect(bad.detail).toBe("idempotency_mismatch");
    expect(bad.error).toMatch(
      /^Idempotency conflict: this sale was already recorded with different details/,
    );
    expect(await stock()).toBe(s0);
  });

  it("record_customer_payment", async () => {
    const p = mkPay();
    expect(await payment(U_A, p)).toEqual({ v: p.id });
    expect(await hash("customer_payments", p.id)).toMatch(V1);
    const b0 = await balance();
    expect(
      await payment(U_A, {
        ...p,
        amount: "500.00",
        created_at: "2026-12-01T00:00:00Z",
      }),
    ).toEqual({ v: p.id });
    const bad = await payment(U_A, { ...p, amount: 501 });
    expect(bad.code).toBe("23505");
    expect(bad.detail).toBe("idempotency_mismatch");
    expect(await balance()).toBe(b0);
  });

  it("process_customer_return", async () => {
    const r = { ...LEG_RET, id: nid(), quantity: 1, refund_amount: 100 };
    expect(await ret(U_A, r)).toEqual({ v: r.id });
    expect(await hash("customer_returns", r.id as string)).toMatch(V1);
    const s0 = await stock();
    expect(
      await ret(U_A, { ...r, device_id: "d", idempotency_key: nid() }),
    ).toEqual({ v: r.id });
    const bad = await ret(U_A, { ...r, quantity: 2, refund_amount: 200 });
    expect(bad.code).toBe("23505");
    expect(bad.detail).toBe("idempotency_mismatch");
    expect(await stock()).toBe(s0);
  });

  it("record_inventory_movement", async () => {
    const m = mkMove();
    expect(await move(U_A, m)).toEqual({ v: m.id });
    expect(await hash("inventory_movements", m.id)).toMatch(V1);
    const s0 = await stock();
    expect(
      await move(U_A, {
        ...m,
        movement_type: "restock",
        quantity: "5",
        metadata: { reference_note: "x" },
        created_at: "2026-12-01T00:00:00Z",
      }),
    ).toEqual({ v: m.id });
    for (const o of [
      { quantity: 6 },
      { movement_type: "LOSS" },
      { quantity: -5 },
    ]) {
      const bad = await move(U_A, { ...m, ...o });
      expect(bad.code, JSON.stringify(o)).toBe("23505");
      expect(bad.detail).toBe("idempotency_mismatch");
    }
    expect(await stock()).toBe(s0);
  });
});

describe("other users and unchanged rules", () => {
  it("another member reusing a NEW id is still the sync conflict (all four)", async () => {
    const s = mkSale();
    await sale(U_A, s, items(s.id));
    const p = mkPay();
    await payment(U_A, p);
    const m = mkMove();
    await move(U_A, m);
    const r = { ...LEG_RET, id: nid(), quantity: 1, refund_amount: 100 };
    await ret(U_A, r);
    for (const res of [
      await sale(U_C, s, items(s.id)),
      await payment(U_C, p),
      await move(U_C, m),
      await ret(U_C, r),
    ]) {
      expect(res.code).toBe("23505");
      expect(res.detail).toBe("sync_conflict");
      expect(res.error).toMatch(/^Sync conflict:/);
    }
  });

  it("a malformed payload under an existing hashed id is a mismatch (it can never equal a stored fingerprint)", async () => {
    const m = mkMove();
    await move(U_A, m);
    const bad = await move(U_A, { ...m, location_id: "not-a-uuid" });
    expect(bad.error).toBeDefined(); // refused (the function's own cast), never a success
    expect(bad.error).not.toBeNull();
  });

  it("fingerprints exclude transport only: the helper agrees for online and offline shapes", async () => {
    const online = {
      id: ID(1),
      shop_id: SHOP_A,
      total_amount: 250,
      delivery_fee: 50,
      payment_method: "cash",
      amount_paid: 250,
      invoice_number: "INV-1",
    };
    const it = [
      {
        id: ID(2),
        sale_id: ID(1),
        product_id: P,
        quantity: 2,
        unit_price: 100,
      },
      { id: ID(3), sale_id: ID(1), product_id: P, quantity: 1, unit_price: 50 },
    ];
    const h = async (s: object, i: object[]) =>
      (
        await db.one<{ h: string }>(
          "SELECT public._sale_payload_hash($1::jsonb, $2::jsonb) AS h",
          [JSON.stringify(s), JSON.stringify(i)],
        )
      ).h;
    const base = await h(online, it);
    expect(
      await h(
        {
          ...online,
          idempotency_key: ID(9),
          user_id: U_B,
          device_id: "d",
          created_at: "2030-01-01T00:00:00Z",
          synced: true,
        },
        it,
      ),
    ).toBe(base);
    expect(
      await h(
        { ...online, total_amount: "250.00", delivery_fee: 50.0 },
        [...it]
          .reverse()
          .map((x) => ({
            ...x,
            quantity: String((x as { quantity: number }).quantity),
          })),
      ),
    ).toBe(base);
    expect(await h({ ...online, total_amount: 251 }, it)).not.toBe(base);
  });
});
