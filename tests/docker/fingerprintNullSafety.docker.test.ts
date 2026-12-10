/**
 * NULL-fingerprint safety of 20261205100000 (PostgreSQL 17, the real RPCs).
 *
 * A row whose payload_hash is NULL is a LEGACY row: it replays with any payload. So two things
 * must never happen:
 *   (1) a NEW request is recorded with a NULL fingerprint (it would become a legacy row at once);
 *   (2) a request whose own fingerprint is NULL / unreadable replays against a row that HAS one.
 *
 * Part A (fuzz, clean database): malformed payloads of every kind are thrown at the four RPCs;
 *   each is either refused or recorded WITH a fingerprint, and no row ever has a NULL one.
 * Part B (guard, scratch database): each helper is wrapped to return NULL for a marker key, which
 *   the RPC itself ignores, so the RPC accepts a payload it cannot fingerprint. That is the only
 *   way to reach the guard (no real payload does). Proved per RPC:
 *     - a NEW request with a NULL fingerprint is refused by the guard, nothing is written;
 *     - the same request replayed against a FINGERPRINTED row is an idempotency mismatch
 *       (NULL never equals a stored hash), nothing is applied;
 *     - against a genuine LEGACY row (stored NULL) it replays as before, the approved behaviour,
 *       and writes nothing;
 *     - a legacy row stays replayable with a garbage payload (unchanged).
 *
 * Run with: npm run test:docker
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
  admin,
  createDatabase,
  id,
  jsonb,
  scalar,
  sql,
  superuser,
  user,
} from "./pgDocker";

const O = id(9951);
const A = id(9960);
const RA = id(9970);
const P = id(9980);
const C = id(9990);
let seq = 7000;
const nid = () => id(++seq);

function seed(db: string) {
  sql(
    db,
    admin,
    `
    INSERT INTO auth.users(id,email,raw_user_meta_data) VALUES ('${O}','o@t.test','{}');
    INSERT INTO public.shops(id,name) VALUES ('${A}','A');
    INSERT INTO public.shop_members(shop_id,user_id,role) VALUES ('${A}','${O}','owner');
    INSERT INTO public.rooms(id,shop_id,name) VALUES ('${RA}','${A}','RA');
    INSERT INTO public.products(id,shop_id,room_id,name,sku,category,quantity,price) VALUES ('${P}','${A}','${RA}','Tyre','SKU','T',100000,100);
    INSERT INTO public.inventory_levels(shop_id,room_id,product_id,quantity) VALUES ('${A}','${RA}','${P}',100000) ON CONFLICT DO NOTHING;
    INSERT INTO public.customers(id,shop_id,name,balance) VALUES ('${C}','${A}','Cust',0);`,
  );
}

const TABLES = [
  "sales",
  "customer_payments",
  "customer_returns",
  "inventory_movements",
] as const;
// inventory_movements also holds the SYSTEM ledger rows written by other functions (record_sale: SALE,
// the product insert: INITIAL_STOCK, void / return rows ...). They are not requests to
// record_inventory_movement, never carried a fingerprint and are not touched by this migration; only
// the types that function can create are counted.
const CREATABLE =
  "('RESTOCK','RECEIVE','ADJUSTMENT_IN','ADJUSTMENT_OUT','DAMAGE','LOSS')";
const nullHashes = (db: string) =>
  TABLES.map((t) => {
    const where =
      t === "inventory_movements"
        ? `payload_hash IS NULL AND movement_type IN ${CREATABLE}`
        : "payload_hash IS NULL";
    return `${t}=${scalar(db, admin, `SELECT count(*) FROM public.${t} WHERE ${where}`)}`;
  }).join(",");

// ═════════════════════════ Part A: fuzz ═════════════════════════
describe("A. malformed payloads never leave a row with a NULL fingerprint", () => {
  let db: string;
  beforeAll(() => {
    db = createDatabase("idemfp_null_a");
    seed(db);
  });

  it("record_sale: every kind of malformed sale / items is refused or recorded with a fingerprint", () => {
    const okItems = [
      { id: nid(), product_id: P, room_id: RA, quantity: 1, unit_price: 100 },
    ];
    const okSale = () => ({
      id: nid(),
      shop_id: A,
      total_amount: 100,
      amount_paid: 100,
      payment_method: "cash",
    });
    const attempts: [string, string][] = [
      [jsonb(okSale()), jsonb(okItems)], // control: valid
      ["'[]'::jsonb", jsonb(okItems)],
      ["'\"x\"'::jsonb", jsonb(okItems)],
      ["'null'::jsonb", jsonb(okItems)],
      [jsonb(okSale()), "'{}'::jsonb"],
      [jsonb(okSale()), "'\"x\"'::jsonb"],
      [jsonb(okSale()), "'null'::jsonb"],
      [jsonb(okSale()), "'[1,2,3]'::jsonb"],
      [jsonb(okSale()), "'[null]'::jsonb"],
      [jsonb({ ...okSale(), shop_id: "not-a-uuid" }), jsonb(okItems)],
      [jsonb({ ...okSale(), shop_id: ` ${A} ` }), jsonb(okItems)],
      [jsonb({ ...okSale(), total_amount: "abc" }), jsonb(okItems)],
      [jsonb({ ...okSale(), total_amount: "" }), jsonb(okItems)],
      [jsonb({ ...okSale(), amount_paid: "" }), jsonb(okItems)],
      [jsonb({ ...okSale(), customer_id: "zzz" }), jsonb(okItems)],
      [jsonb({ ...okSale(), delivery_fee: "x" }), jsonb(okItems)],
      [jsonb({ ...okSale(), delivery_fee: null }), jsonb(okItems)],
      [jsonb({ ...okSale(), payment_method: 5 }), jsonb(okItems)],
      [jsonb({ ...okSale(), delivery_address: { a: 1 } }), jsonb(okItems)],
      [jsonb(okSale()), jsonb([{ ...okItems[0], product_id: "nope" }])],
      [jsonb(okSale()), jsonb([{ ...okItems[0], quantity: "x" }])],
      [jsonb(okSale()), jsonb([{ ...okItems[0], quantity: 1.5 }])],
      [jsonb(okSale()), jsonb([{ ...okItems[0], unit_price: "x" }])],
      [jsonb(okSale()), jsonb([{ ...okItems[0], room_id: "x" }])],
      [jsonb(okSale()), jsonb([{ ...okItems[0], original_price: "x" }])],
      [jsonb(okSale()), jsonb([{ ...okItems[0], override_reason: { a: 1 } }])],
      [jsonb(okSale()), jsonb([])],
    ];
    for (const [s, i] of attempts)
      sql(db, user(O), `SELECT public.record_sale(${s}, ${i})`);
    expect(nullHashes(db)).toMatch(/sales=0/);
    // the control really was recorded with a fingerprint
    expect(
      scalar(
        db,
        admin,
        `SELECT count(*) FROM public.sales WHERE payload_hash ~ '^v1:[0-9a-f]{64}$'`,
      ),
    ).toBe("1");
  });

  it("record_customer_payment: malformed payments", () => {
    const ok = () => ({ id: nid(), shop_id: A, customer_id: C, amount: 10 });
    const bad: unknown[] = [
      ok(),
      "[]",
      '"x"',
      "null",
      { ...ok(), amount: "abc" },
      { ...ok(), amount: "" },
      { ...ok(), amount: null },
      { ...ok(), customer_id: "x" },
      { ...ok(), customer_id: "" },
      { ...ok(), shop_id: "x" },
      { ...ok(), note: { a: 1 } },
      { ...ok(), id: "x" },
      { ...ok(), amount: -5 },
      { ...ok(), amount: 0 },
    ];
    for (const p of bad)
      sql(
        db,
        user(O),
        `SELECT public.record_customer_payment(${typeof p === "string" ? `'${p}'::jsonb` : jsonb(p)})`,
      );
    expect(nullHashes(db)).toMatch(/customer_payments=0/);
    expect(
      Number(
        scalar(
          db,
          admin,
          `SELECT count(*) FROM public.customer_payments WHERE payload_hash IS NOT NULL`,
        ),
      ),
    ).toBeGreaterThanOrEqual(1);
  });

  it("process_customer_return: malformed returns", () => {
    const sid = nid(),
      item = nid();
    sql(
      db,
      user(O),
      `SELECT public.record_sale(${jsonb({ id: sid, shop_id: A, total_amount: 1000, amount_paid: 1000, payment_method: "cash" })}, ${jsonb([{ id: item, product_id: P, room_id: RA, quantity: 10, unit_price: 100 }])})`,
    );
    const ok = () => ({
      id: nid(),
      shop_id: A,
      sale_id: sid,
      sale_item_id: item,
      product_id: P,
      room_id: RA,
      quantity: 1,
      refund_amount: 100,
      refund_method: "cash",
    });
    const bad: Record<string, unknown>[] = [
      ok(),
      { ...ok(), quantity: "x" },
      { ...ok(), quantity: "1.0" },
      { ...ok(), quantity: 0 },
      { ...ok(), quantity: -1 },
      { ...ok(), refund_amount: "x" },
      { ...ok(), refund_amount: "" },
      { ...ok(), sale_id: "x" },
      { ...ok(), sale_item_id: "x" },
      { ...ok(), product_id: "x" },
      { ...ok(), shop_id: "x" },
      { ...ok(), customer_id: "x" },
      { ...ok(), unit_price: "x" },
      { ...ok(), reason: { a: 1 } },
      { ...ok(), refund_method: 7 },
    ];
    for (const p of bad)
      sql(db, user(O), `SELECT public.process_customer_return(${jsonb(p)})`);
    expect(nullHashes(db)).toMatch(/customer_returns=0/);
    expect(
      Number(
        scalar(
          db,
          admin,
          `SELECT count(*) FROM public.customer_returns WHERE payload_hash IS NOT NULL`,
        ),
      ),
    ).toBeGreaterThanOrEqual(1);
  });

  it("record_inventory_movement: malformed movements", () => {
    const ok = () => ({
      id: nid(),
      shop_id: A,
      product_id: P,
      location_id: RA,
      movement_type: "RESTOCK",
      quantity: 1,
      idempotency_key: `k_${nid()}`,
    });
    const bad: Record<string, unknown>[] = [
      ok(),
      { ...ok(), quantity: "x" },
      { ...ok(), quantity: "1.0" },
      { ...ok(), quantity: -1 },
      { ...ok(), quantity: 0 },
      { ...ok(), quantity: null },
      { ...ok(), movement_type: "BOGUS" },
      { ...ok(), movement_type: null },
      { ...ok(), movement_type: 5 },
      { ...ok(), product_id: "x" },
      { ...ok(), shop_id: "x" },
      { ...ok(), location_id: "x" },
      { ...ok(), variant_id: "x" },
      { ...ok(), reference_id: "x" },
      { ...ok(), reference_type: { a: 1 } },
      { ...ok(), reason: { a: 1 } },
      { ...ok(), reason: "r".repeat(600) },
      { ...ok(), metadata: "x" },
      { ...ok(), id: "x" },
      { ...ok(), created_at: "yesterday" },
    ];
    for (const p of bad)
      sql(db, user(O), `SELECT public.record_inventory_movement(${jsonb(p)})`);
    for (const lit of ["'[]'", "'\"x\"'", "'null'", "'5'"])
      sql(
        db,
        user(O),
        `SELECT public.record_inventory_movement(${lit}::jsonb)`,
      );
    expect(nullHashes(db)).toMatch(/inventory_movements=0/);
    expect(
      Number(
        scalar(
          db,
          admin,
          `SELECT count(*) FROM public.inventory_movements WHERE payload_hash IS NOT NULL AND movement_type IN ${CREATABLE}`,
        ),
      ),
    ).toBeGreaterThanOrEqual(1);
  });

  it("no table anywhere has a NULL fingerprint after all of the above", () => {
    expect(nullHashes(db)).toBe(
      "sales=0,customer_payments=0,customer_returns=0,inventory_movements=0",
    );
  });
});

// ═════════════════════════ Part B: the guard and NULL never equals a stored hash ═════════════════════════
describe("B. a request whose fingerprint is NULL (forced through a wrapped helper)", () => {
  let db: string;
  const MARK = { __null_hash: true };
  const legacy = (table: string, rowId: string) =>
    sql(
      db,
      superuser,
      `SET session_replication_role = replica; UPDATE public.${table} SET payload_hash = NULL WHERE id='${rowId}'`,
    );

  beforeAll(() => {
    db = createDatabase("idemfp_null_b");
    seed(db);
    // wrap each helper: NULL when the payload carries the marker key (the RPCs ignore unknown keys)
    sql(
      db,
      admin,
      `
      ALTER FUNCTION public._sale_payload_hash(jsonb, jsonb) RENAME TO _sale_payload_hash_real;
      CREATE FUNCTION public._sale_payload_hash(p_sale jsonb, p_items jsonb) RETURNS text LANGUAGE sql IMMUTABLE
        SET search_path = public, pg_temp AS $$ SELECT CASE WHEN p_sale ? '__null_hash' THEN NULL ELSE public._sale_payload_hash_real(p_sale, p_items) END $$;
      ALTER FUNCTION public._payment_payload_hash(jsonb) RENAME TO _payment_payload_hash_real;
      CREATE FUNCTION public._payment_payload_hash(p jsonb) RETURNS text LANGUAGE sql IMMUTABLE
        SET search_path = public, pg_temp AS $$ SELECT CASE WHEN p ? '__null_hash' THEN NULL ELSE public._payment_payload_hash_real(p) END $$;
      ALTER FUNCTION public._return_payload_hash(jsonb) RENAME TO _return_payload_hash_real;
      CREATE FUNCTION public._return_payload_hash(p jsonb) RETURNS text LANGUAGE sql IMMUTABLE
        SET search_path = public, pg_temp AS $$ SELECT CASE WHEN p ? '__null_hash' THEN NULL ELSE public._return_payload_hash_real(p) END $$;
      ALTER FUNCTION public._movement_payload_hash(jsonb) RENAME TO _movement_payload_hash_real;
      CREATE FUNCTION public._movement_payload_hash(p jsonb) RETURNS text LANGUAGE sql IMMUTABLE
        SET search_path = public, pg_temp AS $$ SELECT CASE WHEN p ? '__null_hash' THEN NULL ELSE public._movement_payload_hash_real(p) END $$;`,
    );
  });

  const stock = () =>
    Number(
      scalar(db, admin, `SELECT quantity FROM public.products WHERE id='${P}'`),
    );
  const balance = () =>
    Number(
      scalar(db, admin, `SELECT balance FROM public.customers WHERE id='${C}'`),
    );
  const count = (t: string, rowId: unknown) =>
    Number(
      scalar(db, admin, `SELECT count(*) FROM public.${t} WHERE id='${rowId}'`),
    );
  const MISMATCH =
    /^Idempotency conflict: this (sale|payment|return|stock movement) was already/;

  // one block per RPC: [name, table, call(payload), valid(), state()]
  const sale = {
    name: "record_sale",
    table: "sales",
    guard: /^Invalid sale: the sale details could not be read$/,
    valid: () => ({
      id: nid(),
      shop_id: A,
      total_amount: 100,
      amount_paid: 100,
      payment_method: "cash",
    }),
    call: (p: Record<string, unknown>) =>
      `SELECT public.record_sale(${jsonb(p)}, ${jsonb([{ id: nid(), product_id: P, room_id: RA, quantity: 1, unit_price: 100 }])})`,
    state: () => stock(),
  };
  const payment = {
    name: "record_customer_payment",
    table: "customer_payments",
    guard: /^Invalid payment: the payment details could not be read$/,
    valid: () => ({ id: nid(), shop_id: A, customer_id: C, amount: 10 }),
    call: (p: Record<string, unknown>) =>
      `SELECT public.record_customer_payment(${jsonb(p)})`,
    state: () => balance(),
  };
  const movement = {
    name: "record_inventory_movement",
    table: "inventory_movements",
    guard: /^Invalid movement: the movement details could not be read$/,
    valid: () => ({
      id: nid(),
      shop_id: A,
      product_id: P,
      location_id: RA,
      movement_type: "RESTOCK",
      quantity: 5,
      idempotency_key: `k_${nid()}`,
    }),
    call: (p: Record<string, unknown>) =>
      `SELECT public.record_inventory_movement(${jsonb(p)})`,
    state: () => stock(),
  };
  const returns = (() => {
    let s: { sid: string; item: string } | undefined;
    const mk = () => {
      if (!s) {
        s = { sid: nid(), item: nid() };
        sql(
          db,
          user(O),
          `SELECT public.record_sale(${jsonb({ id: s.sid, shop_id: A, total_amount: 5000, amount_paid: 5000, payment_method: "cash" })}, ${jsonb([{ id: s.item, product_id: P, room_id: RA, quantity: 50, unit_price: 100 }])})`,
        );
      }
      return s;
    };
    return {
      name: "process_customer_return",
      table: "customer_returns",
      guard: /^Invalid return: the return details could not be read$/,
      valid: () => ({
        id: nid(),
        shop_id: A,
        sale_id: mk().sid,
        sale_item_id: mk().item,
        product_id: P,
        room_id: RA,
        quantity: 1,
        refund_amount: 100,
        refund_method: "cash",
      }),
      call: (p: Record<string, unknown>) =>
        `SELECT public.process_customer_return(${jsonb(p)})`,
      state: () => stock(),
    };
  })();

  for (const k of [sale, payment, returns, movement]) {
    describe(k.name, () => {
      it("a NEW request with a NULL fingerprint is refused by the guard: nothing written, nothing moved", () => {
        const p = k.valid();
        const before = k.state();
        const r = sql(db, user(O), k.call({ ...p, ...MARK }));
        expect(r.ok, JSON.stringify(r)).toBe(false);
        expect(r.error?.code).toBe("22023");
        expect(r.error?.message).toMatch(k.guard);
        expect(count(k.table, p.id)).toBe(0);
        expect(k.state()).toBe(before);
        // the same request WITHOUT the marker is recorded normally, with a fingerprint
        expect(sql(db, user(O), k.call(p)).ok).toBe(true);
        expect(
          scalar(
            db,
            admin,
            `SELECT payload_hash FROM public.${k.table} WHERE id='${p.id}'`,
          ),
        ).toMatch(/^v1:[0-9a-f]{64}$/);
      });

      it("replayed against a FINGERPRINTED row, a NULL fingerprint is an idempotency mismatch, never a replay", () => {
        const p = k.valid();
        expect(sql(db, user(O), k.call(p)).ok).toBe(true);
        const after = k.state();
        const r = sql(db, user(O), k.call({ ...p, ...MARK }));
        expect(r.ok, JSON.stringify(r)).toBe(false);
        expect(r.error?.code).toBe("23505");
        expect(r.error?.detail).toBe("idempotency_mismatch");
        expect(r.error?.message).toMatch(MISMATCH);
        expect(k.state()).toBe(after);
      });

      it("against a genuine LEGACY row (stored NULL) it replays as before (approved), and writes nothing", () => {
        const p = k.valid();
        expect(sql(db, user(O), k.call(p)).ok).toBe(true);
        expect(legacy(k.table, p.id as string).ok).toBe(true);
        expect(
          scalar(
            db,
            admin,
            `SELECT coalesce(payload_hash,'<null>') FROM public.${k.table} WHERE id='${p.id}'`,
          ),
        ).toBe("<null>");
        const after = k.state();
        const r = sql(db, user(O), k.call({ ...p, ...MARK }));
        expect(r.ok, JSON.stringify(r)).toBe(true);
        expect(r.value).toBe(p.id);
        expect(k.state()).toBe(after);
        expect(
          scalar(
            db,
            admin,
            `SELECT coalesce(payload_hash,'<null>') FROM public.${k.table} WHERE id='${p.id}'`,
          ),
        ).toBe("<null>");
      });

      it("a NEW id is still refused after a legacy row exists: the legacy exception is per ROW, not per request", () => {
        const p = k.valid();
        const r = sql(db, user(O), k.call({ ...p, ...MARK }));
        expect(r.error?.message).toMatch(k.guard);
        expect(count(k.table, p.id)).toBe(0);
      });
    });
  }
});
