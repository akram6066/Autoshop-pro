/**
 * The online-first sale whose RESPONSE is lost (real PostgreSQL 17, real RPC, real sessions).
 *
 * The client sends record_sale online with NO idempotency_key (only the sale id and the line ids).
 * PostgreSQL commits it, but the response never arrives, so the client falls back to its offline
 * queue with the SAME sale id and line ids. The queue then mints its own key (the queue entry id)
 * and syncs the sale in the wire shape of toWireCommand(): sale.idempotency_key = that key.
 *
 *   * sync once  -> the server returns the ORIGINAL sale id; it changes nothing;
 *   * sync again -> same;
 *   * exactly one sale, one set of lines, one set of ledger / legacy movement rows, ONE stock
 *     deduction, one fingerprint;
 *   * the retry may even arrive while the first request is still in flight (forced overlap);
 *   * a genuinely NEW sale (new id, new queue key), even with identical content, is a separate
 *     transaction: its own sale, lines, movements and stock deduction.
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
  user,
  waitUntilLockWaiting,
  waitUntilSleeping,
} from "./pgDocker";

const O = id(9801);
const A = id(9810);
const RA = id(9820);
const P = id(9830);
const CUST = id(9840);
let db: string;
let seq = 5000;
const nid = () => id(++seq);

const call = (sale: Record<string, unknown>, items: unknown[]) =>
  `SELECT public.record_sale(${jsonb(sale)}, ${jsonb(items)})`;
const stock = () =>
  Number(
    scalar(db, admin, `SELECT quantity FROM public.products WHERE id='${P}'`),
  );
const level = () =>
  Number(
    scalar(
      db,
      admin,
      `SELECT quantity FROM public.inventory_levels WHERE room_id='${RA}' AND product_id='${P}'`,
    ),
  );
const balance = () =>
  Number(
    scalar(
      db,
      admin,
      `SELECT balance FROM public.customers WHERE id='${CUST}'`,
    ),
  );
const count = (table: string, where: string) =>
  Number(
    scalar(db, admin, `SELECT count(*) FROM public.${table} WHERE ${where}`),
  );
const footprint = (sid: string) => ({
  sales: count("sales", `id='${sid}'`),
  items: count("sale_items", `sale_id='${sid}'`),
  ledger: count(
    "inventory_movements",
    `reference_id='${sid}' AND movement_type='SALE'`,
  ),
  legacy: count(
    "stock_movements",
    `shop_id='${A}' AND reason='sale' AND created_at=(SELECT created_at FROM public.sales WHERE id='${sid}')`,
  ),
  hash: scalar(
    db,
    admin,
    `SELECT coalesce(payload_hash,'<null>') FROM public.sales WHERE id='${sid}'`,
  ),
});

/** A sale as useRecordSale builds it (same fields, same ids on every attempt). */
function posSale() {
  const saleId = nid();
  const createdAt = new Date().toISOString();
  const sale = {
    id: saleId,
    shop_id: A,
    user_id: O,
    total_amount: 500,
    delivery_fee: 0,
    payment_method: "cash",
    delivery_address: null,
    customer_id: CUST,
    amount_paid: 300,
    created_at: createdAt,
    invoice_number: `INV-${saleId.slice(-6)}`,
  };
  const items = [
    {
      id: nid(),
      sale_id: saleId,
      product_id: P,
      variant_id: null,
      room_id: RA,
      quantity: 2,
      unit_price: 100,
      original_price: 100,
      override_reason: null,
    },
    {
      id: nid(),
      sale_id: saleId,
      product_id: P,
      variant_id: null,
      room_id: RA,
      quantity: 3,
      unit_price: 100,
      original_price: 100,
      override_reason: null,
    },
  ];
  return { sale, items };
}
/** What toWireCommand() puts on the wire for a queued sale: the same sale plus its queue key. */
const wire = (
  s: { sale: Record<string, unknown>; items: unknown[] },
  queueKey: string,
) => ({ sale: { ...s.sale, idempotency_key: queueKey }, items: s.items });

beforeAll(() => {
  db = createDatabase("lostresp_t");
  sql(
    db,
    admin,
    `
    INSERT INTO auth.users(id,email,raw_user_meta_data) VALUES ('${O}','o@t.test','{}');
    INSERT INTO public.shops(id,name) VALUES ('${A}','A');
    INSERT INTO public.shop_members(shop_id,user_id,role) VALUES ('${A}','${O}','owner');
    INSERT INTO public.rooms(id,shop_id,name) VALUES ('${RA}','${A}','RA');
    INSERT INTO public.customers(id,shop_id,name,balance) VALUES ('${CUST}','${A}','C',0);
    INSERT INTO public.products(id,shop_id,room_id,name,sku,category,quantity,price) VALUES ('${P}','${A}','${RA}','Tyre','SKU','T',1000,100);
    INSERT INTO public.inventory_levels(shop_id,room_id,product_id,quantity) VALUES ('${A}','${RA}','${P}',1000) ON CONFLICT DO NOTHING;`,
  );
});

describe("online commit, response lost, then the queued retry (sequential)", () => {
  it("the retry returns the ORIGINAL sale; one sale, one set of lines and movements, ONE stock / balance deduction", () => {
    const s = posSale();
    const stock0 = stock(),
      level0 = level(),
      bal0 = balance();

    // 1. online attempt: no idempotency_key. PostgreSQL commits; the caller never sees the answer.
    const online = sql(db, user(O), call(s.sale, s.items));
    expect(online.ok, JSON.stringify(online)).toBe(true); // (the test discards this response: it is "lost")
    const after1 = footprint(s.sale.id);
    expect(after1).toMatchObject({ sales: 1, items: 2, ledger: 2, legacy: 2 });
    expect(after1.hash).toMatch(/^v1:[0-9a-f]{64}$/);
    expect(stock()).toBe(stock0 - 5);
    expect(level()).toBe(level0 - 5);
    expect(balance()).toBe(bal0 - 200); // the unpaid 200 became debt exactly once

    // 2. the fallback: same sale id, same line ids, a key minted by the queue
    const queueKey = nid();
    const retry = sql(
      db,
      user(O),
      call(wire(s, queueKey).sale, wire(s, queueKey).items),
    );
    expect(retry.ok, JSON.stringify(retry)).toBe(true);
    expect(retry.value).toBe(s.sale.id);

    // 3. and again (a second flush, e.g. the first ack was lost too)
    const again = sql(
      db,
      user(O),
      call(wire(s, queueKey).sale, wire(s, queueKey).items),
    );
    expect(again.value).toBe(s.sale.id);

    // nothing changed after the first commit
    expect(footprint(s.sale.id)).toEqual(after1);
    expect(stock()).toBe(stock0 - 5);
    expect(level()).toBe(level0 - 5);
    expect(balance()).toBe(bal0 - 200);
    // the stored sale keeps NO client key (the first attempt had none): nothing was rewritten
    expect(
      scalar(
        db,
        admin,
        `SELECT coalesce(idempotency_key,'<none>') FROM public.sales WHERE id='${s.sale.id}'`,
      ),
    ).toBe("<none>");
  });

  it("a retry whose content differs (the queued copy was altered) is refused, not replayed", () => {
    const s = posSale();
    expect(sql(db, user(O), call(s.sale, s.items)).ok).toBe(true);
    const stock0 = stock();
    const altered = wire(s, nid());
    (altered.items[0] as { quantity: number }).quantity = 9;
    const r = sql(
      db,
      user(O),
      call(
        { ...altered.sale, total_amount: 1200, amount_paid: 1200 },
        altered.items,
      ),
    );
    expect(r.error?.code).toBe("23505");
    expect(r.error?.detail).toBe("idempotency_mismatch");
    expect(stock()).toBe(stock0);
    expect(footprint(s.sale.id)).toMatchObject({ sales: 1, items: 2 });
  });

  it("a genuinely NEW sale (new id, new queue key), even with identical content, is a separate transaction", () => {
    const first = posSale();
    expect(sql(db, user(O), call(first.sale, first.items)).ok).toBe(true);
    const keyOne = nid();
    expect(
      scalar(
        db,
        user(O),
        call(wire(first, keyOne).sale, wire(first, keyOne).items),
      ),
    ).toBe(first.sale.id);
    const stock0 = stock(),
      bal0 = balance();

    const second = posSale(); // same cart, rung up again: new sale id, new line ids
    expect(second.sale.id).not.toBe(first.sale.id);
    const keyTwo = nid();
    expect(keyTwo).not.toBe(keyOne);
    expect(
      scalar(
        db,
        user(O),
        call(wire(second, keyTwo).sale, wire(second, keyTwo).items),
      ),
    ).toBe(second.sale.id);

    expect(footprint(second.sale.id)).toMatchObject({
      sales: 1,
      items: 2,
      ledger: 2,
      legacy: 2,
    });
    expect(footprint(first.sale.id)).toMatchObject({
      sales: 1,
      items: 2,
      ledger: 2,
    });
    expect(stock()).toBe(stock0 - 5);
    expect(balance()).toBe(bal0 - 200);
    // Same cart, but a real POS gives every sale its own invoice number (unique per shop, and part
    // of the fingerprint), so two real sales never share a fingerprint either.
    expect(second.sale.invoice_number).not.toBe(first.sale.invoice_number);
    expect(footprint(second.sale.id).hash).not.toBe(
      footprint(first.sale.id).hash,
    );
  });
});

describe("the retry arrives while the first request is STILL in flight (forced overlap)", () => {
  it("the queued retry waits behind the first commit, then returns the ORIGINAL sale; applied once", async () => {
    const s = posSale();
    const stock0 = stock(),
      bal0 = balance();
    const queueKey = nid();

    // A: the online request (no key). It holds its transaction open after record_sale returned.
    const a = sqlAsync(
      db,
      user(O),
      `BEGIN; ${call(s.sale, s.items)}; SELECT pg_sleep(4); COMMIT;`,
      "lr_a",
    );
    await waitUntilSleeping(db, "lr_a");
    // B: the queued fallback of the same sale, with the queue's key, while A has not committed.
    const b = sqlAsync(
      db,
      user(O),
      call(wire(s, queueKey).sale, wire(s, queueKey).items),
      "lr_b",
    );
    await waitUntilLockWaiting(db, "lr_b");
    const [ra, rb] = await Promise.all([a, b]);

    expect(ra.ok, JSON.stringify(ra)).toBe(true);
    expect(rb.ok, JSON.stringify(rb)).toBe(true);
    expect(rb.value).toBe(s.sale.id);
    expect(footprint(s.sale.id)).toMatchObject({
      sales: 1,
      items: 2,
      ledger: 2,
      legacy: 2,
    });
    expect(stock()).toBe(stock0 - 5);
    expect(balance()).toBe(bal0 - 200);
  });
});
