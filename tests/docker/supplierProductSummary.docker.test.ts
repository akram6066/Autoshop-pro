/**
 * PostgreSQL 17 (real Supabase image): get_supplier_product_summary ("what did I buy from this supplier?").
 *
 * Proves the numbers (received vs ordered, spend net of discount, partial receipts, last price,
 * unknown cost), that cancelled / other-supplier purchases never count, and who may read it.
 *
 * Run with: npm run test:docker
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
  admin,
  anon,
  createDatabase,
  id,
  jsonb,
  scalar,
  sql,
  user,
} from "./pgDocker";

const O = id(7001),
  S = id(7002),
  OB = id(7003);
const A = id(7010),
  B = id(7011),
  RA = id(7020),
  RB = id(7021);
const P1 = id(7030),
  P2 = id(7031),
  P3 = id(7032),
  PB = id(7033);

let db: string;
let sup: string, other: string, supB: string;
let seq = 700;
const nid = () => id(++seq);
const owner = () => user(O);

const savePo = (
  supplier: string,
  status: string,
  items: unknown[],
  date: string,
  extra: Record<string, unknown> = {},
) =>
  scalar(
    db,
    owner(),
    `SELECT public.save_purchase(${jsonb({ id: nid(), shop_id: A, location_id: RA, supplier_id: supplier, status, purchase_date: date, ...extra })}, ${jsonb(items)})`,
  );
const receive = (po: string, qty: number) => {
  const item = scalar(
    db,
    admin,
    `SELECT id FROM public.po_items WHERE po_id='${po}' ORDER BY id LIMIT 1`,
  );
  return sql(
    db,
    owner(),
    `SELECT public.receive_purchase('${A}','${po}','${nid()}', ${jsonb([{ item_id: item, quantity: qty }])})`,
  );
};
const summary = (actor = owner(), shop = A, supplier = sup) =>
  sql(
    db,
    actor,
    `SELECT product_id, variant_id, product_name, qty_received, spent, on_order, orders, last_unit_cost, last_bought::text, cost_unknown_qty FROM public.get_supplier_product_summary('${shop}','${supplier}')`,
  );
const rows = (): Record<string, string>[] =>
  JSON.parse(
    scalar(
      db,
      owner(),
      `SELECT coalesce(jsonb_agg(to_jsonb(t)),'[]') FROM public.get_supplier_product_summary('${A}','${sup}') t`,
    ),
  );

beforeAll(() => {
  db = createDatabase("supplier_product_summary_t");
  sql(
    db,
    admin,
    `
    INSERT INTO auth.users(id,email,raw_user_meta_data) VALUES ('${O}','o@t.test','{}'),('${S}','s@t.test','{}'),('${OB}','ob@t.test','{}');
    INSERT INTO public.shops(id,name) VALUES ('${A}','A'),('${B}','B');
    INSERT INTO public.shop_members(shop_id,user_id,role) VALUES ('${A}','${O}','owner'),('${A}','${S}','staff'),('${B}','${OB}','owner');
    INSERT INTO public.rooms(id,shop_id,name) VALUES ('${RA}','${A}','RA'),('${RB}','${B}','RB');
    INSERT INTO public.products(id,shop_id,room_id,name,sku,category,quantity,price) VALUES
      ('${P1}','${A}','${RA}','Tyre One','SKU-1','Tyres',0,5000),
      ('${P2}','${A}','${RA}','Tyre Two','SKU-2','Tyres',0,6000),
      ('${P3}','${A}','${RA}','Tyre Three','SKU-3','Tyres',0,7000),
      ('${PB}','${B}','${RB}','B tyre','SKU-B','Tyres',0,100);`,
  );
  sup = scalar(
    db,
    owner(),
    `SELECT public.save_supplier(${jsonb({ shop_id: A, name: "Sup" })})`,
  );
  other = scalar(
    db,
    owner(),
    `SELECT public.save_supplier(${jsonb({ shop_id: A, name: "Other" })})`,
  );
  supB = scalar(
    db,
    user(OB),
    `SELECT public.save_supplier(${jsonb({ shop_id: B, name: "SupB" })})`,
  );

  // P1: older order, 10 @ 100 with a 50 discount, fully received (spent 950).
  const old = savePo(
    sup,
    "ordered",
    [{ product_id: P1, quantity: 10, unit_cost: 100, discount: 50 }],
    "2026-10-01",
  );
  receive(old, 10);
  // P1: newer order, 10 @ 120, only 4 arrived (spent 4*120 = 480), 6 still on order.
  const newer = savePo(
    sup,
    "ordered",
    [{ product_id: P1, quantity: 10, unit_cost: 120 }],
    "2026-11-01",
  );
  receive(newer, 4);
  // P2: ordered, nothing arrived yet (on_order 3, must not count as bought).
  savePo(
    sup,
    "ordered",
    [{ product_id: P2, quantity: 3, unit_cost: 200 }],
    "2026-11-05",
  );
  // P3: received with NO cost.
  const unk = savePo(
    sup,
    "ordered",
    [{ product_id: P3, quantity: 2, cost_unknown: true }],
    "2026-11-06",
  );
  receive(unk, 2);
  // Cancelled purchase and another supplier's purchase must never appear.
  const c = savePo(
    sup,
    "ordered",
    [{ product_id: P2, quantity: 9, unit_cost: 1 }],
    "2026-11-07",
  );
  sql(
    db,
    owner(),
    `SELECT public.set_purchase_status('${A}','${c}','cancelled')`,
  );
  const o2 = savePo(
    other,
    "ordered",
    [{ product_id: P1, quantity: 50, unit_cost: 1 }],
    "2026-11-08",
  );
  receive(o2, 50);
});

describe("get_supplier_product_summary", () => {
  it("counts only what arrived, spend net of discount, and what is still on order", () => {
    const r = rows();
    const p1 = r.find((x) => x.product_id === P1)!;
    expect(Number(p1.qty_received)).toBe(14);
    expect(Number(p1.spent)).toBe(950 + 480);
    expect(Number(p1.on_order)).toBe(6);
    expect(Number(p1.orders)).toBe(2);
    const p2 = r.find((x) => x.product_id === P2)!;
    expect(Number(p2.qty_received)).toBe(0);
    expect(Number(p2.spent)).toBe(0);
    expect(Number(p2.on_order)).toBe(3);
    expect(Number(p2.orders)).toBe(0);
  });

  it("reports the most recent received price and date", () => {
    const p1 = rows().find((x) => x.product_id === P1)!;
    expect(Number(p1.last_unit_cost)).toBe(120);
    expect(p1.last_bought).toBe("2026-11-01");
  });

  it("received units with no cost are counted but add nothing to spend", () => {
    const p3 = rows().find((x) => x.product_id === P3)!;
    expect(Number(p3.qty_received)).toBe(2);
    expect(Number(p3.spent)).toBe(0);
    expect(Number(p3.cost_unknown_qty)).toBe(2);
    expect(p3.last_unit_cost).toBeNull();
  });

  it("never includes a cancelled purchase or another supplier's purchases", () => {
    const r = rows();
    expect(r).toHaveLength(3);
    expect(Number(r.find((x) => x.product_id === P1)!.qty_received)).toBe(14); // not 64
    expect(Number(r.find((x) => x.product_id === P2)!.on_order)).toBe(3); // not 12
  });

  it("orders the biggest buys first", () => {
    expect(rows()[0].product_id).toBe(P1);
  });

  it("refuses staff, another shop's owner and anon", () => {
    expect(summary(user(S)).error?.message).toMatch(/Only owners/);
    expect(summary(user(OB)).error?.message).toMatch(/Only owners/);
    expect(summary(anon).error).not.toBeNull();
  });

  it("refuses a supplier that belongs to a different shop (no cross-shop read)", () => {
    expect(summary(owner(), A, supB).error?.message).toMatch(
      /Supplier not found/,
    );
  });
});
