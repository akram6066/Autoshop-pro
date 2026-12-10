/**
 * PostgreSQL 17 (real Supabase image): supplier opening balances ("old debt").
 *
 * Proves, end to end on the real migration chain:
 *  - the balance includes old debt, and an ORDERED (not received) purchase is still not owed;
 *  - old debt can actually be PAID (record_supplier_payment caps include it) and over-payment is refused;
 *  - editing a purchase does not falsely report "overpaid" because of payments made on old debt;
 *  - add is idempotent, a reused id with a different amount is refused, staff / other shops / anon are refused;
 *  - clients cannot write the table directly;
 *  - void keeps the history, drops the amount from the balance, and refuses to leave the supplier overpaid;
 *  - a supplier with old debt cannot be deleted.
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

const O = id(9901),
  S = id(9902),
  OB = id(9903);
const A = id(9910),
  B = id(9911);
const RA = id(9920),
  P = id(9930);

let db: string;
let seq = 200;
const nid = () => id(++seq);
const owner = () => user(O);

const newSupplier = (name: string) =>
  scalar(
    db,
    owner(),
    `SELECT public.save_supplier(${jsonb({ shop_id: A, name })})`,
  );
const addSql = (
  supplier: string,
  amount: number,
  extra: Record<string, unknown> = {},
  entryId = nid(),
) =>
  `SELECT public.add_supplier_opening_balance(${jsonb({ id: entryId, shop_id: A, supplier_id: supplier, amount, ...extra })})`;
const add = (
  supplier: string,
  amount: number,
  extra: Record<string, unknown> = {},
) => scalar(db, owner(), addSql(supplier, amount, extra));
const paySql = (supplier: string, amount: number, payId = nid()) =>
  `SELECT public.record_supplier_payment(${jsonb({ id: payId, shop_id: A, supplier_id: supplier, amount, method: "cash" })})`;
const outstanding = (supplier: string) =>
  Number(
    scalar(
      db,
      owner(),
      `SELECT outstanding FROM public.get_supplier_summaries('${A}') WHERE supplier_id='${supplier}'`,
    ),
  );
const voidSql = (entry: string, shop = A) =>
  `SELECT public.void_supplier_opening_balance('${shop}','${entry}','entered by mistake')`;
const savePurchase = (
  supplier: string,
  status: string,
  qty: number,
  cost: number,
  extra: Record<string, unknown> = {},
) =>
  scalar(
    db,
    owner(),
    `SELECT public.save_purchase(${jsonb({ shop_id: A, location_id: RA, supplier_id: supplier, status, ...extra })}, ${jsonb([{ product_id: P, quantity: qty, unit_cost: cost }])})`,
  );

beforeAll(() => {
  db = createDatabase("opening_balances_t");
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

describe("balance", () => {
  it("old debt is owed; an ordered (not received) purchase still is not", () => {
    const sup = newSupplier("Bal One");
    savePurchase(sup, "ordered", 10, 100); // 1000 on order
    expect(outstanding(sup)).toBe(0);
    add(sup, 5000, { as_of: "2026-01-15", note: "before the app" });
    expect(outstanding(sup)).toBe(5000);
    add(sup, 250); // several entries are allowed and add up
    expect(outstanding(sup)).toBe(5250);
  });
});

describe("paying old debt", () => {
  it("a payment with no purchase can clear it; over-paying is refused", () => {
    const sup = newSupplier("Pay One");
    add(sup, 1000);
    expect(sql(db, owner(), paySql(sup, 400)).error).toBeNull();
    expect(outstanding(sup)).toBe(600);
    const over = sql(db, owner(), paySql(sup, 700));
    expect(over.error?.message).toMatch(/more than the outstanding balance/);
    expect(sql(db, owner(), paySql(sup, 600)).error).toBeNull();
    expect(outstanding(sup)).toBe(0);
  });

  it("editing an ordered purchase is not blocked by payments made on old debt", () => {
    const sup = newSupplier("Edit One");
    add(sup, 1000);
    const po = savePurchase(sup, "ordered", 5, 100); // 500 on order
    expect(sql(db, owner(), paySql(sup, 1000)).error).toBeNull();
    // Without the opening balance in save_purchase's check this reads 500 - 1000 < 0 and refuses.
    const edit = sql(
      db,
      owner(),
      `SELECT public.save_purchase(${jsonb({ id: po, shop_id: A, location_id: RA, supplier_id: sup, status: "ordered" })}, ${jsonb([{ product_id: P, quantity: 6, unit_cost: 100 }])})`,
    );
    expect(edit.error).toBeNull();
  });
});

describe("add", () => {
  it("is idempotent for the same payload and refuses the same id with another amount", () => {
    const sup = newSupplier("Idem One");
    const entry = nid();
    expect(sql(db, owner(), addSql(sup, 100, {}, entry)).error).toBeNull();
    expect(sql(db, owner(), addSql(sup, 100, {}, entry)).error).toBeNull();
    expect(outstanding(sup)).toBe(100);
    const diff = sql(db, owner(), addSql(sup, 999, {}, entry));
    expect(diff.error?.message).toMatch(/already used for a different amount/);
    expect(outstanding(sup)).toBe(100);
  });

  it("rejects zero, negative, future-dated and missing-supplier entries", () => {
    const sup = newSupplier("Bad One");
    expect(sql(db, owner(), addSql(sup, 0)).error?.message).toMatch(
      /greater than zero/,
    );
    expect(sql(db, owner(), addSql(sup, -5)).error).not.toBeNull();
    expect(
      sql(db, owner(), addSql(sup, 5, { as_of: "2999-01-01" })).error?.message,
    ).toMatch(/future/);
    expect(sql(db, owner(), addSql(nid(), 5)).error?.message).toMatch(
      /Supplier not found/,
    );
  });

  it("is owner-only: staff, another shop's owner and anon are refused", () => {
    const sup = newSupplier("Auth One");
    expect(sql(db, user(S), addSql(sup, 5)).error?.message).toMatch(
      /Only owners/,
    );
    expect(sql(db, user(OB), addSql(sup, 5)).error?.message).toMatch(
      /Only owners/,
    );
    expect(sql(db, anon, addSql(sup, 5)).error).not.toBeNull();
    expect(outstanding(sup)).toBe(0);
  });

  it("clients cannot write or read the table directly (staff cannot read it either)", () => {
    const sup = newSupplier("Direct One");
    const e = add(sup, 50);
    for (const stmt of [
      `INSERT INTO public.supplier_opening_balances(id,shop_id,supplier_id,amount) VALUES ('${nid()}','${A}','${sup}',1)`,
      `UPDATE public.supplier_opening_balances SET amount = 1 WHERE id = '${e}'`,
      `DELETE FROM public.supplier_opening_balances WHERE id = '${e}'`,
      `TRUNCATE public.supplier_opening_balances`,
    ]) {
      expect(sql(db, owner(), stmt).error, stmt).not.toBeNull();
    }
    expect(
      scalar(
        db,
        user(S),
        `SELECT count(*) FROM public.supplier_opening_balances`,
      ),
    ).toBe("0");
    expect(
      scalar(
        db,
        owner(),
        `SELECT amount FROM public.supplier_opening_balances WHERE id='${e}'`,
      ),
    ).toBe("50.00");
    expect(
      sql(db, anon, `SELECT 1 FROM public.supplier_opening_balances`).error,
    ).not.toBeNull();
  });
});

describe("void", () => {
  it("removes the amount from the balance, keeps the row, and is idempotent", () => {
    const sup = newSupplier("Void One");
    const e = add(sup, 700);
    expect(sql(db, owner(), voidSql(e)).error).toBeNull();
    expect(sql(db, owner(), voidSql(e)).error).toBeNull();
    expect(outstanding(sup)).toBe(0);
    expect(
      scalar(
        db,
        owner(),
        `SELECT (voided_at IS NOT NULL)::text || '|' || void_reason FROM public.supplier_opening_balances WHERE id='${e}'`,
      ),
    ).toBe("true|entered by mistake");
  });

  it("is refused when recorded payments would leave the supplier overpaid", () => {
    const sup = newSupplier("Void Two");
    const e = add(sup, 1000);
    expect(sql(db, owner(), paySql(sup, 300)).error).toBeNull();
    const r = sql(db, owner(), voidSql(e));
    expect(r.error?.message).toMatch(/Payments already recorded/);
    expect(outstanding(sup)).toBe(700);
  });

  it("is owner-only and cannot touch another shop's entry", () => {
    const sup = newSupplier("Void Three");
    const e = add(sup, 10);
    expect(sql(db, user(S), voidSql(e)).error?.message).toMatch(/Only owners/);
    expect(sql(db, user(OB), voidSql(e, B)).error?.message).toMatch(
      /Entry not found/,
    );
    expect(outstanding(sup)).toBe(10);
  });
});

describe("delete supplier", () => {
  it("a supplier with old debt (even voided) cannot be deleted", () => {
    const sup = newSupplier("Del One");
    const e = add(sup, 10);
    const del = () =>
      sql(db, owner(), `SELECT public.delete_supplier('${A}','${sup}')`);
    expect(del().error?.message).toMatch(
      /purchase history and cannot be deleted/,
    );
    sql(db, owner(), voidSql(e));
    expect(del().error?.message).toMatch(
      /purchase history and cannot be deleted/,
    );
  });
});
