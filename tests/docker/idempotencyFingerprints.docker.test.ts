/**
 * Payload-fingerprint idempotency (20261205100000_idempotency_payload_fingerprints.sql) for
 * record_customer_payment, process_customer_return and record_inventory_movement, on
 * PostgreSQL 17 with REAL concurrent sessions. (record_sale has its own before/after file:
 * saleIdempotencyCharacterization.docker.test.ts; receive_purchase and record_supplier_payment,
 * which already detected mismatches, are regression-tested in purchasing.docker.test.ts: same
 * SQLSTATE 23505 and DETAIL 'idempotency_mismatch' as raised here.)
 *
 * For each RPC: the same request replays with the original result and applies nothing twice;
 * a different request under the same id (or key) is 23505 / idempotency_mismatch and applies
 * nothing; a row written before fingerprints (NULL hash) still replays as before; another
 * user is still the sync conflict; transport differences (the offline wire shape) do not change
 * the fingerprint. Concurrency is forced: session A holds its transaction open inside
 * pg_sleep, session B is proven blocked on a lock (pg_stat_activity) before A commits, so B
 * decides on the committed row: the LOCKED re-check for returns and movements, and the
 * unique-violation handler for payments.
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
  sqlAsync,
  superuser,
  user,
  waitUntilLockWaiting,
  waitUntilSleeping,
} from "./pgDocker";

const O = id(9801),
  O2 = id(9802);
const A = id(9810);
const RA = id(9820);
const P = id(9830);
const C = id(9840);
let db: string;
let seq = 2000;
const nid = () => id(++seq);
const MISMATCH = (what: string) =>
  new RegExp(
    `^Idempotency conflict: this ${what} was already (recorded|processed) with different details`,
  );

async function overlap(aSql: string, bSql: string, tag: string, bActor = O) {
  const a = sqlAsync(
    db,
    user(O),
    `BEGIN; ${aSql}; SELECT pg_sleep(4); COMMIT;`,
    `${tag}_a`,
  );
  await waitUntilSleeping(db, `${tag}_a`);
  const b = sqlAsync(db, user(bActor), bSql, `${tag}_b`);
  await waitUntilLockWaiting(db, `${tag}_b`);
  const [ra, rb] = await Promise.all([a, b]);
  return { ra, rb };
}
const asLegacy = (table: string, where: string) =>
  sql(
    db,
    superuser,
    `SET session_replication_role = replica; UPDATE public.${table} SET payload_hash = NULL WHERE ${where}`,
  );
const hashOf = (table: string, rowId: string) =>
  scalar(
    db,
    admin,
    `SELECT coalesce(payload_hash,'<null>') FROM public.${table} WHERE id='${rowId}'`,
  );
const stock = () =>
  Number(
    scalar(db, admin, `SELECT quantity FROM public.products WHERE id='${P}'`),
  );
const balance = () =>
  Number(
    scalar(db, admin, `SELECT balance FROM public.customers WHERE id='${C}'`),
  );

beforeAll(() => {
  db = createDatabase("idemfp_t");
  sql(
    db,
    admin,
    `
    INSERT INTO auth.users(id,email,raw_user_meta_data) VALUES ('${O}','o@t.test','{}'),('${O2}','o2@t.test','{}');
    INSERT INTO public.shops(id,name) VALUES ('${A}','A');
    INSERT INTO public.shop_members(shop_id,user_id,role) VALUES ('${A}','${O}','owner'),('${A}','${O2}','owner');
    INSERT INTO public.rooms(id,shop_id,name) VALUES ('${RA}','${A}','RA');
    INSERT INTO public.products(id,shop_id,room_id,name,sku,category,quantity,price) VALUES ('${P}','${A}','${RA}','Tyre','SKU','T',1000,100);
    INSERT INTO public.inventory_levels(shop_id,room_id,product_id,quantity) VALUES ('${A}','${RA}','${P}',1000) ON CONFLICT DO NOTHING;
    INSERT INTO public.customers(id,shop_id,name) VALUES ('${C}','${A}','Cust');`,
  );
});

// ═════════════════════════ record_customer_payment ═════════════════════════
describe("record_customer_payment", () => {
  const pay = (over: Record<string, unknown> = {}) => ({
    id: nid(),
    shop_id: A,
    customer_id: C,
    amount: 500,
    note: "cash at counter",
    ...over,
  });
  const call = (p: Record<string, unknown>) =>
    `SELECT public.record_customer_payment(${jsonb(p)})`;

  it("new: stores a v1 fingerprint; the same request replays with the original id, balance moves once", () => {
    const p = pay();
    const b0 = balance();
    expect(scalar(db, user(O), call(p))).toBe(p.id);
    expect(hashOf("customer_payments", p.id as string)).toMatch(
      /^v1:[0-9a-f]{64}$/,
    );
    expect(scalar(db, user(O), call(p))).toBe(p.id);
    expect(balance()).toBe(b0 + 500);
  });

  it("same id, different amount / customer / note: 23505 idempotency_mismatch; nothing applied", () => {
    const p = pay();
    scalar(db, user(O), call(p));
    const b0 = balance();
    for (const [label, over] of [
      ["amount", { amount: 999 }],
      ["note", { note: "other" }],
      ["customer", { customer_id: nid() }],
    ] as const) {
      const r = sql(db, user(O), call({ ...p, ...over }));
      expect(r.error?.code, label).toBe("23505");
      expect(r.error?.detail, label).toBe("idempotency_mismatch");
      expect(r.error?.message, label).toMatch(MISMATCH("payment"));
      expect(r.error?.message).not.toMatch(
        /^Sync conflict:|duplicate key|violates/i,
      );
    }
    expect(balance()).toBe(b0);
  });

  it("offline wire shape (transport fields added / changed, numbers re-spelled) is the SAME request", () => {
    const p = pay({ amount: 250 });
    scalar(db, user(O), call(p));
    const b0 = balance();
    // the client resends the SAME object: only transport fields and the spelling of a number can differ
    const wire = {
      ...p,
      amount: "250.00",
      idempotency_key: nid(),
      created_at: "2026-12-01T00:00:00Z",
      user_id: O2,
      device_id: "d1",
    };
    expect(scalar(db, user(O), call(wire))).toBe(p.id);
    expect(balance()).toBe(b0);
  });

  it("text is stored raw, so a padded / re-cased note is a DIFFERENT request (mismatch), not a replay", () => {
    const p = pay({ amount: 100, note: "cash at counter" });
    scalar(db, user(O), call(p));
    const b0 = balance();
    for (const note of [
      "  cash at counter ",
      "Cash at counter",
      "cash at counter ",
    ]) {
      const r = sql(db, user(O), call({ ...p, note }));
      expect(r.error?.detail, JSON.stringify(note)).toBe(
        "idempotency_mismatch",
      );
    }
    // blank is NULL for the function (NULLIF(note, '')): an empty note and an absent one are the same request
    const q = pay({ amount: 100, note: "" });
    scalar(db, user(O), call(q));
    const { note, ...noNote } = q;
    void note;
    expect(scalar(db, user(O), call(noNote))).toBe(q.id);
    expect(balance()).toBe(b0 + 100);
  });

  it("LEGACY row (NULL hash) replays with ANY payload, as before", () => {
    const p = pay();
    scalar(db, user(O), call(p));
    expect(asLegacy("customer_payments", `id='${p.id}'`).ok).toBe(true);
    const b0 = balance();
    const r = sql(db, user(O), call({ ...p, amount: 12345 }));
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(r.value).toBe(p.id);
    expect(balance()).toBe(b0);
    expect(hashOf("customer_payments", p.id as string)).toBe("<null>");
  });

  it("another user reusing the id is still the sync conflict", () => {
    const p = pay();
    scalar(db, user(O), call(p));
    const r = sql(db, user(O2), call(p));
    expect(r.error?.code).toBe("23505");
    expect(r.error?.detail).toBe("sync_conflict");
  });

  it("CONCURRENT same id, same payload: both succeed, original id, balance moves once (was a raw unique violation)", async () => {
    const p = pay();
    const b0 = balance();
    const { ra, rb } = await overlap(call(p), call(p), "pm1");
    expect(ra.ok).toBe(true);
    expect(rb.ok, JSON.stringify(rb)).toBe(true);
    expect(rb.value).toBe(p.id);
    expect(balance()).toBe(b0 + 500);
    expect(
      Number(
        scalar(
          db,
          admin,
          `SELECT count(*) FROM public.customer_payments WHERE id='${p.id}'`,
        ),
      ),
    ).toBe(1);
  });

  it("CONCURRENT same id, different payload: B is the mismatch; only the first amount is applied", async () => {
    const p = pay();
    const b0 = balance();
    const { ra, rb } = await overlap(
      call(p),
      call({ ...p, amount: 9000 }),
      "pm2",
    );
    expect(ra.ok).toBe(true);
    expect(rb.error?.code).toBe("23505");
    expect(rb.error?.detail).toBe("idempotency_mismatch");
    expect(balance()).toBe(b0 + 500);
  });

  it("CONCURRENT, another user, same id: B is the sync conflict", async () => {
    const p = pay();
    const b0 = balance();
    const { ra, rb } = await overlap(call(p), call(p), "pm3", O2);
    expect(ra.ok).toBe(true);
    expect(rb.error?.detail).toBe("sync_conflict");
    expect(balance()).toBe(b0 + 500);
  });
});

// ═════════════════════════ process_customer_return ═════════════════════════
describe("process_customer_return", () => {
  /** A fresh sale of 10 tyres (one line) to return from. */
  const newSale = () => {
    const sid = nid(),
      item = nid();
    sql(
      db,
      user(O),
      `SELECT public.record_sale(${jsonb({ id: sid, shop_id: A, total_amount: 1000, amount_paid: 1000, payment_method: "cash" })}, ${jsonb([{ id: item, product_id: P, room_id: RA, quantity: 10, unit_price: 100 }])})`,
    );
    return { sid, item };
  };
  const ret = (
    s: { sid: string; item: string },
    over: Record<string, unknown> = {},
  ) => ({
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
    ...over,
  });
  const call = (r: Record<string, unknown>) =>
    `SELECT public.process_customer_return(${jsonb(r)})`;
  const returned = (item: string) =>
    Number(
      scalar(
        db,
        admin,
        `SELECT returned_quantity FROM public.sale_items WHERE id='${item}'`,
      ),
    );

  it("new: stores a v1 fingerprint; the same request replays with the original id, counter and stock move once", () => {
    const s = newSale();
    const r = ret(s);
    const st0 = stock();
    expect(scalar(db, user(O), call(r))).toBe(r.id);
    expect(hashOf("customer_returns", r.id as string)).toMatch(
      /^v1:[0-9a-f]{64}$/,
    );
    expect(scalar(db, user(O), call(r))).toBe(r.id);
    expect(returned(s.item)).toBe(2);
    expect(stock()).toBe(st0 + 2);
  });

  it("same id, different quantity / refund / reason / method: idempotency_mismatch (fast path); nothing applied", () => {
    const s = newSale();
    const r = ret(s);
    scalar(db, user(O), call(r));
    const st0 = stock();
    for (const [label, over] of [
      ["quantity", { quantity: 3, refund_amount: 300 }],
      ["refund", { refund_amount: 100 }],
      ["reason", { reason: "other" }],
      ["method", { refund_method: "credit" }],
    ] as const) {
      const x = sql(db, user(O), call({ ...r, ...over }));
      expect(x.error?.code, label).toBe("23505");
      expect(x.error?.detail, label).toBe("idempotency_mismatch");
      expect(x.error?.message, label).toMatch(MISMATCH("return"));
    }
    expect(returned(s.item)).toBe(2);
    expect(stock()).toBe(st0);
  });

  it("the unit price in the payload is ignored by the server, so it does not change the request", () => {
    const s = newSale();
    const r = ret(s, { unit_price: 100 });
    scalar(db, user(O), call(r));
    expect(sql(db, user(O), call({ ...r, unit_price: 777 })).ok).toBe(true);
  });

  it("offline wire shape (idempotency_key, device_id, created_at added) is the SAME request", () => {
    const s = newSale();
    const r = ret(s);
    scalar(db, user(O), call(r));
    const st0 = stock();
    expect(
      scalar(
        db,
        user(O),
        call({
          ...r,
          idempotency_key: nid(),
          device_id: "d1",
          created_at: "2026-12-01T00:00:00Z",
          quantity: "2",
        }),
      ),
    ).toBe(r.id);
    expect(stock()).toBe(st0);
  });

  it("same idempotency_key on a NEW id: same content returns the ORIGINAL return; different content is the mismatch", () => {
    const s = newSale();
    const key = `ret_${nid()}`;
    const r = ret(s, { idempotency_key: key });
    scalar(db, user(O), call(r));
    const same = sql(db, user(O), call({ ...r, id: nid() }));
    expect(same.ok, JSON.stringify(same)).toBe(true);
    expect(same.value).toBe(r.id);
    const diff = sql(
      db,
      user(O),
      call({ ...r, id: nid(), quantity: 3, refund_amount: 300 }),
    );
    expect(diff.error?.detail).toBe("idempotency_mismatch");
    expect(returned(s.item)).toBe(2);
  });

  it("LEGACY row (NULL hash) replays with ANY payload, as before", () => {
    const s = newSale();
    const r = ret(s);
    scalar(db, user(O), call(r));
    expect(asLegacy("customer_returns", `id='${r.id}'`).ok).toBe(true);
    const st0 = stock();
    const x = sql(db, user(O), call({ ...r, quantity: 5, refund_amount: 500 }));
    expect(x.ok, JSON.stringify(x)).toBe(true);
    expect(x.value).toBe(r.id);
    expect(returned(s.item)).toBe(2);
    expect(stock()).toBe(st0);
  });

  it("another user reusing the id is still the sync conflict", () => {
    const s = newSale();
    const r = ret(s);
    scalar(db, user(O), call(r));
    const x = sql(db, user(O2), call(r));
    expect(x.error?.code).toBe("23505");
    expect(x.error?.detail).toBe("sync_conflict");
  });

  it("CONCURRENT same id, same payload (B decides in the LOCKED re-check under the sale lock): both succeed, original id, applied once", async () => {
    const s = newSale();
    const r = ret(s);
    const st0 = stock();
    const { ra, rb } = await overlap(call(r), call(r), "rt1");
    expect(ra.ok, JSON.stringify(ra)).toBe(true);
    expect(rb.ok, JSON.stringify(rb)).toBe(true);
    expect(rb.value).toBe(r.id);
    expect(returned(s.item)).toBe(2);
    expect(stock()).toBe(st0 + 2);
    expect(
      Number(
        scalar(
          db,
          admin,
          `SELECT count(*) FROM public.customer_returns WHERE id='${r.id}'`,
        ),
      ),
    ).toBe(1);
  });

  it("CONCURRENT same id, different payload (locked re-check): B is the mismatch; only the first quantity is applied", async () => {
    const s = newSale();
    const r = ret(s);
    const st0 = stock();
    const { ra, rb } = await overlap(
      call(r),
      call({ ...r, quantity: 3, refund_amount: 300 }),
      "rt2",
    );
    expect(ra.ok).toBe(true);
    expect(rb.error?.code).toBe("23505");
    expect(rb.error?.detail).toBe("idempotency_mismatch");
    expect(returned(s.item)).toBe(2);
    expect(stock()).toBe(st0 + 2);
  });

  it("CONCURRENT, another user, same id: B is the sync conflict", async () => {
    const s = newSale();
    const r = ret(s);
    const { ra, rb } = await overlap(call(r), call(r), "rt3", O2);
    expect(ra.ok).toBe(true);
    expect(rb.error?.detail).toBe("sync_conflict");
    expect(returned(s.item)).toBe(2);
  });
});

// ═════════════════════════ record_inventory_movement ═════════════════════════
describe("record_inventory_movement", () => {
  const mvt = (over: Record<string, unknown> = {}) => {
    const mid = (over.id as string) ?? nid();
    return {
      id: mid,
      shop_id: A,
      product_id: P,
      location_id: RA,
      movement_type: "RESTOCK",
      quantity: 5,
      idempotency_key: `adj_${mid}`,
      reason: "delivery",
      ...over,
    };
  };
  const call = (m: Record<string, unknown>) =>
    `SELECT public.record_inventory_movement(${jsonb(m)})`;

  it("new: stores a v1 fingerprint; the same request replays with the original id, stock moves once", () => {
    const m = mvt();
    const s0 = stock();
    expect(scalar(db, user(O), call(m))).toBe(m.id);
    expect(hashOf("inventory_movements", m.id as string)).toMatch(
      /^v1:[0-9a-f]{64}$/,
    );
    expect(scalar(db, user(O), call(m))).toBe(m.id);
    expect(stock()).toBe(s0 + 5);
  });

  it("same id, different quantity / type / product / location / reason: idempotency_mismatch; nothing applied", () => {
    const m = mvt();
    scalar(db, user(O), call(m));
    const s0 = stock();
    for (const [label, over] of [
      ["quantity", { quantity: 6 }],
      ["type", { movement_type: "LOSS" }],
      ["reason", { reason: "other" }],
      ["negative", { quantity: -5 }],
      ["location", { location_id: nid() }],
      ["product", { product_id: nid() }],
    ] as const) {
      const x = sql(db, user(O), call({ ...m, ...over }));
      expect(x.error?.code, label).toBe("23505");
      expect(x.error?.detail, label).toBe("idempotency_mismatch");
      expect(x.error?.message, label).toMatch(MISMATCH("stock movement"));
      expect(x.error?.message).not.toMatch(
        /^Sync conflict:|^Invalid movement/i,
      );
    }
    expect(stock()).toBe(s0);
  });

  it("offline wire shape (metadata, created_at, device_id, lower-case type, string quantity) is the SAME request", () => {
    const m = mvt();
    scalar(db, user(O), call(m));
    const s0 = stock();
    // the function upper-cases movement_type and casts quantity with ::bigint, so both agree
    const wire = {
      ...m,
      movement_type: "restock",
      quantity: "5",
      metadata: { reference_note: "x" },
      created_at: "2026-12-01T00:00:00Z",
      device_id: "d1",
      user_id: O2,
    };
    expect(scalar(db, user(O), call(wire))).toBe(m.id);
    expect(stock()).toBe(s0);
  });

  it("text is stored raw: a padded reason or a '5.0' quantity is NOT the same request (the function would reject '5.0')", () => {
    const m = mvt({ reason: "delivery" });
    scalar(db, user(O), call(m));
    const s0 = stock();
    for (const [label, over] of [
      ["padded reason", { reason: " delivery " }],
      ["case", { reason: "Delivery" }],
      ["padded type", { movement_type: " RESTOCK" }],
    ] as const) {
      const r = sql(db, user(O), call({ ...m, ...over }));
      expect(r.error?.detail, label).toBe("idempotency_mismatch");
    }
    // '5.0' is refused by the quantity parse that runs BEFORE the replay path (20261204110000):
    // never recorded, never replayed, never a mismatch
    const dot = sql(db, user(O), call({ ...m, quantity: "5.0" }));
    expect(dot.error?.code).toBe("22023");
    expect(dot.error?.message).toMatch(
      /^Invalid movement: quantity must be a whole number/,
    );
    expect(stock()).toBe(s0);
  });

  it("same idempotency_key on a NEW id: same content returns the ORIGINAL movement (kept); different content is the mismatch", () => {
    const m = mvt({ idempotency_key: `adj_${nid()}` });
    scalar(db, user(O), call(m));
    const s0 = stock();
    const same = sql(db, user(O), call({ ...m, id: nid() }));
    expect(same.ok, JSON.stringify(same)).toBe(true);
    expect(same.value).toBe(m.id);
    const diff = sql(db, user(O), call({ ...m, id: nid(), quantity: 9 }));
    expect(diff.error?.detail).toBe("idempotency_mismatch");
    expect(stock()).toBe(s0);
  });

  it("LEGACY row (NULL hash) replays with ANY payload, as before (also the old negative-quantity replay of Stage 3)", () => {
    const m = mvt();
    scalar(db, user(O), call(m));
    expect(asLegacy("inventory_movements", `id='${m.id}'`).ok).toBe(true);
    const s0 = stock();
    for (const over of [
      { quantity: 99 },
      { quantity: -5 },
      { movement_type: "LOSS" },
    ]) {
      const x = sql(db, user(O), call({ ...m, ...over }));
      expect(x.ok, JSON.stringify(x)).toBe(true);
      expect(x.value).toBe(m.id);
    }
    expect(stock()).toBe(s0);
    expect(hashOf("inventory_movements", m.id as string)).toBe("<null>");
  });

  it("another user reusing the id is still the sync conflict", () => {
    const m = mvt();
    scalar(db, user(O), call(m));
    const x = sql(db, user(O2), call(m));
    expect(x.error?.code).toBe("23505");
    expect(x.error?.detail).toBe("sync_conflict");
  });

  it("CONCURRENT same id, same payload (B decides in the LOCKED re-check under the product lock): both succeed, original id, applied once", async () => {
    const m = mvt();
    const s0 = stock();
    const { ra, rb } = await overlap(call(m), call(m), "mv1");
    expect(ra.ok, JSON.stringify(ra)).toBe(true);
    expect(rb.ok, JSON.stringify(rb)).toBe(true);
    expect(rb.value).toBe(m.id);
    expect(stock()).toBe(s0 + 5);
    expect(
      Number(
        scalar(
          db,
          admin,
          `SELECT count(*) FROM public.inventory_movements WHERE id='${m.id}'`,
        ),
      ),
    ).toBe(1);
  });

  it("CONCURRENT same id, different payload (locked re-check): B is the mismatch; only the first is applied", async () => {
    const m = mvt();
    const s0 = stock();
    const { ra, rb } = await overlap(
      call(m),
      call({ ...m, quantity: 9 }),
      "mv2",
    );
    expect(ra.ok).toBe(true);
    expect(rb.error?.code).toBe("23505");
    expect(rb.error?.detail).toBe("idempotency_mismatch");
    expect(stock()).toBe(s0 + 5);
  });

  it("CONCURRENT same key, different ids, different payload: B is the mismatch", async () => {
    const key = `adj_${nid()}`;
    const m1 = mvt({ idempotency_key: key });
    const m2 = mvt({ idempotency_key: key, quantity: 9 });
    const s0 = stock();
    const { ra, rb } = await overlap(call(m1), call(m2), "mv3");
    expect(ra.ok).toBe(true);
    expect(rb.error?.detail).toBe("idempotency_mismatch");
    expect(stock()).toBe(s0 + 5);
  });

  it("CONCURRENT, another user, same id: B is the sync conflict", async () => {
    const m = mvt();
    const s0 = stock();
    const { ra, rb } = await overlap(call(m), call(m), "mv4", O2);
    expect(ra.ok).toBe(true);
    expect(rb.error?.detail).toBe("sync_conflict");
    expect(stock()).toBe(s0 + 5);
  });

  it("the Stage 3 rules still hold: a NEW negative quantity is refused with its own message, not as a mismatch", () => {
    const x = sql(db, user(O), call(mvt({ quantity: -5 })));
    expect(x.error?.message).toBe(
      "Invalid movement: quantity must be a whole number greater than 0",
    );
    expect(x.error?.detail ?? "").not.toBe("idempotency_mismatch");
  });
});
