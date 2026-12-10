/**
 * PostgreSQL 17 (real Supabase image): record_received_purchase (save + receive in one transaction).
 *
 * Proves: stock, cost and the supplier balance are right after one call; a retry with the same
 * ids changes nothing (no double stock); a failure inside leaves NO purchase behind; staff,
 * other shops and anon are refused.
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

const O = id(9991),
  S = id(9992),
  OB = id(9993);
const A = id(9994),
  B = id(9995);
const RA = id(9996),
  RB = id(9997);
const P1 = id(9998),
  P2 = id(9999),
  PB = id(10000);

let db: string;
let supplier: string;
let seq = 400;
const nid = () => id(++seq);
const owner = () => user(O);

const stockOf = (product: string) =>
  Number(
    scalar(
      db,
      admin,
      `SELECT coalesce(sum(quantity),0) FROM public.inventory_levels WHERE product_id='${product}'`,
    ),
  );
const poCount = () =>
  Number(scalar(db, admin, `SELECT count(*) FROM public.purchase_orders`));
const outstanding = () =>
  Number(
    scalar(
      db,
      owner(),
      `SELECT outstanding FROM public.get_supplier_summaries('${A}') WHERE supplier_id='${supplier}'`,
    ),
  );
const call = (
  actor: ReturnType<typeof user>,
  purchaseId: string,
  receiptId: string,
  items: unknown[],
  extra: Record<string, unknown> = {},
  shop = A,
  location = RA,
) =>
  sql(
    db,
    actor,
    `SELECT public.record_received_purchase(${jsonb({ id: purchaseId, shop_id: shop, location_id: location, supplier_id: supplier, status: "draft", ...extra })}, ${jsonb(items)}, '${receiptId}')`,
  );

beforeAll(() => {
  db = createDatabase("received_purchase_t");
  sql(
    db,
    admin,
    `
    INSERT INTO auth.users(id,email,raw_user_meta_data) VALUES ('${O}','o@t.test','{}'),('${S}','s@t.test','{}'),('${OB}','ob@t.test','{}');
    INSERT INTO public.shops(id,name) VALUES ('${A}','A'),('${B}','B');
    INSERT INTO public.shop_members(shop_id,user_id,role) VALUES ('${A}','${O}','owner'),('${A}','${S}','staff'),('${B}','${OB}','owner');
    INSERT INTO public.rooms(id,shop_id,name) VALUES ('${RA}','${A}','RA'),('${RB}','${B}','RB');
    INSERT INTO public.products(id,shop_id,room_id,name,sku,category,quantity,price) VALUES
      ('${P1}','${A}','${RA}','Tyre 1','SKU-1','Tyres',0,5000),
      ('${P2}','${A}','${RA}','Tyre 2','SKU-2','Tyres',0,6000),
      ('${PB}','${B}','${RB}','B tyre','SKU-B','Tyres',0,100);`,
  );
  supplier = scalar(
    db,
    owner(),
    `SELECT public.save_supplier(${jsonb({ shop_id: A, name: "Sup" })})`,
  );
});

describe("record_received_purchase", () => {
  it("saves and receives in one call: stock is added, the purchase is received, the supplier is owed", () => {
    const po = nid();
    const r = call(owner(), po, nid(), [
      { product_id: P1, quantity: 5, unit_cost: 100 },
      { product_id: P2, quantity: 3, unit_cost: 200 },
    ]);
    expect(r.error).toBeNull();
    expect(r.value).toBe(po);
    expect(stockOf(P1)).toBe(5);
    expect(stockOf(P2)).toBe(3);
    expect(
      scalar(
        db,
        admin,
        `SELECT status FROM public.purchase_orders WHERE id='${po}'`,
      ),
    ).toBe("received");
    expect(outstanding()).toBe(5 * 100 + 3 * 200);
  });

  it("a retry with the same ids returns the same purchase and adds nothing", () => {
    const po = nid(),
      receipt = nid();
    const items = [{ product_id: P1, quantity: 2, unit_cost: 50 }];
    expect(call(owner(), po, receipt, items).error).toBeNull();
    const stock = stockOf(P1),
      owed = outstanding(),
      count = poCount();
    const again = call(owner(), po, receipt, items);
    expect(again.error).toBeNull();
    expect(again.value).toBe(po);
    expect(stockOf(P1)).toBe(stock);
    expect(outstanding()).toBe(owed);
    expect(poCount()).toBe(count);
  });

  it("an unknown cost is allowed and reported as 'cost not entered yet', not as zero", () => {
    const po = nid();
    const r = call(owner(), po, nid(), [
      { product_id: P2, quantity: 1, cost_unknown: true },
    ]);
    expect(r.error).toBeNull();
    expect(
      scalar(
        db,
        admin,
        `SELECT count(*) FROM public.po_items WHERE po_id='${po}' AND unit_cost IS NULL`,
      ),
    ).toBe("1");
  });

  it("a failure inside leaves NO purchase and NO stock behind (all or nothing)", () => {
    const po = nid();
    const count = poCount(),
      stock = stockOf(P1);
    // Second line is another shop's product: save_purchase refuses, so the first line must not survive.
    const r = call(owner(), po, nid(), [
      { product_id: P1, quantity: 4, unit_cost: 10 },
      { product_id: PB, quantity: 1, unit_cost: 10 },
    ]);
    expect(r.error).not.toBeNull();
    expect(poCount()).toBe(count);
    expect(stockOf(P1)).toBe(stock);
    expect(
      scalar(
        db,
        admin,
        `SELECT count(*) FROM public.purchase_orders WHERE id='${po}'`,
      ),
    ).toBe("0");
  });

  it("ignores a status sent by the caller (always ordered then received)", () => {
    const po = nid();
    expect(
      call(
        owner(),
        po,
        nid(),
        [{ product_id: P1, quantity: 1, unit_cost: 1 }],
        { status: "draft" },
      ).error,
    ).toBeNull();
    expect(
      scalar(
        db,
        admin,
        `SELECT status FROM public.purchase_orders WHERE id='${po}'`,
      ),
    ).toBe("received");
  });

  it("refuses staff, another shop's owner and anon, and writes nothing", () => {
    const count = poCount(),
      stock = stockOf(P1);
    expect(
      call(user(S), nid(), nid(), [
        { product_id: P1, quantity: 1, unit_cost: 1 },
      ]).error?.message,
    ).toMatch(/Only owners/);
    expect(
      call(user(OB), nid(), nid(), [
        { product_id: P1, quantity: 1, unit_cost: 1 },
      ]).error?.message,
    ).toMatch(/Only owners/);
    expect(
      call(anon, nid(), nid(), [{ product_id: P1, quantity: 1, unit_cost: 1 }])
        .error,
    ).not.toBeNull();
    expect(poCount()).toBe(count);
    expect(stockOf(P1)).toBe(stock);
  });

  it("rejects an empty item list and a zero quantity", () => {
    expect(call(owner(), nid(), nid(), []).error).not.toBeNull();
    expect(
      call(owner(), nid(), nid(), [
        { product_id: P1, quantity: 0, unit_cost: 1 },
      ]).error,
    ).not.toBeNull();
  });
});
