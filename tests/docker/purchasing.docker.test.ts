/**
 * PostgreSQL 17 (real Supabase image) — purchasing regression, idempotency
 * mismatch detection that already exists, and REAL concurrency.
 *
 * Every database call is its own PostgreSQL session. In the concurrency tests
 * session A holds an open transaction inside pg_sleep while session B fires, and
 * the test waits until B is observed blocked on a lock (pg_stat_activity) before
 * letting A finish, so the calls provably overlap.
 *
 * Existing behaviour only: this file changes no policy (the supplier payable
 * recognition rule is recorded as it is, not decided).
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
  sqlAsync,
  user,
  waitUntilLockWaiting,
  waitUntilSleeping,
} from "./pgDocker";

const O = id(9801),
  S = id(9802),
  OB = id(9803);
const A = id(9810),
  B = id(9811);
const RA = id(9820),
  RB = id(9822);
const P_MAIN = id(9830),
  P_B = id(9833);

let db: string;
let supplier: string;
let seq = 100;
const nid = () => id(++seq);

const as = (who: string) => user(who);
const owner = () => as(O);

const savePurchase = (
  status: string,
  productId: string,
  qty: number,
  cost = 100,
  extra: Record<string, unknown> = {},
) =>
  scalar(
    db,
    owner(),
    `SELECT public.save_purchase(${jsonb({ shop_id: A, location_id: RA, supplier_id: supplier, status, ...extra })}, ${jsonb([{ product_id: productId, quantity: qty, unit_cost: cost }])})`,
  );
const itemOf = (po: string) =>
  scalar(
    db,
    admin,
    `SELECT id FROM public.po_items WHERE po_id='${po}' ORDER BY id LIMIT 1`,
  );
const receiveSql = (po: string, item: string, qty: number, receipt: string) =>
  `SELECT public.receive_purchase('${A}','${po}','${receipt}',${jsonb([{ item_id: item, quantity: qty }])})`;
const paySql = (payId: string, po: string | null, amount: number) =>
  `SELECT public.record_supplier_payment(${jsonb({ id: payId, shop_id: A, supplier_id: supplier, ...(po ? { purchase_id: po } : {}), amount, method: "cash" })})`;
const stockOf = (productId: string) =>
  Number(
    scalar(
      db,
      admin,
      `SELECT coalesce(sum(quantity),0) FROM public.inventory_levels WHERE product_id='${productId}'`,
    ),
  );
const newProduct = (name: string) => {
  const pid = nid();
  sql(
    db,
    admin,
    `INSERT INTO public.products(id,shop_id,room_id,name,sku,category,quantity,price) VALUES ('${pid}','${A}','${RA}','${name}','${name}','T',0,10)`,
  );
  return pid;
};
const ownerSnapshot = () =>
  scalar(
    db,
    owner(),
    `SELECT concat_ws('|',
    (SELECT coalesce(sum(quantity),0) FROM public.inventory_levels),
    (SELECT count(*) FROM public.inventory_movements),
    (SELECT count(*) FROM public.purchase_receipts),
    (SELECT count(*) FROM public.supplier_payments),
    coalesce((SELECT outstanding::text FROM public.get_supplier_summaries('${A}') WHERE supplier_id='${supplier}'),'none'))`,
  );

beforeAll(() => {
  db = createDatabase("purchasing_t");
  sql(
    db,
    admin,
    `
    INSERT INTO auth.users(id,email,raw_user_meta_data) VALUES ('${O}','o@t.test','{}'),('${S}','s@t.test','{}'),('${OB}','ob@t.test','{}');
    INSERT INTO public.shops(id,name) VALUES ('${A}','A'),('${B}','B');
    INSERT INTO public.shop_members(shop_id,user_id,role) VALUES ('${A}','${O}','owner'),('${B}','${O}','owner'),('${A}','${S}','staff'),('${B}','${OB}','owner');
    INSERT INTO public.rooms(id,shop_id,name) VALUES ('${RA}','${A}','RA'),('${RB}','${B}','RB');
    INSERT INTO public.products(id,shop_id,room_id,name,sku,category,quantity,price) VALUES
      ('${P_MAIN}','${A}','${RA}','Tyre','SKU-A','Tyres',0,5000),('${P_B}','${B}','${RB}','B tyre','SKU-B','Tyres',0,100);`,
  );
  supplier = scalar(
    db,
    owner(),
    `SELECT public.save_supplier(${jsonb({ shop_id: A, name: "Sup One" })})`,
  );
});

describe("drafts and the current payable rule", () => {
  it("a draft changes no stock, ledger, receipt, payment or payable, and cannot be received or paid", () => {
    const before = ownerSnapshot();
    const po = savePurchase("draft", P_MAIN, 10);
    expect(ownerSnapshot()).toBe(before);
    const r = sql(db, owner(), receiveSql(po, itemOf(po), 1, nid()));
    expect(r.error?.message).toMatch(/Confirm this purchase/);
    const p = sql(db, owner(), paySql(nid(), po, 10));
    expect(p.error?.message).toMatch(/cannot be recorded on a draft/);
    expect(ownerSnapshot()).toBe(before);
  });
  it("RECORDED CURRENT RULE (not a decision): a partial receipt makes the whole grand_total owed", () => {
    const pid = newProduct("RULE-1");
    const po = savePurchase("ordered", pid, 10);
    const owed = () =>
      Number(
        scalar(
          db,
          owner(),
          `SELECT outstanding FROM public.get_supplier_summaries('${A}') WHERE supplier_id='${supplier}'`,
        ),
      );
    expect(owed()).toBe(0);
    scalar(db, owner(), receiveSql(po, itemOf(po), 4, nid()));
    // 4 of 10 received, 1000.00 owed. docs/supplier-payable-recognition.md documents this as an OPEN decision.
    expect(owed()).toBe(1000);
    scalar(db, owner(), paySql(nid(), po, 1000)); // settle so later tests start from zero owed
  });
});

describe("existing mismatch detection (receive_purchase, record_supplier_payment)", () => {
  it("receive_purchase: same receipt id + same body replays; a different body is an explicit idempotency_mismatch", () => {
    const pid = newProduct("MM-R");
    const po = savePurchase("ordered", pid, 10);
    const item = itemOf(po);
    const receipt = nid();
    expect(scalar(db, owner(), receiveSql(po, item, 2, receipt))).toBe(
      "partial",
    );
    const again = sql(db, owner(), receiveSql(po, item, 2, receipt));
    expect(again.ok).toBe(true);
    expect(stockOf(pid)).toBe(2);
    const diff = sql(db, owner(), receiveSql(po, item, 3, receipt));
    expect(diff.error).toMatchObject({
      code: "23505",
      detail: "idempotency_mismatch",
    });
    expect(stockOf(pid)).toBe(2);
  });
  it("record_supplier_payment: same id + same body replays; a different body is an explicit idempotency_mismatch", () => {
    const pid = newProduct("MM-P");
    const po = savePurchase("ordered", pid, 10);
    scalar(db, owner(), receiveSql(po, itemOf(po), 10, nid()));
    const payId = nid();
    expect(sql(db, owner(), paySql(payId, po, 100)).ok).toBe(true);
    expect(sql(db, owner(), paySql(payId, po, 100)).ok).toBe(true);
    expect(
      scalar(
        db,
        admin,
        `SELECT count(*) FROM public.supplier_payments WHERE id='${payId}'`,
      ),
    ).toBe("1");
    const diff = sql(db, owner(), paySql(payId, po, 101));
    expect(diff.error).toMatchObject({
      code: "23505",
      detail: "idempotency_mismatch",
    });
    expect(
      scalar(
        db,
        admin,
        `SELECT sum(amount) FROM public.supplier_payments WHERE purchase_id='${po}'`,
      ),
    ).toBe("100.00");
  });
  it("cross-shop reuse of a payment id is a sync_conflict, never a success", () => {
    const pid = newProduct("MM-X");
    const po = savePurchase("ordered", pid, 5);
    scalar(db, owner(), receiveSql(po, itemOf(po), 5, nid()));
    const payId = nid();
    scalar(db, owner(), paySql(payId, po, 50));
    // another owner (shop B) tries to claim the same payment id for their own supplier
    const supB = scalar(
      db,
      as(OB),
      `SELECT public.save_supplier(${jsonb({ shop_id: B, name: "Sup B" })})`,
    );
    const r = sql(
      db,
      as(OB),
      `SELECT public.record_supplier_payment(${jsonb({ id: payId, shop_id: B, supplier_id: supB, amount: 1, method: "cash" })})`,
    );
    expect(r.ok).toBe(false);
    expect(
      scalar(
        db,
        admin,
        `SELECT count(*) FROM public.supplier_payments WHERE id='${payId}'`,
      ),
    ).toBe("1");
  });
});

describe("authorization on a real server", () => {
  it("staff and other-shop owners neither read nor write purchasing data", () => {
    const pid = newProduct("AUTH-1");
    const po = savePurchase("ordered", pid, 3);
    expect(
      sql(
        db,
        as(S),
        `SELECT count(*) FROM public.purchase_orders WHERE id='${po}'`,
      ).value,
    ).toBe("0");
    expect(
      sql(
        db,
        as(OB),
        `SELECT count(*) FROM public.purchase_orders WHERE id='${po}'`,
      ).value,
    ).toBe("0");
    expect(
      sql(db, as(S), receiveSql(po, itemOf(po), 1, nid())).error?.message,
    ).toMatch(/Only owners/);
    expect(sql(db, as(OB), receiveSql(po, itemOf(po), 1, nid())).ok).toBe(
      false,
    );
    expect(
      sql(
        db,
        owner(),
        `UPDATE public.purchase_orders SET grand_total = 1 WHERE id='${po}'`,
      ).ok,
    ).toBe(false);
    expect(
      sql(db, anon, "SELECT count(*) FROM public.purchase_orders").ok,
    ).toBe(false);
    expect(stockOf(pid)).toBe(0);
  });
});

describe("concurrency (separate sessions, forced overlap, lock-wait proof)", () => {
  it("two simultaneous receives of 7 of 10 (different receipt ids): exactly one wins, stock moves once", async () => {
    const pid = newProduct("CC-1");
    const po = savePurchase("ordered", pid, 10);
    const item = itemOf(po);
    const a = sqlAsync(
      db,
      owner(),
      `BEGIN; ${receiveSql(po, item, 7, nid())}; SELECT pg_sleep(4); COMMIT;`,
      "cc1_a",
    );
    await waitUntilSleeping(db, "cc1_a");
    const b = sqlAsync(db, owner(), receiveSql(po, item, 7, nid()), "cc1_b");
    await waitUntilLockWaiting(db, "cc1_b");
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra.ok).toBe(true);
    expect(rb.error?.message).toMatch(/Cannot receive more/);
    expect(stockOf(pid)).toBe(7);
    expect(
      scalar(
        db,
        admin,
        `SELECT qty_received FROM public.po_items WHERE id='${item}'`,
      ),
    ).toBe("7");
    expect(
      scalar(
        db,
        admin,
        `SELECT count(*) FROM public.purchase_receipts WHERE purchase_id='${po}'`,
      ),
    ).toBe("1");
    expect(
      scalar(
        db,
        admin,
        `SELECT count(*) FROM public.inventory_movements WHERE product_id='${pid}' AND movement_type='RECEIVE'`,
      ),
    ).toBe("1");
  });

  it("a duplicate retry of the SAME receipt id overlapping the original: applied once, retry gets success", async () => {
    const pid = newProduct("CC-2");
    const po = savePurchase("ordered", pid, 10);
    const item = itemOf(po);
    const receipt = nid();
    const a = sqlAsync(
      db,
      owner(),
      `BEGIN; ${receiveSql(po, item, 3, receipt)}; SELECT pg_sleep(4); COMMIT;`,
      "cc2_a",
    );
    await waitUntilSleeping(db, "cc2_a");
    const b = sqlAsync(db, owner(), receiveSql(po, item, 3, receipt), "cc2_b");
    await waitUntilLockWaiting(db, "cc2_b");
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra.ok).toBe(true);
    expect(rb.ok).toBe(true);
    expect(stockOf(pid)).toBe(3);
    expect(
      scalar(
        db,
        admin,
        `SELECT count(*) FROM public.purchase_receipts WHERE id='${receipt}'`,
      ),
    ).toBe("1");
  });

  it("two simultaneous payments of 700 against 1000 owed: one recorded, total never exceeds what is owed", async () => {
    const pid = newProduct("CC-4");
    const po = savePurchase("ordered", pid, 10);
    scalar(db, owner(), receiveSql(po, itemOf(po), 10, nid()));
    const a = sqlAsync(
      db,
      owner(),
      `BEGIN; ${paySql(nid(), po, 700)}; SELECT pg_sleep(4); COMMIT;`,
      "cc4_a",
    );
    await waitUntilSleeping(db, "cc4_a");
    const b = sqlAsync(db, owner(), paySql(nid(), po, 700), "cc4_b");
    await waitUntilLockWaiting(db, "cc4_b");
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra.ok).toBe(true);
    expect(rb.error?.message).toMatch(/more than/);
    expect(
      scalar(
        db,
        admin,
        `SELECT coalesce(sum(amount),0) FROM public.supplier_payments WHERE purchase_id='${po}'`,
      ),
    ).toBe("700.00");
  });

  it("two competing payments with the SAME id and body: one row, both callers succeed", async () => {
    const pid = newProduct("CC-5");
    const po = savePurchase("ordered", pid, 10);
    scalar(db, owner(), receiveSql(po, itemOf(po), 10, nid()));
    const payId = nid();
    const a = sqlAsync(
      db,
      owner(),
      `BEGIN; ${paySql(payId, po, 300)}; SELECT pg_sleep(4); COMMIT;`,
      "cc5_a",
    );
    await waitUntilSleeping(db, "cc5_a");
    const b = sqlAsync(db, owner(), paySql(payId, po, 300), "cc5_b");
    await waitUntilLockWaiting(db, "cc5_b");
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra.ok && rb.ok).toBe(true);
    expect(
      scalar(
        db,
        admin,
        `SELECT count(*) FROM public.supplier_payments WHERE id='${payId}'`,
      ),
    ).toBe("1");
  });

  it("a multi-line receive with one invalid line rolls back everything", () => {
    const pid = newProduct("CC-6");
    const po = savePurchase("ordered", pid, 5);
    const item = itemOf(po);
    const r = sql(
      db,
      owner(),
      `SELECT public.receive_purchase('${A}','${po}','${nid()}',${jsonb([
        { item_id: item, quantity: 2 },
        { item_id: nid(), quantity: 1 },
      ])})`,
    );
    expect(r.ok).toBe(false);
    expect(stockOf(pid)).toBe(0);
    expect(
      scalar(
        db,
        admin,
        `SELECT qty_received FROM public.po_items WHERE id='${item}'`,
      ),
    ).toBe("0");
  });
});
