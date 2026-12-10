/**
 * record_sale idempotency on PostgreSQL 17 with REAL concurrent sessions: BEFORE and AFTER the
 * payload-fingerprint migration (20261205100000_idempotency_payload_fingerprints.sql).
 *
 * Phase 1 reinstalls the previous record_sale body (20261125110000) in this test's own database
 * and records what a duplicate actually got. Phase 2 applies the migration and proves the new
 * rules, including the sale written under the old body (NULL hash), which must replay as before.
 *
 * record_sale has no lock before its replay checks and no "locked re-check": its fast paths are
 * plain SELECTs, and the only thing that stops a racing duplicate is the primary key / unique
 * idempotency_key index. After the migration a unique-violation handler re-reads the committed
 * row and applies the same decision as the fast path.
 *
 * Overlap is forced: session A holds an open transaction (after record_sale, inside pg_sleep)
 * while session B calls the same RPC; the test waits until B is observed blocked on a lock before
 * A commits.
 *
 * Run with: npm run test:docker
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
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

const MIG = resolve(__dirname, "../../supabase/migrations");
const OLD_SALE_SRC = readFileSync(
  resolve(MIG, "20261125110000_sales_delivery_fee.sql"),
  "utf8",
).replace(/\r\n/g, "\n");
const OLD_SALE_START = OLD_SALE_SRC.indexOf(
  "CREATE OR REPLACE FUNCTION public.record_sale(",
);
const OLD_SALE_BODY = OLD_SALE_SRC.slice(
  OLD_SALE_START,
  OLD_SALE_SRC.indexOf("\n$$;\n", OLD_SALE_START) + "\n$$;\n".length,
);
const MIGRATION = readFileSync(
  resolve(MIG, "20261205100000_idempotency_payload_fingerprints.sql"),
  "utf8",
);

const O = id(9701),
  O2 = id(9702);
const A = id(9710);
const RA = id(9720);
const P = id(9730);
let db: string;
let seq = 1000;
const nid = () => id(++seq);

const saleCall = (sale: Record<string, unknown>, items: unknown[]) =>
  `SELECT public.record_sale(${jsonb(sale)}, ${jsonb(items)})`;
const baseSale = (
  over: Record<string, unknown> = {},
): Record<string, unknown> & { id: string } => ({
  id: nid(),
  shop_id: A,
  total_amount: 200,
  amount_paid: 200,
  payment_method: "cash",
  ...over,
});
const baseItems = (qty = 2, price = 100) => [
  { product_id: P, room_id: RA, quantity: qty, unit_price: price },
];
const stock = () =>
  Number(
    scalar(db, admin, `SELECT quantity FROM public.products WHERE id='${P}'`),
  );
const saleRows = (sid: string) =>
  Number(
    scalar(db, admin, `SELECT count(*) FROM public.sales WHERE id='${sid}'`),
  );
const itemRows = (sid: string) =>
  Number(
    scalar(
      db,
      admin,
      `SELECT count(*) FROM public.sale_items WHERE sale_id='${sid}'`,
    ),
  );
const ledgerRows = (sid: string) =>
  Number(
    scalar(
      db,
      admin,
      `SELECT count(*) FROM public.inventory_movements WHERE reference_id='${sid}' AND movement_type='SALE'`,
    ),
  );
const hashOf = (sid: string) =>
  scalar(
    db,
    admin,
    `SELECT coalesce(payload_hash,'<null>') FROM public.sales WHERE id='${sid}'`,
  );

/** A holds the txn open, B fires while A is mid-flight, B is proven blocked, then A commits. */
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

beforeAll(() => {
  db = createDatabase("salechar_t");
  sql(
    db,
    admin,
    `
    INSERT INTO auth.users(id,email,raw_user_meta_data) VALUES ('${O}','o@t.test','{}'),('${O2}','o2@t.test','{}');
    INSERT INTO public.shops(id,name) VALUES ('${A}','A');
    INSERT INTO public.shop_members(shop_id,user_id,role) VALUES ('${A}','${O}','owner'),('${A}','${O2}','owner');
    INSERT INTO public.rooms(id,shop_id,name) VALUES ('${RA}','${A}','RA');
    INSERT INTO public.products(id,shop_id,room_id,name,sku,category,quantity,price) VALUES ('${P}','${A}','${RA}','Tyre','SKU','T',1000,100);
    INSERT INTO public.inventory_levels(shop_id,room_id,product_id,quantity) VALUES ('${A}','${RA}','${P}',1000) ON CONFLICT DO NOTHING;`,
  );
  // PHASE 1: the previous body (the template database already has the migration applied).
  const r = sql(db, admin, OLD_SALE_BODY);
  if (!r.ok)
    throw new Error(
      `could not reinstall the previous record_sale: ${r.error?.message}`,
    );
});

// ═════════════════════════ PHASE 1 — BEFORE (previous body) ═════════════════════════
const LEGACY = baseSale({ id: id(9001), total_amount: 300, amount_paid: 300 });
const LEGACY_ITEMS = baseItems(3, 100);

describe("BEFORE: record_sale, sequential duplicates (no overlap)", () => {
  it("same id, same payload: the original id comes back, stock moves once", () => {
    const sale = baseSale();
    const s0 = stock();
    expect(scalar(db, user(O), saleCall(sale, baseItems()))).toBe(sale.id);
    expect(scalar(db, user(O), saleCall(sale, baseItems()))).toBe(sale.id);
    expect(stock()).toBe(s0 - 2);
    expect(itemRows(sale.id as string)).toBe(1);
  });

  it("FINDING: same id, DIFFERENT payload: a plain success with the original id (the different payload is silently ignored)", () => {
    const sale = baseSale();
    const s0 = stock();
    expect(scalar(db, user(O), saleCall(sale, baseItems(2, 100)))).toBe(
      sale.id,
    );
    const other = sql(
      db,
      user(O),
      saleCall(
        { ...sale, total_amount: 5000, amount_paid: 5000 },
        baseItems(50, 100),
      ),
    );
    expect(other.ok, JSON.stringify(other)).toBe(true);
    expect(stock()).toBe(s0 - 2);
    expect(
      scalar(
        db,
        admin,
        `SELECT total_amount FROM public.sales WHERE id='${sale.id}'`,
      ),
    ).toBe("200.00");
  });

  it("FINDING: same idempotency_key on a NEW id, different payload: the original sale's id is returned as success", () => {
    const key = `key_${nid()}`;
    const first = baseSale({
      idempotency_key: key,
      total_amount: 100,
      amount_paid: 100,
    });
    expect(scalar(db, user(O), saleCall(first, baseItems(1, 100)))).toBe(
      first.id,
    );
    const s0 = stock();
    const second = baseSale({
      idempotency_key: key,
      total_amount: 900,
      amount_paid: 900,
    });
    const r = sql(db, user(O), saleCall(second, baseItems(9, 100)));
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(r.value).toBe(first.id);
    expect(stock()).toBe(s0);
    expect(saleRows(second.id as string)).toBe(0);
  });

  it("another user reusing the id is the sync conflict (unchanged contract)", () => {
    const sale = baseSale();
    scalar(db, user(O), saleCall(sale, baseItems()));
    const r = sql(db, user(O2), saleCall(sale, baseItems()));
    expect(r.error?.code).toBe("23505");
    expect(r.error?.detail).toBe("sync_conflict");
  });

  it("a sale recorded now is the LEGACY row used in phase 2 (no payload_hash)", () => {
    expect(scalar(db, user(O), saleCall(LEGACY, LEGACY_ITEMS))).toBe(LEGACY.id);
    expect(hashOf(LEGACY.id as string)).toBe("<null>");
  });
});

describe("BEFORE: record_sale, REAL concurrent duplicates (forced overlap, lock-wait proof)", () => {
  it("same id + same payload: the second session blocks, then fails with a RAW unique violation (no sync_conflict detail); nothing applied twice", async () => {
    const sale = baseSale();
    const s0 = stock();
    const { ra, rb } = await overlap(
      saleCall(sale, baseItems()),
      saleCall(sale, baseItems()),
      "cs1",
    );
    expect(ra.ok).toBe(true);
    expect(rb.ok, JSON.stringify(rb)).toBe(false);
    expect(rb.error?.code).toBe("23505");
    expect(rb.error?.message).toMatch(
      /duplicate key value violates unique constraint "sales_pkey"/,
    );
    expect(rb.error?.detail ?? "").not.toBe("sync_conflict");
    expect(stock()).toBe(s0 - 2);
    expect(saleRows(sale.id as string)).toBe(1);
    expect(itemRows(sale.id as string)).toBe(1);
    expect(ledgerRows(sale.id as string)).toBe(1);
  });

  it("same id + DIFFERENT payload: the same raw unique violation; only the first payload is applied", async () => {
    const sale = baseSale();
    const s0 = stock();
    const { ra, rb } = await overlap(
      saleCall(sale, baseItems(2, 100)),
      saleCall(
        { ...sale, total_amount: 5000, amount_paid: 5000 },
        baseItems(50, 100),
      ),
      "cs2",
    );
    expect(ra.ok).toBe(true);
    expect(rb.error?.code).toBe("23505");
    expect(rb.error?.message).toMatch(/sales_pkey/);
    expect(stock()).toBe(s0 - 2);
  });

  it("same idempotency_key on two DIFFERENT ids: the second fails on the key's unique index (raw); one sale only", async () => {
    const key = `key_${nid()}`;
    const s1 = baseSale({ idempotency_key: key });
    const s2 = baseSale({ idempotency_key: key });
    const s0 = stock();
    const { ra, rb } = await overlap(
      saleCall(s1, baseItems()),
      saleCall(s2, baseItems()),
      "cs3",
    );
    expect(ra.ok).toBe(true);
    expect(rb.error?.code).toBe("23505");
    expect(rb.error?.detail ?? "").not.toBe("sync_conflict");
    expect(stock()).toBe(s0 - 2);
    expect(saleRows(s2.id as string)).toBe(0);
  });

  it("control: two overlapping DIFFERENT sales of the same product both succeed and stock is exact (the product lock serializes them)", async () => {
    const s1 = baseSale({ total_amount: 300, amount_paid: 300 });
    const s2 = baseSale({ total_amount: 400, amount_paid: 400 });
    const s0 = stock();
    const a = sqlAsync(
      db,
      user(O),
      `BEGIN; ${saleCall(s1, baseItems(3, 100))}; SELECT pg_sleep(3); COMMIT;`,
      "cs4_a",
    );
    await waitUntilSleeping(db, "cs4_a");
    const b = sqlAsync(db, user(O), saleCall(s2, baseItems(4, 100)), "cs4_b");
    await waitUntilLockWaiting(db, "cs4_b");
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra.ok, JSON.stringify(ra)).toBe(true);
    expect(rb.ok, JSON.stringify(rb)).toBe(true);
    expect(stock()).toBe(s0 - 7);
  });
});

// ═════════════════════════ PHASE 2 — AFTER (the migration) ═════════════════════════
const MISMATCH =
  /^Idempotency conflict: this sale was already recorded with different details/;

describe("AFTER: the migration applies on top of the previous body", () => {
  it("applies cleanly (also a second time) and leaves the legacy sale with a NULL hash", () => {
    const r = sql(db, admin, MIGRATION);
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    expect(sql(db, admin, MIGRATION).ok).toBe(true);
    expect(hashOf(LEGACY.id as string)).toBe("<null>");
  });

  it("the helpers are internal and the RPC grants did not change", () => {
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
        expect(
          scalar(
            db,
            admin,
            `SELECT has_function_privilege('${role}','public.${fn}','EXECUTE')`,
          ),
          `${role} ${fn}`,
        ).toBe("f");
      }
    }
    expect(
      scalar(
        db,
        admin,
        "SELECT has_function_privilege('authenticated','public.record_sale(jsonb,jsonb)','EXECUTE')",
      ),
    ).toBe("t");
    expect(
      scalar(
        db,
        admin,
        "SELECT has_function_privilege('anon','public.record_sale(jsonb,jsonb)','EXECUTE')",
      ),
    ).toBe("f");
  });
});

describe("AFTER: legacy rows (NULL hash) replay exactly as before", () => {
  it("the legacy sale replays with the same payload AND with a different payload (success, original id, nothing applied)", () => {
    const s0 = stock();
    expect(scalar(db, user(O), saleCall(LEGACY, LEGACY_ITEMS))).toBe(LEGACY.id);
    const other = sql(
      db,
      user(O),
      saleCall(
        { ...LEGACY, total_amount: 5000, amount_paid: 5000 },
        baseItems(50, 100),
      ),
    );
    expect(other.ok, JSON.stringify(other)).toBe(true);
    expect(other.value).toBe(LEGACY.id);
    expect(stock()).toBe(s0);
    expect(hashOf(LEGACY.id as string)).toBe("<null>");
  });
});

describe("AFTER: record_sale, sequential duplicates", () => {
  it("a new sale stores a v1 fingerprint; the same payload replays with the original id and moves nothing", () => {
    const sale = baseSale();
    const s0 = stock();
    expect(scalar(db, user(O), saleCall(sale, baseItems()))).toBe(sale.id);
    expect(hashOf(sale.id as string)).toMatch(/^v1:[0-9a-f]{64}$/);
    expect(scalar(db, user(O), saleCall(sale, baseItems()))).toBe(sale.id);
    expect(stock()).toBe(s0 - 2);
  });

  it("same id + DIFFERENT payload: 23505 idempotency_mismatch (not a sync_conflict, not a raw duplicate key); nothing applied", () => {
    const sale = baseSale();
    scalar(db, user(O), saleCall(sale, baseItems(2, 100)));
    const s0 = stock();
    const r = sql(
      db,
      user(O),
      saleCall(
        { ...sale, total_amount: 5000, amount_paid: 5000 },
        baseItems(50, 100),
      ),
    );
    expect(r.error?.code).toBe("23505");
    expect(r.error?.detail).toBe("idempotency_mismatch");
    expect(r.error?.message).toMatch(MISMATCH);
    expect(r.error?.message).not.toMatch(/^Sync conflict:/i);
    expect(r.error?.message).not.toMatch(
      /duplicate key|unique constraint|violates/i,
    );
    expect(stock()).toBe(s0);
    expect(
      scalar(
        db,
        admin,
        `SELECT total_amount FROM public.sales WHERE id='${sale.id}'`,
      ),
    ).toBe("200.00");
  });

  it("every business field counts: quantity, price, payment method, delivery fee/address, an extra line, invoice number", () => {
    const sale = baseSale();
    scalar(db, user(O), saleCall(sale, baseItems(2, 100)));
    const variants: Array<[string, Record<string, unknown>, unknown[]]> = [
      ["quantity", {}, baseItems(3, 100)],
      ["price", { total_amount: 400, amount_paid: 400 }, baseItems(2, 200)],
      ["payment method", { payment_method: "mpesa" }, baseItems()],
      [
        "delivery fee",
        { total_amount: 250, amount_paid: 250, delivery_fee: 50 },
        baseItems(),
      ],
      ["delivery address", { delivery_address: "Somewhere" }, baseItems()],
      [
        "extra line",
        { total_amount: 300, amount_paid: 300 },
        [
          ...baseItems(),
          { product_id: P, room_id: RA, quantity: 1, unit_price: 100 },
        ],
      ],
      ["invoice number", { invoice_number: "INV-OTHER" }, baseItems()],
    ];
    for (const [label, over, items] of variants) {
      const r = sql(db, user(O), saleCall({ ...sale, ...over }, items));
      expect(r.error?.detail, label).toBe("idempotency_mismatch");
    }
  });

  it("same idempotency_key on a NEW id: SAME content returns the ORIGINAL sale (kept), DIFFERENT content is the mismatch (was a silent success)", () => {
    const key = `key_${nid()}`;
    const first = baseSale({
      idempotency_key: key,
      total_amount: 100,
      amount_paid: 100,
    });
    expect(scalar(db, user(O), saleCall(first, baseItems(1, 100)))).toBe(
      first.id,
    );
    const s0 = stock();
    const same = sql(
      db,
      user(O),
      saleCall({ ...first, id: nid() }, baseItems(1, 100)),
    );
    expect(same.ok, JSON.stringify(same)).toBe(true);
    expect(same.value).toBe(first.id);
    const diff = sql(
      db,
      user(O),
      saleCall(
        baseSale({ idempotency_key: key, total_amount: 900, amount_paid: 900 }),
        baseItems(9, 100),
      ),
    );
    expect(diff.error?.detail).toBe("idempotency_mismatch");
    expect(stock()).toBe(s0);
  });

  it("two genuinely separate IDENTICAL sales (different operation ids, different idempotency keys) are two sales and two stock deductions", () => {
    const s0 = stock();
    const lines = () => [
      { id: nid(), product_id: P, room_id: RA, quantity: 2, unit_price: 100 },
    ];
    const one = baseSale({ idempotency_key: `key_${nid()}` });
    const two = baseSale({ idempotency_key: `key_${nid()}` });
    expect(one.id).not.toBe(two.id);
    expect(one.idempotency_key).not.toBe(two.idempotency_key);

    expect(scalar(db, user(O), saleCall(one, lines()))).toBe(one.id);
    expect(scalar(db, user(O), saleCall(two, lines()))).toBe(two.id);

    // two sales, two lines, two ledger entries, stock reduced twice
    expect(saleRows(one.id as string)).toBe(1);
    expect(saleRows(two.id as string)).toBe(1);
    expect(itemRows(one.id as string)).toBe(1);
    expect(itemRows(two.id as string)).toBe(1);
    expect(ledgerRows(one.id as string)).toBe(1);
    expect(ledgerRows(two.id as string)).toBe(1);
    expect(stock()).toBe(s0 - 4);

    // the SAME business content gives the SAME fingerprint (so only the key / id tells them apart)
    expect(hashOf(one.id as string)).toBe(hashOf(two.id as string));
    expect(hashOf(one.id as string)).toMatch(/^v1:[0-9a-f]{64}$/);
  });

  it("two identical sales with different ids and NO keys are also two sales (a key is what makes a resend a replay)", () => {
    const s0 = stock();
    const one = baseSale();
    const two = baseSale();
    expect(scalar(db, user(O), saleCall(one, baseItems()))).toBe(one.id);
    expect(scalar(db, user(O), saleCall(two, baseItems()))).toBe(two.id);
    expect(saleRows(one.id as string) + saleRows(two.id as string)).toBe(2);
    expect(stock()).toBe(s0 - 4);
  });

  it("another user reusing the id is still the sync conflict", () => {
    const sale = baseSale();
    scalar(db, user(O), saleCall(sale, baseItems()));
    const r = sql(db, user(O2), saleCall(sale, baseItems()));
    expect(r.error?.code).toBe("23505");
    expect(r.error?.detail).toBe("sync_conflict");
  });
});

describe("AFTER: online and offline versions of the SAME sale have the SAME fingerprint", () => {
  const H = (sale: unknown, items: unknown) =>
    scalar(
      db,
      admin,
      `SELECT public._sale_payload_hash(${jsonb(sale)}, ${jsonb(items)})`,
    );
  const sale = {
    id: id(9100),
    shop_id: A,
    user_id: O,
    total_amount: 250,
    delivery_fee: 50,
    payment_method: "cash",
    delivery_address: "Gate 4",
    customer_id: null,
    amount_paid: 250,
    created_at: "2026-12-01T10:00:00.000Z",
    invoice_number: "INV-261201-AB12",
  };
  const items = [
    {
      id: id(9101),
      sale_id: sale.id,
      product_id: P,
      variant_id: null,
      room_id: RA,
      quantity: 2,
      unit_price: 100,
      original_price: 100,
      override_reason: null,
    },
    {
      id: id(9102),
      sale_id: sale.id,
      product_id: P,
      variant_id: null,
      room_id: RA,
      quantity: 1,
      unit_price: 0,
      original_price: 100,
      override_reason: "gift",
    },
  ];
  let online = "";
  beforeAll(() => {
    online = H(sale, items);
  });

  it("a fingerprint exists and is the documented v1 shape", () => {
    expect(online).toMatch(/^v1:[0-9a-f]{64}$/);
  });

  it("the flushed (offline) payload adds idempotency_key: same hash", () => {
    expect(H({ ...sale, idempotency_key: id(9999) }, items)).toBe(online);
  });

  it("transport fields never matter: created_at, user_id, device_id, synced, metadata, status", () => {
    expect(
      H(
        {
          ...sale,
          created_at: "2027-01-01T00:00:00Z",
          user_id: O2,
          device_id: "dev-9",
          synced: true,
          metadata: { a: 1 },
          status: "voided",
        },
        items,
      ),
    ).toBe(online);
  });

  it("the operation's own ids do not matter (a regenerated sale id / item ids with the same content)", () => {
    expect(
      H(
        { ...sale, id: id(9200) },
        items.map((i, n) => ({ ...i, id: id(9210 + n), sale_id: id(9200) })),
      ),
    ).toBe(online);
  });

  it('numeric spelling does not matter: 250, 250.0, "250.00"; 2 and "2"', () => {
    expect(
      H(
        {
          ...sale,
          total_amount: "250.00",
          amount_paid: 250.0,
          delivery_fee: 50.0,
        },
        items.map((i) => ({
          ...i,
          quantity: String(i.quantity),
          unit_price: `${i.unit_price}.00`,
        })),
      ),
    ).toBe(online);
  });

  it("the order of the lines, a blank customer / room id (the function reads them as absent) and uuid case do not matter", () => {
    expect(
      H(
        { ...sale, customer_id: "" },
        [...items]
          .reverse()
          .map((i) => ({ ...i, room_id: String(i.room_id).toUpperCase() })),
      ),
    ).toBe(online);
    expect(H({ ...sale, customer_id: "   " }, items)).toBe(online);
  });

  it("text the function STORES RAW is not normalised: padded / blank / absent delivery_address, invoice_number, override_reason are different requests", () => {
    const h = (s: Record<string, unknown>, it: unknown[] = items) =>
      H({ ...sale, ...s }, it);
    const base = h({ delivery_address: "Gate 4" });
    const variants = [
      h({ delivery_address: "  Gate 4 " }),
      h({ delivery_address: "gate 4" }),
      h({ delivery_address: "" }),
      h({ delivery_address: null }),
      h({ invoice_number: "INV-1" }),
      h({ invoice_number: " INV-1" }),
      h({ delivery_address: "Gate 4" }, [
        { ...items[0], override_reason: "" },
        items[1],
      ]),
      h({ delivery_address: "Gate 4" }, [
        { ...items[0], override_reason: " x" },
        items[1],
      ]),
    ];
    for (const v of variants) expect(v).not.toBe(base);
    // JSON null and an absent key ARE the same for the function (->> gives NULL for both)
    const { delivery_address, ...without } = sale;
    void delivery_address;
    expect(H({ ...without, delivery_address: null }, items)).toBe(
      H(without, items),
    );
  });

  it("an integer quantity is read as the function reads it: '2.0' is not 2", () => {
    const q = (v: unknown) => H(sale, [{ ...items[0], quantity: v }, items[1]]);
    expect(q("2")).toBe(q(2));
    expect(q("2.0")).not.toBe(q(2));
  });

  it("amount_paid defaults to the total and payment_method to cash, as the function applies them", () => {
    const { amount_paid, payment_method, ...rest } = sale;
    void amount_paid;
    void payment_method;
    expect(H(rest, items)).toBe(online);
  });

  it("but a business difference changes it: quantity, price, fee, address, line count, method, customer, total", () => {
    const h = (s: Record<string, unknown>, it: unknown[] = items) =>
      H({ ...sale, ...s }, it);
    const distinct = new Set([
      online,
      h({}, [{ ...items[0], quantity: 3 }, items[1]]),
      h({}, [{ ...items[0], unit_price: 101 }, items[1]]),
      h({ delivery_fee: 51 }),
      h({ delivery_address: "Gate 5" }),
      h({}, [items[0]]),
      h({ payment_method: "mpesa" }),
      h({ customer_id: id(9300) }),
      h({ total_amount: 251 }),
    ]);
    expect(distinct.size).toBe(9);
  });

  it("a malformed FIELD gets a fingerprint with an explicit marker (never equal to a valid request's); a malformed top level has none", () => {
    const bad = scalar(
      db,
      admin,
      `SELECT coalesce(public._sale_payload_hash('{"shop_id":"not-a-uuid"}'::jsonb, '[]'::jsonb), '<null>')`,
    );
    expect(bad).toMatch(/^v1:[0-9a-f]{64}$/);
    expect(bad).not.toBe(online);
    expect(
      scalar(
        db,
        admin,
        `SELECT coalesce(public._sale_payload_hash('{}'::jsonb, '{}'::jsonb), '<null>')`,
      ),
    ).toBe("<null>");
    expect(
      scalar(
        db,
        admin,
        `SELECT coalesce(public._sale_payload_hash('[]'::jsonb, '[]'::jsonb), '<null>')`,
      ),
    ).toBe("<null>");
  });

  it("END TO END: recorded online (no key), then re-sent in the offline wire shape (key added): the original id, nothing applied twice", () => {
    const s = baseSale({
      total_amount: 300,
      amount_paid: 300,
      delivery_fee: 0,
      invoice_number: `INV-${nid()}`,
    });
    const its = baseItems(3, 100).map((i) => ({
      ...i,
      id: nid(),
      sale_id: s.id,
      variant_id: null,
      original_price: 100,
      override_reason: null,
    }));
    const s0 = stock();
    expect(scalar(db, user(O), saleCall(s, its))).toBe(s.id);
    const wire = {
      ...s,
      idempotency_key: nid(),
      created_at: "2026-12-01T00:00:00Z",
      user_id: O,
    };
    expect(scalar(db, user(O), saleCall(wire, its))).toBe(s.id);
    expect(stock()).toBe(s0 - 3);
  });
});

describe("AFTER: record_sale, REAL concurrent duplicates (forced overlap, lock-wait proof)", () => {
  it("same id + same payload: BOTH succeed, B gets the ORIGINAL id; applied exactly once", async () => {
    const sale = baseSale();
    const s0 = stock();
    const { ra, rb } = await overlap(
      saleCall(sale, baseItems()),
      saleCall(sale, baseItems()),
      "ca1",
    );
    expect(ra.ok, JSON.stringify(ra)).toBe(true);
    expect(rb.ok, JSON.stringify(rb)).toBe(true);
    expect(rb.value).toBe(sale.id);
    expect(stock()).toBe(s0 - 2);
    expect(saleRows(sale.id as string)).toBe(1);
    expect(itemRows(sale.id as string)).toBe(1);
    expect(ledgerRows(sale.id as string)).toBe(1);
  });

  it("same id + DIFFERENT payload: B gets idempotency_mismatch (never a raw duplicate key); only the first payload is applied", async () => {
    const sale = baseSale();
    const s0 = stock();
    const { ra, rb } = await overlap(
      saleCall(sale, baseItems(2, 100)),
      saleCall(
        { ...sale, total_amount: 5000, amount_paid: 5000 },
        baseItems(50, 100),
      ),
      "ca2",
    );
    expect(ra.ok).toBe(true);
    expect(rb.error?.code).toBe("23505");
    expect(rb.error?.detail).toBe("idempotency_mismatch");
    expect(rb.error?.message).toMatch(MISMATCH);
    expect(stock()).toBe(s0 - 2);
    expect(
      scalar(
        db,
        admin,
        `SELECT total_amount FROM public.sales WHERE id='${sale.id}'`,
      ),
    ).toBe("200.00");
  });

  it("same key on two DIFFERENT ids, SAME content: B gets A's id (the retry semantics are kept); one sale", async () => {
    const key = `key_${nid()}`;
    const s1 = baseSale({ idempotency_key: key });
    const s2 = { ...s1, id: nid() };
    const s0 = stock();
    const { ra, rb } = await overlap(
      saleCall(s1, baseItems()),
      saleCall(s2, baseItems()),
      "ca3",
    );
    expect(ra.ok).toBe(true);
    expect(rb.ok, JSON.stringify(rb)).toBe(true);
    expect(rb.value).toBe(s1.id);
    expect(stock()).toBe(s0 - 2);
    expect(saleRows(s2.id as string)).toBe(0);
  });

  it("same key on two DIFFERENT ids, DIFFERENT content: B gets idempotency_mismatch; one sale", async () => {
    const key = `key_${nid()}`;
    const s1 = baseSale({ idempotency_key: key });
    const s2 = baseSale({
      idempotency_key: key,
      total_amount: 900,
      amount_paid: 900,
    });
    const s0 = stock();
    const { ra, rb } = await overlap(
      saleCall(s1, baseItems()),
      saleCall(s2, baseItems(9, 100)),
      "ca4",
    );
    expect(ra.ok).toBe(true);
    expect(rb.error?.detail).toBe("idempotency_mismatch");
    expect(stock()).toBe(s0 - 2);
    expect(saleRows(s2.id as string)).toBe(0);
  });

  it("ANOTHER user racing the same id: B gets the sync_conflict (not success, not mismatch)", async () => {
    const sale = baseSale();
    const s0 = stock();
    const { ra, rb } = await overlap(
      saleCall(sale, baseItems()),
      saleCall(sale, baseItems()),
      "ca5",
      O2,
    );
    expect(ra.ok).toBe(true);
    expect(rb.error?.code).toBe("23505");
    expect(rb.error?.detail).toBe("sync_conflict");
    expect(stock()).toBe(s0 - 2);
  });

  it("a unique violation that is NOT a duplicate of this id or key (a shared invoice number) is re-raised UNCHANGED", async () => {
    const inv = `INV-DUP-${nid()}`;
    const s1 = baseSale({ invoice_number: inv });
    const s2 = baseSale({ invoice_number: inv });
    const s0 = stock();
    const { ra, rb } = await overlap(
      saleCall(s1, baseItems()),
      saleCall(s2, baseItems()),
      "ca6",
    );
    expect(ra.ok).toBe(true);
    expect(rb.error?.code).toBe("23505");
    expect(rb.error?.message).toMatch(/sales_invoice_number_idx/);
    expect(rb.error?.detail ?? "").not.toBe("idempotency_mismatch");
    expect(rb.error?.detail ?? "").not.toBe("sync_conflict");
    expect(stock()).toBe(s0 - 2);
    expect(saleRows(s2.id as string)).toBe(0);
  });

  it("control: two overlapping DIFFERENT sales still both succeed", async () => {
    const s1 = baseSale({ total_amount: 300, amount_paid: 300 });
    const s2 = baseSale({ total_amount: 400, amount_paid: 400 });
    const s0 = stock();
    const a = sqlAsync(
      db,
      user(O),
      `BEGIN; ${saleCall(s1, baseItems(3, 100))}; SELECT pg_sleep(3); COMMIT;`,
      "ca7_a",
    );
    await waitUntilSleeping(db, "ca7_a");
    const b = sqlAsync(db, user(O), saleCall(s2, baseItems(4, 100)), "ca7_b");
    await waitUntilLockWaiting(db, "ca7_b");
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra.ok).toBe(true);
    expect(rb.ok).toBe(true);
    expect(stock()).toBe(s0 - 7);
  });
});
