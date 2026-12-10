/**
 * 20261203110000_purchasing_hardening: strict money validation (F-1), one
 * rounding policy (F-2/F-3), location-delete protection (F-4), payload-checked
 * idempotency (F-7), set-cost-only-if-unknown (F-6 DB side).
 *
 * Every rejection test calls the RPC DIRECTLY (not the UI) and proves the
 * database is unchanged. LIMIT: PGlite is single-connection, so these do not
 * prove concurrency safety (see the report: needs real PostgreSQL).
 *
 * Run with: npm run test:db
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ID, TestDb } from "./harness";
import { fullChainDb } from "./fullChain";
import { runAs, seedUsers } from "./roleHelpers";

const O = ID(9851);
const A = ID(9860);
const RA = ID(9870),
  RA3 = ID(9871);
const P1 = ID(9880),
  P2 = ID(9881);

let db: TestDb;
let uc = 98500;
const nid = () => ID(uc++);

const call = <T = Record<string, unknown>>(sql: string, p: unknown[] = []) =>
  runAs<T>(db, "authenticated", O, sql, p);
const admin = async <T = Record<string, unknown>>(
  sql: string,
  p: unknown[] = [],
) => (await db.asAdmin(), db.query<T>(sql, p));

const supplier = async () =>
  (
    await call<{ id: string }>("SELECT public.save_supplier($1::jsonb) AS id", [
      JSON.stringify({ shop_id: A, name: "S" + nid() }),
    ])
  ).rows?.[0]?.id;

const savePurchase = (
  sup: string,
  p: Record<string, unknown>,
  items: unknown[],
  loc = RA,
) =>
  call<{ id: string }>(
    "SELECT public.save_purchase($1::jsonb, $2::jsonb) AS id",
    [
      JSON.stringify({
        shop_id: A,
        supplier_id: sup,
        location_id: loc,
        status: "ordered",
        ...p,
      }),
      JSON.stringify(items),
    ],
  );
const receive = (po: string, lines: unknown[], receiptId = nid()) =>
  call<{ s: string }>(
    "SELECT public.receive_purchase($1,$2,$3,$4::jsonb) AS s",
    [A, po, receiptId, JSON.stringify(lines)],
  );
const pay = (o: Record<string, unknown>) =>
  call<{ id: string }>(
    "SELECT public.record_supplier_payment($1::jsonb) AS id",
    [JSON.stringify({ id: nid(), shop_id: A, method: "cash", ...o })],
  );

const counts = async () =>
  (
    await admin<Record<string, number>>(
      `SELECT (SELECT count(*) FROM public.purchase_orders)::int po, (SELECT count(*) FROM public.po_items)::int items,
            (SELECT count(*) FROM public.supplier_payments)::int pay, (SELECT count(*) FROM public.purchase_receipts)::int rc,
            (SELECT count(*) FROM public.inventory_movements)::int mv, (SELECT count(*) FROM public.inventory_costs)::int costs`,
    )
  )[0];
const poRow = async (id: string) =>
  (
    await admin<Record<string, string>>(
      "SELECT subtotal::text, discount::text, tax::text, other_charges::text, grand_total::text, status::text FROM public.purchase_orders WHERE id=$1",
      [id],
    )
  )[0];
const itemRows = (id: string) =>
  admin<{
    unit_cost: string;
    discount: string;
    line_total: string;
    id: string;
  }>(
    "SELECT id, unit_cost::text, discount::text, line_total::text FROM public.po_items WHERE po_id=$1 ORDER BY id",
    [id],
  );
const costOf = async (room: string, pid: string) => {
  const r = await admin<{ c: string }>(
    "SELECT avg_cost::text c FROM public.inventory_costs WHERE room_id=$1 AND product_id=$2",
    [room, pid],
  );
  return r[0] ? r[0].c : null;
};

beforeAll(async () => {
  db = await fullChainDb();
  await seedUsers(db, [[O, "o@t.test"]]);
  await db.exec(`
    INSERT INTO public.shops (id,name) VALUES ('${A}','A');
    INSERT INTO public.shop_members (shop_id,user_id,role) VALUES ('${A}','${O}','owner');
    INSERT INTO public.rooms (id,shop_id,name) VALUES ('${RA}','${A}','Main'),('${RA3}','${A}','Annex');
    INSERT INTO public.products (id,shop_id,room_id,name,sku,category,quantity,price) VALUES
      ('${P1}','${A}','${RA}','Tyre','H-1','Tyres',0,5000),('${P2}','${A}','${RA}','Battery','H-2','Batteries',0,7000);`);
}, 300_000);
afterAll(async () => db?.close());

describe("F-1: invalid financial values are rejected in the database", () => {
  it("valid monetary values are saved and reconcile", async () => {
    const s = (await supplier())!;
    const r = await savePurchase(
      s,
      { discount: 10, tax: "16.50", other_charges: 5 },
      [
        { product_id: P1, quantity: 4, unit_cost: "250.25", discount: 1 },
        { product_id: P2, quantity: 2, unit_cost: 99.99 },
      ],
    );
    expect(r.error).toBeUndefined();
    const po = await poRow(r.rows![0].id);
    // lines: 1001.00-1.00 = 1000.00 ; 199.98 ; subtotal 1199.98 ; total 1199.98-10+16.5+5 = 1211.48
    expect(po.subtotal).toBe("1199.98");
    expect(po.grand_total).toBe("1211.48");
    const items = await itemRows(r.rows![0].id);
    expect(items.reduce((a, i) => a + Number(i.line_total), 0).toFixed(2)).toBe(
      po.subtotal,
    );
  });

  const bad: [string, Record<string, unknown>, RegExp][] = [
    ["NaN tax", { tax: "NaN" }, /Tax is not a valid number/],
    [
      "NaN other charges",
      { other_charges: "NaN" },
      /other charges is not a valid number/,
    ],
    ["NaN discount", { discount: "NaN" }, /Discount is not a valid number/],
    ["Infinity tax", { tax: "Infinity" }, /Tax is not a valid number/],
    ["-Infinity tax", { tax: "-Infinity" }, /Tax cannot be negative/],
    ["exponent tax", { tax: "1e5" }, /Tax is not a valid number/],
    ["negative tax", { tax: -1 }, /Tax cannot be negative/],
    ["negative other charges", { other_charges: -0.01 }, /cannot be negative/],
    ["3-decimal tax", { tax: "1.005" }, /at most 2 decimal places/],
    ["huge tax", { tax: "1000000000000" }, /too large/],
    ["text tax", { tax: "abc" }, /not a valid number/],
    ["discount above subtotal", { discount: 999999 }, /more than the subtotal/],
  ];
  for (const [name, hdr, re] of bad) {
    it(`rejects ${name} and changes nothing`, async () => {
      const s = (await supplier())!;
      const before = await counts();
      const r = await savePurchase(s, hdr, [
        { product_id: P1, quantity: 1, unit_cost: 10 },
      ]);
      expect(r.error).toMatch(re);
      expect(await counts()).toEqual(before);
    });
  }

  const badItems: [string, Record<string, unknown>, RegExp][] = [
    ["NaN unit cost", { unit_cost: "NaN" }, /Unit cost is not a valid number/],
    [
      "Infinity unit cost",
      { unit_cost: "Infinity" },
      /Unit cost is not a valid number/,
    ],
    ["negative unit cost", { unit_cost: -1 }, /cannot be negative/],
    ["missing unit cost", { unit_cost: null }, /Unit cost is required/],
    [
      "NaN item discount",
      { unit_cost: 10, discount: "NaN" },
      /Item discount is not a valid number/,
    ],
    [
      "item discount above line",
      { unit_cost: 10, discount: 11 },
      /Item discount cannot be more/,
    ],
    [
      "5-decimal unit cost",
      { unit_cost: "1.00001" },
      /at most 4 decimal places/,
    ],
    ["fractional quantity", { unit_cost: 10, quantity: 1.5 }, /whole number/],
    ["zero quantity", { unit_cost: 10, quantity: 0 }, /between 1 and/],
    ["negative quantity", { unit_cost: 10, quantity: -2 }, /whole number/],
    ["huge quantity", { unit_cost: 10, quantity: 2000000 }, /between 1 and/],
  ];
  for (const [name, item, re] of badItems) {
    it(`rejects ${name} and changes nothing`, async () => {
      const s = (await supplier())!;
      const before = await counts();
      const r = await savePurchase(s, {}, [
        { product_id: P1, quantity: 1, ...item },
      ]);
      expect(r.error).toMatch(re);
      expect(await counts()).toEqual(before);
    });
  }

  it("a bad second line rolls back the whole purchase (atomic)", async () => {
    const s = (await supplier())!;
    const before = await counts();
    const r = await savePurchase(s, {}, [
      { product_id: P1, quantity: 1, unit_cost: 10 },
      { product_id: P2, quantity: 1, unit_cost: "NaN" },
    ]);
    expect(r.error).toBeDefined();
    expect(await counts()).toEqual(before);
  });

  it("invalid payment amounts are rejected and record nothing", async () => {
    const s = (await supplier())!;
    const po = (
      await savePurchase(s, {}, [
        { product_id: P1, quantity: 1, unit_cost: 100 },
      ])
    ).rows![0].id;
    const before = await counts();
    const cases: [unknown, RegExp][] = [
      ["NaN", /not a valid number/],
      ["Infinity", /not a valid number/],
      ["-Infinity", /cannot be negative/],
      [-5, /cannot be negative/],
      [0, /greater than zero/],
      ["0.00", /greater than zero/],
      ["1.005", /at most 2 decimal places/],
      ["1e2", /not a valid number/],
      ["abc", /not a valid number/],
      [null, /required/],
      ["1000000000000", /too large/],
      [100.01, /more than/],
    ];
    for (const [amount, re] of cases) {
      const r = await pay({ supplier_id: s, purchase_id: po, amount });
      expect(r.error, String(amount)).toMatch(re);
    }
    expect(await counts()).toEqual(before);
    // still payable afterwards, and the balance is finite
    expect(
      (await pay({ supplier_id: s, purchase_id: po, amount: "100.00" })).error,
    ).toBeUndefined();
    // paid in advance on an ORDERED purchase => balance is -100 (prepaid); receiving the goods settles it to 0
    expect(
      (
        await receive(po, [
          { item_id: (await itemRows(po))[0].id, quantity: 1 },
        ])
      ).error,
    ).toBeUndefined();
    const sum = await call<{ outstanding: string }>(
      "SELECT outstanding::text FROM public.get_supplier_summaries($1) WHERE supplier_id=$2",
      [A, s],
    );
    expect(sum.rows![0].outstanding).toBe("0.00");
  });

  it("a NaN can no longer be stored even by a privileged direct INSERT (CHECK constraints)", async () => {
    const s = (await supplier())!;
    const po = (
      await savePurchase(s, {}, [{ product_id: P1, quantity: 1, unit_cost: 5 }])
    ).rows![0].id;
    await expect(
      admin(
        "UPDATE public.purchase_orders SET tax = 'NaN', grand_total = 'NaN' WHERE id=$1",
        [po],
      ),
    ).rejects.toThrow();
    await expect(
      admin("UPDATE public.po_items SET unit_cost = 'NaN' WHERE po_id=$1", [
        po,
      ]),
    ).rejects.toThrow();
  });
});

describe("F-2/F-3: one rounding policy", () => {
  const one = async (
    qty: number,
    unit_cost: string | number,
    extra: Record<string, unknown> = {},
  ) => {
    const s = (await supplier())!;
    return savePurchase(s, {}, [
      { product_id: P1, quantity: qty, unit_cost, ...extra },
    ]);
  };

  it("10.005 is kept at 4 decimals; the line total rounds half away from zero to 10.01", async () => {
    const r = await one(1, "10.005");
    expect(r.error).toBeUndefined();
    const [it] = await itemRows(r.rows![0].id);
    expect(it.unit_cost).toBe("10.0050");
    expect(it.line_total).toBe("10.01");
    expect((await poRow(r.rows![0].id)).subtotal).toBe("10.01");
  });
  it("0.004 x 1 is REJECTED (would become a zero-cost item)", async () => {
    const before = await counts();
    const r = await one(1, "0.004");
    expect(r.error).toMatch(/too small/);
    expect(await counts()).toEqual(before);
  });
  it("0.004 x 1000 = 4.00 is accepted and costs 0.004 per unit", async () => {
    const r = await one(1000, "0.004");
    expect(r.error).toBeUndefined();
    const [it] = await itemRows(r.rows![0].id);
    expect(it.unit_cost).toBe("0.0040");
    expect(it.line_total).toBe("4.00");
  });
  it("0.005 x 1 rounds to 0.01 (not zero)", async () => {
    const r = await one(1, "0.005");
    expect(r.error).toBeUndefined();
    expect((await itemRows(r.rows![0].id))[0].line_total).toBe("0.01");
  });
  it("100.999 x 3 = 302.997 -> 303.00", async () => {
    const r = await one(3, "100.999");
    expect(r.error).toBeUndefined();
    expect((await itemRows(r.rows![0].id))[0].line_total).toBe("303.00");
    expect((await poRow(r.rows![0].id)).grand_total).toBe("303.00");
  });
  it("a zero unit cost stays a legitimate known zero (free item)", async () => {
    const r = await one(2, 0);
    expect(r.error).toBeUndefined();
    expect((await itemRows(r.rows![0].id))[0].line_total).toBe("0.00");
  });
  it("large valid values work; one cent over the ceiling is refused", async () => {
    const ok = await one(1000, "999999999");
    expect(ok.error).toBeUndefined();
    expect((await poRow(ok.rows![0].id)).grand_total).toBe("999999999000.00");
    const before = await counts();
    const over = await one(1001, "999999999");
    expect(over.error).toMatch(/too large/);
    expect(await counts()).toEqual(before);
  });
  it("multiple lines: stored lines always sum to the header, grand total = subtotal - discount + tax + other", async () => {
    const s = (await supplier())!;
    const r = await savePurchase(
      s,
      { discount: "0.03", tax: "1.11", other_charges: "2.22" },
      [
        { product_id: P1, quantity: 3, unit_cost: "10.005" }, // 30.015 -> 30.02
        { product_id: P2, quantity: 7, unit_cost: "0.3333" }, // 2.3331 -> 2.33
        { product_id: P2, quantity: 1, unit_cost: "0.005" }, // 0.01
      ],
    );
    expect(r.error).toBeUndefined();
    const po = await poRow(r.rows![0].id);
    const items = await itemRows(r.rows![0].id);
    expect(items.map((i) => i.line_total).sort()).toEqual([
      "0.01",
      "2.33",
      "30.02",
    ]);
    expect(po.subtotal).toBe("32.36");
    expect(po.grand_total).toBe("35.66"); // 32.36 - 0.03 + 1.11 + 2.22
  });
  it("the stored-total CHECKs make a mismatched header impossible", async () => {
    const s = (await supplier())!;
    const po = (
      await savePurchase(s, {}, [{ product_id: P1, quantity: 1, unit_cost: 5 }])
    ).rows![0].id;
    await expect(
      admin(
        "UPDATE public.purchase_orders SET grand_total = grand_total + 1 WHERE id=$1",
        [po],
      ),
    ).rejects.toThrow();
    await expect(
      admin(
        "UPDATE public.po_items SET line_total = line_total + 1 WHERE po_id=$1",
        [po],
      ),
    ).rejects.toThrow();
  });
  it("receiving costs stock at line_total / quantity, 4 decimals", async () => {
    const s = (await supplier())!;
    const po = (
      await savePurchase(s, {}, [
        { product_id: P2, quantity: 3, unit_cost: "33.3333" },
      ])
    ).rows![0].id;
    expect(
      (
        await receive(po, [
          { item_id: (await itemRows(po))[0].id, quantity: 3 },
        ])
      ).error,
    ).toBeUndefined();
    expect(await costOf(RA, P2)).toBe("33.3333");
  });
  it("the discount flows into the item cost: 10 x 100 - 100 discount = 90 per unit", async () => {
    const pid = nid();
    await admin(
      "INSERT INTO public.products (id,shop_id,room_id,name,sku,category,quantity,price) VALUES ($1,$2,$3,'Fresh','H-20','Tyres',0,10)",
      [pid, A, RA],
    );
    const s = (await supplier())!;
    const po = (
      await savePurchase(s, {}, [
        { product_id: pid, quantity: 10, unit_cost: 100, discount: 100 },
      ])
    ).rows![0].id;
    expect(
      (
        await receive(po, [
          { item_id: (await itemRows(po))[0].id, quantity: 10 },
        ])
      ).error,
    ).toBeUndefined();
    expect(await costOf(RA, pid)).toBe("90.0000");
  });
});

describe("F-4: purchase locations are protected", () => {
  const roomOf = (room: string) =>
    admin("DELETE FROM public.rooms WHERE id=$1", [room]);
  const mk = async (room: string) => {
    await admin(
      "INSERT INTO public.rooms (id,shop_id,name) VALUES ($1,$2,$3)",
      [room, A, "R" + room.slice(-4)],
    );
  };

  it("a location with an ordered purchase cannot be deleted; the purchase keeps its destination", async () => {
    const room = nid();
    await mk(room);
    const s = (await supplier())!;
    const po = (
      await savePurchase(
        s,
        {},
        [{ product_id: P1, quantity: 1, unit_cost: 5 }],
        room,
      )
    ).rows![0].id;
    await expect(roomOf(room)).rejects.toThrow(/used by purchases/);
    const r = await admin<{ location_id: string; location_name: string }>(
      "SELECT location_id, location_name FROM public.purchase_orders WHERE id=$1",
      [po],
    );
    expect(r[0].location_id).toBe(room);
    expect(r[0].location_name).toBeTruthy();
  });
  it("a location of a RECEIVED purchase cannot be deleted either (history keeps its place)", async () => {
    const room = nid();
    await mk(room);
    const s = (await supplier())!;
    const po = (
      await savePurchase(
        s,
        {},
        [{ product_id: P1, quantity: 1, unit_cost: 5 }],
        room,
      )
    ).rows![0].id;
    expect(
      (
        await receive(po, [
          { item_id: (await itemRows(po))[0].id, quantity: 1 },
        ])
      ).error,
    ).toBeUndefined();
    await expect(roomOf(room)).rejects.toThrow();
  });
  it("only after the purchase is cancelled can the empty location go, and its name is preserved", async () => {
    const room = nid();
    await mk(room);
    const s = (await supplier())!;
    const po = (
      await savePurchase(
        s,
        {},
        [{ product_id: P1, quantity: 1, unit_cost: 5 }],
        room,
      )
    ).rows![0].id;
    expect(
      (
        await call("SELECT public.set_purchase_status($1,$2,'cancelled')", [
          A,
          po,
        ])
      ).error,
    ).toBeUndefined();
    await roomOf(room);
    const r = await admin<{
      location_id: string | null;
      location_name: string;
    }>(
      "SELECT location_id, location_name FROM public.purchase_orders WHERE id=$1",
      [po],
    );
    expect(r[0].location_id).toBeNull();
    expect(r[0].location_name).toMatch(/^R/);
  });
  it("rooms with no purchases delete exactly as before", async () => {
    const room = nid();
    await mk(room);
    await expect(roomOf(room)).resolves.toBeDefined();
  });
});

describe("F-7: idempotency checks the payload", () => {
  it("receipt: same id + same lines returns the original result; no duplicate stock", async () => {
    const s = (await supplier())!;
    const po = (
      await savePurchase(s, {}, [
        { product_id: P1, quantity: 10, unit_cost: 5 },
      ])
    ).rows![0].id;
    const item = (await itemRows(po))[0].id;
    const rid = nid();
    expect(
      (await receive(po, [{ item_id: item, quantity: 4 }], rid)).rows![0].s,
    ).toBe("partial");
    const mv = (await counts()).mv;
    const again = await receive(po, [{ item_id: item, quantity: 4 }], rid);
    expect(again.error).toBeUndefined();
    expect(again.rows![0].s).toBe("partial");
    expect((await counts()).mv).toBe(mv);
  });
  it("receipt: same id + different quantity is REJECTED and nothing changes", async () => {
    const s = (await supplier())!;
    const po = (
      await savePurchase(s, {}, [
        { product_id: P1, quantity: 10, unit_cost: 5 },
      ])
    ).rows![0].id;
    const item = (await itemRows(po))[0].id;
    const rid = nid();
    expect(
      (await receive(po, [{ item_id: item, quantity: 3 }], rid)).error,
    ).toBeUndefined();
    const before = await counts();
    const r = await receive(po, [{ item_id: item, quantity: 5 }], rid);
    expect(r.error).toMatch(/already recorded with different quantities/);
    expect(await counts()).toEqual(before);
  });
  it("receipt: line order does not change the fingerprint", async () => {
    const s = (await supplier())!;
    const po = (
      await savePurchase(s, {}, [
        { product_id: P1, quantity: 5, unit_cost: 5 },
        { product_id: P2, quantity: 5, unit_cost: 5 },
      ])
    ).rows![0].id;
    const [i1, i2] = (await itemRows(po)).map((i) => i.id);
    const rid = nid();
    expect(
      (
        await receive(
          po,
          [
            { item_id: i1, quantity: 1 },
            { item_id: i2, quantity: 2 },
          ],
          rid,
        )
      ).error,
    ).toBeUndefined();
    expect(
      (
        await receive(
          po,
          [
            { item_id: i2, quantity: 2 },
            { item_id: i1, quantity: 1 },
          ],
          rid,
        )
      ).error,
    ).toBeUndefined();
  });
  it("receipt: an id owned by another purchase is a conflict, not a replay", async () => {
    const s = (await supplier())!;
    const a = (
      await savePurchase(s, {}, [{ product_id: P1, quantity: 5, unit_cost: 5 }])
    ).rows![0].id;
    const b = (
      await savePurchase(s, {}, [{ product_id: P1, quantity: 5, unit_cost: 5 }])
    ).rows![0].id;
    const rid = nid();
    expect(
      (
        await receive(
          a,
          [{ item_id: (await itemRows(a))[0].id, quantity: 1 }],
          rid,
        )
      ).error,
    ).toBeUndefined();
    expect(
      (
        await receive(
          b,
          [{ item_id: (await itemRows(b))[0].id, quantity: 1 }],
          rid,
        )
      ).error,
    ).toMatch(/already used by another purchase/);
  });
  it("payment: same id + same payload returns the same payment once", async () => {
    const s = (await supplier())!;
    const po = (
      await savePurchase(s, {}, [
        { product_id: P1, quantity: 1, unit_cost: 100 },
      ])
    ).rows![0].id;
    const id = nid();
    const p = {
      id,
      supplier_id: s,
      purchase_id: po,
      amount: "40.00",
      paid_on: "2026-12-01",
      reference: "TX1",
    };
    expect((await pay(p)).rows![0].id).toBe(id);
    const n = (await counts()).pay;
    expect((await pay(p)).rows![0].id).toBe(id);
    expect((await counts()).pay).toBe(n);
  });
  it("payment: same id + different amount / method / purchase is REJECTED", async () => {
    const s = (await supplier())!;
    const po = (
      await savePurchase(s, {}, [
        { product_id: P1, quantity: 1, unit_cost: 100 },
      ])
    ).rows![0].id;
    const id = nid();
    const p = {
      id,
      supplier_id: s,
      purchase_id: po,
      amount: "40.00",
      paid_on: "2026-12-01",
    };
    expect((await pay(p)).error).toBeUndefined();
    const before = await counts();
    expect((await pay({ ...p, amount: "50.00" })).error).toMatch(
      /different payment/,
    );
    expect((await pay({ ...p, method: "bank" })).error).toMatch(
      /different payment/,
    );
    expect((await pay({ ...p, purchase_id: null })).error).toMatch(
      /different payment/,
    );
    expect(await counts()).toEqual(before);
    const r = await admin<{ amount: string }>(
      "SELECT amount::text FROM public.supplier_payments WHERE id=$1",
      [id],
    );
    expect(r[0].amount).toBe("40.00");
  });
});

describe("F-6 (database side): set cost only when unknown", () => {
  it("records the cost when unknown, keeps an existing average otherwise", async () => {
    const pid = nid();
    await admin(
      "INSERT INTO public.products (id,shop_id,room_id,name,sku,category,quantity,price) VALUES ($1,$2,$3,'Rim','H-9','Rims',0,10)",
      [pid, A, RA],
    );
    const first = await call<{ r: boolean }>(
      "SELECT public.set_inventory_cost_if_unknown($1,$2,$3,NULL,$4) AS r",
      [A, RA, pid, 1500],
    );
    expect(first.rows![0].r).toBe(true);
    expect(await costOf(RA, pid)).toBe("1500.0000");
    const second = await call<{ r: boolean }>(
      "SELECT public.set_inventory_cost_if_unknown($1,$2,$3,NULL,$4) AS r",
      [A, RA, pid, 9999],
    );
    expect(second.rows![0].r).toBe(false);
    expect(await costOf(RA, pid)).toBe("1500.0000");
  });
  it("rejects NaN / negative / too many decimals, and sets are per location", async () => {
    const pid = nid();
    await admin(
      "INSERT INTO public.products (id,shop_id,room_id,name,sku,category,quantity,price) VALUES ($1,$2,$3,'Rim2','H-10','Rims',0,10)",
      [pid, A, RA],
    );
    for (const c of ["NaN", -1, "1.00001"]) {
      expect(
        (
          await call(
            "SELECT public.set_inventory_cost_if_unknown($1,$2,$3,NULL,$4)",
            [A, RA, pid, c],
          )
        ).error,
        String(c),
      ).toBeDefined();
    }
    expect(
      (
        await call(
          "SELECT public.set_inventory_cost_if_unknown($1,$2,$3,NULL,$4)",
          [A, RA3, pid, 20],
        )
      ).error,
    ).toBeUndefined();
    expect(await costOf(RA3, pid)).toBe("20.0000");
    expect(await costOf(RA, pid)).toBeNull();
  });
});
