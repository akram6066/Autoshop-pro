/**
 * DIFFERENTIAL proof that the payload fingerprints (20261205100000) only equate requests the
 * database itself stores identically. PostgreSQL 17, the real RPCs.
 *
 * For every RPC and every field, a BASE request and a VARIANT of it are recorded under fresh ids,
 * the stored business columns are read back, and the fingerprints of the two payloads are taken
 * from the same helper the RPC uses. Two properties are asserted for each pair:
 *
 *   SOUNDNESS  (the one that matters): equal fingerprints  =>  equal stored rows.
 *              A retry that gets "replayed" can never be a request that would have stored
 *              something else. A variant the RPC REFUSES must get a different fingerprint, so a
 *              replay of the base with it is a mismatch, never a success.
 *   EXPECTED   the documented outcome per case: "same" where the database treats the two as the
 *              same stored request (number spelling, defaults, JSON null vs absent, blank vs absent
 *              for the fields the RPC reads through NULLIF, uuid case), "differs" where it stores
 *              something different (padded / re-cased / blank-vs-NULL TEXT stored raw).
 *              "differs" cases marked STRICT store the same row but are kept apart on purpose (a
 *              spurious conflict is safe, a silent replay is not).
 *
 * Not covered by design (approved exclusion): a movement's `metadata` (the audit note); see the
 * last test, which pins that behaviour so a change is a conscious one.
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
  user,
} from "./pgDocker";

const O = id(9901);
const A = id(9910);
const RA = id(9920);
const P = id(9930);
const C = id(9940);
let db: string;
let seq = 5000;
const nid = () => id(++seq);

type Expect = "same" | "differs" | "strict";
interface Case {
  label: string;
  expect: Expect;
  over: Record<string, unknown>;
  drop?: string[];
}

beforeAll(() => {
  db = createDatabase("idemfp_norm");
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
    INSERT INTO public.customers(id,shop_id,name) VALUES ('${C}','${A}','Cust');`,
  );
});

/** Run one differential pair; returns what happened so the caller can assert on it. */
function pair(opts: {
  base: () => Record<string, unknown>;
  variant: (b: Record<string, unknown>, c: Case) => Record<string, unknown>;
  record: (p: Record<string, unknown>) => boolean;
  hash: (
    a: Record<string, unknown>,
    b: Record<string, unknown>,
  ) => [string, string];
  stored: (p: Record<string, unknown>) => string;
  c: Case;
}) {
  const b = opts.base();
  const v = opts.variant(b, opts.c);
  for (const k of opts.c.drop ?? []) delete v[k];
  const [hb, hv] = opts.hash(b, v);
  expect(hb, "the base is fingerprinted").toMatch(/^v1:/);
  expect(opts.record(b), "the base is recorded").toBe(true);
  const recorded = opts.record(v);
  const sameHash = hb === hv;
  if (recorded) {
    const sameStored = opts.stored(b) === opts.stored(v);
    if (sameHash)
      expect(
        sameStored,
        `SOUNDNESS: equal fingerprints but different stored rows\n${opts.stored(b)}\n${opts.stored(v)}`,
      ).toBe(true);
    if (opts.c.expect === "same") {
      expect(sameHash, "expected the same request").toBe(true);
      expect(sameStored, "and the database stores it the same").toBe(true);
    } else if (opts.c.expect === "differs") {
      expect(sameHash, "expected a different request").toBe(false);
      expect(sameStored, "and the database stores something different").toBe(
        false,
      );
    } else {
      expect(sameHash, "STRICT: kept apart").toBe(false);
      expect(sameStored, "STRICT: although stored the same").toBe(true);
    }
  } else {
    expect(
      sameHash,
      "a variant the RPC refuses must NOT share the base's fingerprint",
    ).toBe(false);
    expect(opts.c.expect, "a refused variant is never 'same'").not.toBe("same");
  }
}

const J = (sqlText: string) => scalar(db, admin, sqlText);

// ───────────────────────────── record_sale ─────────────────────────────
describe("record_sale", () => {
  const base = () => ({
    id: nid(),
    shop_id: A,
    total_amount: 250,
    amount_paid: 250,
    payment_method: "cash",
    delivery_fee: 50,
    delivery_address: "Gate 4",
    customer_id: C,
  });
  const lines = () => [
    {
      id: nid(),
      product_id: P,
      room_id: RA,
      quantity: 2,
      unit_price: 100,
      original_price: 100,
      override_reason: null,
    },
  ];
  let ITEMS: Record<string, unknown>[] = [];
  const recordSale =
    (extra?: (items: Record<string, unknown>[]) => Record<string, unknown>[]) =>
    (p: Record<string, unknown>) => {
      const items = (extra ? extra(ITEMS) : ITEMS).map((i) => ({
        ...i,
        id: nid(),
        sale_id: p.id,
      }));
      return sql(
        db,
        user(O),
        `SELECT public.record_sale(${jsonb(p)}, ${jsonb(items)})`,
      ).ok;
    };
  const stored = (p: Record<string, unknown>) =>
    J(`SELECT jsonb_build_object(
         'sale', (SELECT jsonb_build_object('total', trim_scale(total_amount), 'paid', trim_scale(amount_paid), 'method', payment_method,
                   'address', delivery_address, 'fee', trim_scale(delivery_fee), 'customer', customer_id, 'invoice', invoice_number)
                  FROM public.sales WHERE id = '${p.id}'),
         'items', (SELECT jsonb_agg(jsonb_build_object('p', product_id, 'v', variant_id, 'r', room_id, 'q', quantity,
                   'u', trim_scale(unit_price), 'o', trim_scale(original_price), 'why', override_reason) ORDER BY product_id, quantity, unit_price, COALESCE(override_reason, '~'))
                  FROM public.sale_items WHERE sale_id = '${p.id}'))::text`);
  const hashOf = (
    p: Record<string, unknown>,
    items: Record<string, unknown>[],
  ) =>
    J(
      `SELECT coalesce(public._sale_payload_hash(${jsonb(p)}, ${jsonb(items)}), '<null>')`,
    );

  /** payload-level variants (the sale object) */
  const saleCases: Case[] = [
    {
      label: "amount_paid omitted = the total (the function defaults it)",
      expect: "same",
      over: {},
      drop: ["amount_paid"],
    },
    {
      label: "amount_paid '250.00' = 250",
      expect: "same",
      over: { amount_paid: "250.00" },
    },
    {
      label: "total_amount '250.0' = 250",
      expect: "same",
      over: { total_amount: "250.0" },
    },
    {
      label: "delivery_fee 50.0 = 50",
      expect: "same",
      over: { delivery_fee: 50.0 },
    },
    {
      label: "payment_method omitted = 'cash'",
      expect: "same",
      over: {},
      drop: ["payment_method"],
    },
    {
      label: "payment_method 'Cash' is another value",
      expect: "differs",
      over: { payment_method: "Cash" },
    },
    {
      label: "payment_method ' cash' is another value",
      expect: "differs",
      over: { payment_method: " cash" },
    },
    {
      label: "delivery_address padded is another stored value",
      expect: "differs",
      over: { delivery_address: "  Gate 4 " },
    },
    {
      label: "delivery_address re-cased is another stored value",
      expect: "differs",
      over: { delivery_address: "gate 4" },
    },
    {
      label: "delivery_address '' is stored as '' (not NULL)",
      expect: "differs",
      over: { delivery_address: "" },
    },
    {
      label: "delivery_address null is NULL",
      expect: "differs",
      over: { delivery_address: null },
    },
    {
      label: "delivery_address omitted is NULL",
      expect: "differs",
      over: {},
      drop: ["delivery_address"],
    },
    {
      label:
        "customer_id '' = absent (the function reads it through NULLIF(btrim()))",
      expect: "differs",
      over: { customer_id: "" },
    },
    {
      label: "customer_id upper-case uuid = the same customer",
      expect: "same",
      over: { customer_id: C.toUpperCase() },
    },
    {
      label:
        "customer_id with spaces around it = the same customer (the function btrims it)",
      expect: "same",
      over: { customer_id: `  ${C} ` },
    },
    {
      label: "a different customer",
      expect: "differs",
      over: { customer_id: null },
    },
  ];
  for (const c of saleCases) {
    it(`sale: ${c.label}`, () => {
      ITEMS = lines();
      pair({
        base,
        variant: (b, cc) => ({ ...b, id: nid(), ...cc.over }),
        record: recordSale(),
        hash: (b, v) => [hashOf(b, ITEMS), hashOf(v, ITEMS)],
        stored: stored,
        c,
      });
    });
  }

  /** line-level variants */
  const first = (
    i: Record<string, unknown>[],
    f: (x: Record<string, unknown>) => Record<string, unknown>,
  ) => i.map((x, n) => (n === 0 ? f(x) : x));
  const lineCases: {
    label: string;
    expect: Expect;
    items: (i: Record<string, unknown>[]) => Record<string, unknown>[];
  }[] = [
    {
      label: "quantity '2' = 2",
      expect: "same",
      items: (i) => first(i, (x) => ({ ...x, quantity: "2" })),
    },
    {
      label: "quantity '2.0' is refused by the function (integer)",
      expect: "differs",
      items: (i) => first(i, (x) => ({ ...x, quantity: "2.0" })),
    },
    {
      label: "unit_price '100.00' = 100",
      expect: "same",
      items: (i) => first(i, (x) => ({ ...x, unit_price: "100.00" })),
    },
    {
      label: "original_price omitted = NULL = null",
      expect: "same",
      items: (i) =>
        first(i, ({ original_price, ...x }) => {
          void original_price;
          return x;
        }),
    },
    {
      label: "override_reason omitted = null",
      expect: "same",
      items: (i) =>
        first(i, ({ override_reason, ...x }) => {
          void override_reason;
          return x;
        }),
    },
    {
      label: "override_reason '' is stored as '' (not NULL)",
      expect: "differs",
      items: (i) => first(i, (x) => ({ ...x, override_reason: "" })),
    },
    {
      label: "override_reason padded is another stored value",
      expect: "differs",
      items: (i) => first(i, (x) => ({ ...x, override_reason: " x" })),
    },
    {
      label: "variant_id '' = absent",
      expect: "same",
      items: (i) => first(i, (x) => ({ ...x, variant_id: "" })),
    },
    {
      label: "room_id upper-case uuid = same room",
      expect: "same",
      items: (i) => first(i, (x) => ({ ...x, room_id: RA.toUpperCase() })),
    },
    {
      label:
        "room_id with spaces around it (the function btrims it) = same room",
      expect: "same",
      items: (i) => first(i, (x) => ({ ...x, room_id: ` ${RA} ` })),
    },
    {
      label: "product_id upper-case uuid = same product",
      expect: "same",
      items: (i) => first(i, (x) => ({ ...x, product_id: P.toUpperCase() })),
    },
    {
      label:
        "product_id with spaces around it (a raw cast: refused or equal, never silently different)",
      expect: "differs",
      items: (i) => first(i, (x) => ({ ...x, product_id: ` ${P} ` })),
    },
    {
      label: "a different quantity",
      expect: "differs",
      items: (i) => first(i, (x) => ({ ...x, quantity: 3 })),
    },
    {
      label: "line order does not matter",
      expect: "same",
      items: (i) => [...i].reverse(),
    },
  ];
  for (const c of lineCases) {
    it(`line: ${c.label}`, () => {
      // two lines so that "order" is meaningful: quantity 2 + quantity 1 (total must match: 300 + fee)
      const two = () => [
        {
          id: nid(),
          product_id: P,
          room_id: RA,
          quantity: 2,
          unit_price: 100,
          original_price: null,
          override_reason: null,
        },
        {
          id: nid(),
          product_id: P,
          room_id: RA,
          quantity: 1,
          unit_price: 50,
          original_price: 100,
          override_reason: "promo",
        },
      ];
      ITEMS = two();
      const sale = () => ({
        id: nid(),
        shop_id: A,
        total_amount: 300,
        amount_paid: 300,
        payment_method: "cash",
        delivery_fee: 50,
      });
      const variantItems = c.items(ITEMS);
      const b = sale();
      const v = { ...b, id: nid() };
      const hb = hashOf(b, ITEMS),
        hv = hashOf(v, variantItems);
      expect(hb).toMatch(/^v1:/);
      const rec = (
        p: Record<string, unknown>,
        items: Record<string, unknown>[],
      ) =>
        sql(
          db,
          user(O),
          `SELECT public.record_sale(${jsonb(p)}, ${jsonb(items.map((i) => ({ ...i, id: nid(), sale_id: p.id })))})`,
        ).ok;
      expect(rec(b, ITEMS)).toBe(true);
      const recorded = rec(v, variantItems);
      if (recorded) {
        const same = stored(b) === stored(v);
        if (hb === hv)
          expect(same, `SOUNDNESS\n${stored(b)}\n${stored(v)}`).toBe(true);
        if (c.expect === "same") {
          expect(hb).toBe(hv);
          expect(same).toBe(true);
        } else {
          expect(hb).not.toBe(hv);
        }
      } else {
        expect(hb).not.toBe(hv);
        expect(c.expect).not.toBe("same");
      }
    });
  }
});

// ───────────────────────────── record_customer_payment ─────────────────────────────
describe("record_customer_payment", () => {
  const base = () => ({
    id: nid(),
    shop_id: A,
    customer_id: C,
    amount: 250,
    note: "cash at counter",
  });
  const rec = (p: Record<string, unknown>) =>
    sql(db, user(O), `SELECT public.record_customer_payment(${jsonb(p)})`).ok;
  const stored = (p: Record<string, unknown>) =>
    J(
      `SELECT to_jsonb(x)::text FROM (SELECT customer_id, trim_scale(amount) AS amount, note FROM public.customer_payments WHERE id='${p.id}') x`,
    );
  const hash = (
    a: Record<string, unknown>,
    b: Record<string, unknown>,
  ): [string, string] => [
    J(`SELECT coalesce(public._payment_payload_hash(${jsonb(a)}),'<null>')`),
    J(`SELECT coalesce(public._payment_payload_hash(${jsonb(b)}),'<null>')`),
  ];
  const cases: Case[] = [
    {
      label: "amount '250.00' = 250",
      expect: "same",
      over: { amount: "250.00" },
    },
    { label: "amount 250.0 = 250", expect: "same", over: { amount: 250.0 } },
    { label: "a different amount", expect: "differs", over: { amount: 251 } },
    {
      label: "note padded is another stored value",
      expect: "differs",
      over: { note: " cash at counter " },
    },
    {
      label: "note re-cased is another stored value",
      expect: "differs",
      over: { note: "Cash at counter" },
    },
    {
      label: "note '' is stored as NULL (NULLIF(note,'')) = absent",
      expect: "same",
      over: {},
      drop: ["note"],
    },
    { label: "note '' = NULL", expect: "differs", over: { note: "" } },
    {
      label: "customer_id upper-case uuid = same customer",
      expect: "same",
      over: { customer_id: C.toUpperCase() },
    },
    {
      label: "customer_id with spaces (a raw cast): never silently equal",
      expect: "differs",
      over: { customer_id: ` ${C} ` },
    },
  ];
  for (const c of cases) {
    it(`payment: ${c.label}`, () => {
      // the "note '' = absent" and "note '' = NULL" pair above intentionally cover both reads: the
      // base here has a note, so '' differs; the absent-note comparison below uses a no-note base.
      if (c.label.startsWith("note '' is stored as NULL")) {
        const b = { ...base(), note: "" };
        const v = { ...b, id: nid() };
        delete (v as Record<string, unknown>).note;
        const [hb, hv] = hash(b, v);
        expect(hb).toBe(hv);
        expect(rec(b)).toBe(true);
        expect(rec(v)).toBe(true);
        expect(stored(b)).toBe(stored(v));
        return;
      }
      pair({
        base,
        variant: (b, cc) => ({ ...b, id: nid(), ...cc.over }),
        record: rec,
        hash,
        stored,
        c,
      });
    });
  }
});

// ───────────────────────────── process_customer_return ─────────────────────────────
describe("process_customer_return", () => {
  const newSale = () => {
    const sid = nid(),
      item = nid();
    sql(
      db,
      user(O),
      `SELECT public.record_sale(${jsonb({ id: sid, shop_id: A, total_amount: 5000, amount_paid: 5000, payment_method: "cash" })}, ${jsonb([{ id: item, product_id: P, room_id: RA, quantity: 50, unit_price: 100 }])})`,
    );
    return { sid, item };
  };
  const mk = (s: { sid: string; item: string }) => () => ({
    id: nid(),
    shop_id: A,
    sale_id: s.sid,
    sale_item_id: s.item,
    product_id: P,
    room_id: RA,
    quantity: 2,
    refund_amount: 200,
    refund_method: "cash",
    reason: "wrong size",
  });
  const rec = (p: Record<string, unknown>) =>
    sql(db, user(O), `SELECT public.process_customer_return(${jsonb(p)})`).ok;
  const stored = (p: Record<string, unknown>) =>
    J(`SELECT to_jsonb(x)::text FROM (SELECT customer_id, sale_id, sale_item_id, product_id, variant_id, room_id, quantity,
                                             trim_scale(unit_price) AS unit_price, trim_scale(refund_amount) AS refund_amount, refund_method, reason
                                        FROM public.customer_returns WHERE id='${p.id}') x`);
  const hash = (
    a: Record<string, unknown>,
    b: Record<string, unknown>,
  ): [string, string] => [
    J(`SELECT coalesce(public._return_payload_hash(${jsonb(a)}),'<null>')`),
    J(`SELECT coalesce(public._return_payload_hash(${jsonb(b)}),'<null>')`),
  ];
  const cases: Case[] = [
    { label: "quantity '2' = 2", expect: "same", over: { quantity: "2" } },
    {
      label: "quantity '2.0' is refused by the function (integer)",
      expect: "differs",
      over: { quantity: "2.0" },
    },
    {
      label: "refund_amount '200.00' = 200",
      expect: "same",
      over: { refund_amount: "200.00" },
    },
    {
      label:
        "refund_amount omitted: the SAME stored row (derived 2 x 100) but kept apart on purpose",
      expect: "strict",
      over: {},
      drop: ["refund_amount"],
    },
    {
      label: "a different refund_amount",
      expect: "differs",
      over: { refund_amount: 100 },
    },
    {
      label: "refund_method omitted = 'credit' (differs from the base 'cash')",
      expect: "differs",
      over: {},
      drop: ["refund_method"],
    },
    {
      label: "refund_method '' = 'credit' (differs from the base 'cash')",
      expect: "differs",
      over: { refund_method: "" },
    },
    {
      label: "reason padded is another stored value",
      expect: "differs",
      over: { reason: " wrong size" },
    },
    {
      label: "reason '' = NULL (NULLIF) differs from the base reason",
      expect: "differs",
      over: { reason: "" },
    },
    {
      label: "reason omitted differs from the base reason",
      expect: "differs",
      over: {},
      drop: ["reason"],
    },
    {
      label:
        "unit_price in the payload is ignored by the function: the stored row is the same",
      expect: "same",
      over: { unit_price: 999 },
    },
    {
      label:
        "room_id '' (read as absent: the sale line's room) stores the SAME row as the explicit room, but is kept apart on purpose",
      expect: "strict",
      over: { room_id: "" },
    },
    {
      label: "product_id upper-case uuid = same product",
      expect: "same",
      over: { product_id: P.toUpperCase() },
    },
    {
      label: "sale_item_id upper-case uuid = same line",
      expect: "same",
      over: {},
    },
  ];
  for (const c of cases) {
    it(`return: ${c.label}`, () => {
      const s = newSale();
      const cc = c.label.startsWith("sale_item_id upper")
        ? { ...c, over: { sale_item_id: s.item.toUpperCase() } }
        : c;
      pair({
        base: mk(s),
        variant: (b, k) => ({ ...b, id: nid(), ...k.over }),
        record: rec,
        hash,
        stored,
        c: cc,
      });
    });
  }
  it("return: refund_method omitted and 'credit' are the same request (default applied)", () => {
    const s = newSale();
    const b = { ...mk(s)(), refund_method: "credit" };
    const v = { ...b, id: nid() } as Record<string, unknown>;
    delete v.refund_method;
    const [hb, hv] = hash(b, v);
    expect(hb).toBe(hv);
    expect(rec(b)).toBe(true);
    expect(rec(v)).toBe(true);
    expect(stored(b)).toBe(stored(v));
  });
});

// ───────────────────────────── record_inventory_movement ─────────────────────────────
describe("record_inventory_movement", () => {
  const base = () => ({
    id: nid(),
    shop_id: A,
    product_id: P,
    location_id: RA,
    movement_type: "RESTOCK",
    quantity: 5,
    reason: "delivery",
    idempotency_key: `k_${nid()}`,
  });
  const rec = (p: Record<string, unknown>) =>
    sql(db, user(O), `SELECT public.record_inventory_movement(${jsonb(p)})`).ok;
  const stored = (p: Record<string, unknown>) =>
    J(`SELECT to_jsonb(x)::text FROM (SELECT product_id, variant_id, movement_type, quantity, reference_id, reference_type,
                                             reason, from_location_id, to_location_id
                                        FROM public.inventory_movements WHERE id='${p.id}') x`);
  const hash = (
    a: Record<string, unknown>,
    b: Record<string, unknown>,
  ): [string, string] => [
    J(`SELECT coalesce(public._movement_payload_hash(${jsonb(a)}),'<null>')`),
    J(`SELECT coalesce(public._movement_payload_hash(${jsonb(b)}),'<null>')`),
  ];
  const cases: Case[] = [
    { label: "quantity '5' = 5", expect: "same", over: { quantity: "5" } },
    {
      label: "quantity '5.0' is refused by the function (bigint)",
      expect: "differs",
      over: { quantity: "5.0" },
    },
    {
      label:
        "movement_type lower-case = upper-case (the function upper-cases it)",
      expect: "same",
      over: { movement_type: "restock" },
    },
    {
      label: "movement_type padded is refused by the function",
      expect: "differs",
      over: { movement_type: " RESTOCK" },
    },
    {
      label: "a different movement_type",
      expect: "differs",
      over: { movement_type: "RECEIVE" },
    },
    {
      label: "reason padded is another stored value",
      expect: "differs",
      over: { reason: " delivery " },
    },
    {
      label: "reason re-cased is another stored value",
      expect: "differs",
      over: { reason: "Delivery" },
    },
    {
      label: "reason '' is stored as '' (not NULL)",
      expect: "differs",
      over: { reason: "" },
    },
    {
      label: "reason omitted is NULL",
      expect: "differs",
      over: {},
      drop: ["reason"],
    },
    {
      label: "location_id upper-case uuid = same room",
      expect: "same",
      over: { location_id: RA.toUpperCase() },
    },
    {
      label: "location_id with spaces (a raw cast): never silently equal",
      expect: "differs",
      over: { location_id: ` ${RA} ` },
    },
    {
      label: "variant_id '' = absent",
      expect: "same",
      over: { variant_id: "" },
    },
    {
      label: "reference_type '' = absent (NULLIF(btrim()))",
      expect: "same",
      over: { reference_type: "" },
    },
    {
      label: "reference_type '   ' = absent (NULLIF(btrim()))",
      expect: "same",
      over: { reference_type: "   " },
    },
    { label: "a different quantity", expect: "differs", over: { quantity: 6 } },
  ];
  for (const c of cases) {
    it(`movement: ${c.label}`, () => {
      pair({
        base,
        variant: (b, cc) => ({
          ...b,
          id: nid(),
          idempotency_key: `k_${nid()}`,
          ...cc.over,
        }),
        record: rec,
        hash,
        stored,
        c,
      });
    });
  }

  it("metadata is NOT part of the fingerprint (approved exclusion): a retry with another audit note is the same request", () => {
    const b = { ...base(), metadata: { reference_note: "first" } };
    const v = {
      ...b,
      id: nid(),
      idempotency_key: `k_${nid()}`,
      metadata: { reference_note: "second" },
    };
    const [hb, hv] = hash(b, v);
    expect(hb).toBe(hv);
    expect(rec(b)).toBe(true);
    expect(rec(v)).toBe(true);
    // ... and the database DID store different audit notes: this is the documented residual
    const note = (p: Record<string, unknown>) =>
      J(
        `SELECT metadata->>'reference_note' FROM public.inventory_movements WHERE id='${p.id}'`,
      );
    expect(note(b)).toBe("first");
    expect(note(v)).toBe("second");
  });
});
