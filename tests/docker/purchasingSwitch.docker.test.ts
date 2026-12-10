/**
 * PostgreSQL 17 (real Supabase image): the per-shop purchasing on/off switch.
 *
 * Proves: new shops start OFF; only the shop's owner can change it; it cannot be turned off
 * while orders await delivery; the owed amount is reported; nothing is deleted by turning it
 * off and on; clients cannot write `shops` directly.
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

const O = id(9951),
  S = id(9952),
  OB = id(9953);
const A = id(9960),
  B = id(9961);
const RA = id(9970),
  P = id(9980);

let db: string;
let seq = 300;
const nid = () => id(++seq);
const owner = () => user(O);
const flag = (shop = A) =>
  scalar(
    db,
    admin,
    `SELECT purchasing_enabled::text FROM public.shops WHERE id='${shop}'`,
  );
const setSql = (enabled: boolean, shop = A) =>
  `SELECT public.set_shop_purchasing_enabled('${shop}', ${enabled})`;
const newSupplier = (name: string) =>
  scalar(
    db,
    owner(),
    `SELECT public.save_supplier(${jsonb({ shop_id: A, name })})`,
  );
const savePurchase = (
  supplier: string,
  status: string,
  qty: number,
  cost: number,
) =>
  scalar(
    db,
    owner(),
    `SELECT public.save_purchase(${jsonb({ shop_id: A, location_id: RA, supplier_id: supplier, status })}, ${jsonb([{ product_id: P, quantity: qty, unit_cost: cost }])})`,
  );
const counts = () =>
  scalar(
    db,
    admin,
    `SELECT concat_ws('|', (SELECT count(*) FROM public.suppliers), (SELECT count(*) FROM public.purchase_orders), (SELECT count(*) FROM public.supplier_payments), (SELECT count(*) FROM public.supplier_opening_balances))`,
  );

beforeAll(() => {
  db = createDatabase("purchasing_switch_t");
  sql(
    db,
    admin,
    `
    INSERT INTO auth.users(id,email,raw_user_meta_data) VALUES ('${O}','o@t.test','{}'),('${S}','s@t.test','{}'),('${OB}','ob@t.test','{}');
    INSERT INTO public.shops(id,name) VALUES ('${A}','A'),('${B}','B');
    INSERT INTO public.shop_members(shop_id,user_id,role) VALUES ('${A}','${O}','owner'),('${A}','${S}','staff'),('${B}','${OB}','owner');
    INSERT INTO public.rooms(id,shop_id,name) VALUES ('${RA}','${A}','RA');
    INSERT INTO public.products(id,shop_id,room_id,name,sku,category,quantity,price) VALUES ('${P}','${A}','${RA}','Tyre','SKU-A','Tyres',0,5000);`,
  );
});

describe("default", () => {
  it("a shop created without naming the column starts OFF (simple mode)", () => {
    expect(flag()).toBe("false");
  });
});

describe("who can change it", () => {
  it("the owner can turn it on and off", () => {
    expect(sql(db, owner(), setSql(true)).error).toBeNull();
    expect(flag()).toBe("true");
    expect(sql(db, owner(), setSql(false)).error).toBeNull();
    expect(flag()).toBe("false");
  });
  it("staff, another shop's owner and anon are refused, and nothing changes", () => {
    expect(sql(db, user(S), setSql(true)).error?.message).toMatch(
      /Only owners/,
    );
    expect(sql(db, user(OB), setSql(true)).error?.message).toMatch(
      /Only owners/,
    );
    expect(sql(db, anon, setSql(true)).error).not.toBeNull();
    expect(flag()).toBe("false");
  });
  it("clients cannot write shops directly", () => {
    const r = sql(
      db,
      owner(),
      `UPDATE public.shops SET purchasing_enabled = true WHERE id='${A}'`,
    );
    expect(r.error).not.toBeNull();
    expect(flag()).toBe("false");
  });
});

describe("turning it off", () => {
  it("is refused while an order awaits delivery, and allowed once it is cancelled", () => {
    sql(db, owner(), setSql(true));
    const sup = newSupplier("Switch One");
    const po = savePurchase(sup, "ordered", 2, 100);
    const r = sql(db, owner(), setSql(false));
    expect(r.error?.message).toMatch(/orders waiting for delivery/);
    expect(flag()).toBe("true");
    expect(
      sql(
        db,
        owner(),
        `SELECT public.set_purchase_status('${A}','${po}','cancelled')`,
      ).error,
    ).toBeNull();
    expect(sql(db, owner(), setSql(false)).error).toBeNull();
    expect(flag()).toBe("false");
  });

  it("reports what suppliers are still owed (purchases + old debt - payments)", () => {
    sql(db, owner(), setSql(true));
    const sup = newSupplier("Switch Owed");
    scalar(
      db,
      owner(),
      `SELECT public.add_supplier_opening_balance(${jsonb({ id: nid(), shop_id: A, supplier_id: sup, amount: 1000 })})`,
    );
    sql(
      db,
      owner(),
      `SELECT public.record_supplier_payment(${jsonb({ id: nid(), shop_id: A, supplier_id: sup, amount: 400, method: "cash" })})`,
    );
    const out = scalar(db, owner(), setSql(false));
    expect(JSON.parse(out)).toMatchObject({ enabled: false });
    expect(Number(JSON.parse(out).owed)).toBeGreaterThanOrEqual(600);
  });

  it("deletes nothing: suppliers, purchases, payments and old debt survive off and on", () => {
    sql(db, owner(), setSql(true));
    const before = counts();
    expect(sql(db, owner(), setSql(false)).error).toBeNull();
    expect(counts()).toBe(before);
    expect(sql(db, owner(), setSql(true)).error).toBeNull();
    expect(counts()).toBe(before);
  });
});
