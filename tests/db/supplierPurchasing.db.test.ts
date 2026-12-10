/**
 * 20261203090000 + 20261203100000: optional cost price, suppliers, purchases,
 * receiving with weighted-average cost, supplier payments.
 *
 * Runs on the FULL migration chain (PGlite). LIMIT: PGlite has one connection, so
 * concurrency is covered by the locking design (purchase row, supplier row,
 * product row, deterministic order) and replay tests, not by parallel sessions.
 *
 * Run with: npm run test:db
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ID, TestDb } from "./harness";
import { fullChainDb } from "./fullChain";
import { runAs, seedUsers } from "./roleHelpers";

const O = ID(9801); // owner of A and B
const S = ID(9802); // staff of A
const OB = ID(9803); // owner of B only
const ADM = ID(9804); // platform admin
const A = ID(9810),
  B = ID(9811);
const RA = ID(9820),
  RA2 = ID(9821),
  RB = ID(9822);
const PA = ID(9830),
  PSZ = ID(9831),
  VSZ = ID(9832),
  PB = ID(9833);

let db: TestDb;
let uc = 99000;
const nid = () => ID(uc++);

const call = <T = Record<string, unknown>>(
  user: string,
  sql: string,
  p: unknown[] = [],
) => runAs<T>(db, "authenticated", user, sql, p);
const admin = async <T = Record<string, unknown>>(
  sql: string,
  p: unknown[] = [],
) => (await db.asAdmin(), db.query<T>(sql, p));

const saveSupplier = (user: string, o: Record<string, unknown>) =>
  call<{ id: string }>(user, "SELECT public.save_supplier($1::jsonb) AS id", [
    JSON.stringify({ shop_id: A, name: "Acme " + nid(), ...o }),
  ]);
const savePurchase = (
  user: string,
  p: Record<string, unknown>,
  items: unknown[],
) =>
  call<{ id: string }>(
    user,
    "SELECT public.save_purchase($1::jsonb, $2::jsonb) AS id",
    [
      JSON.stringify({ shop_id: A, location_id: RA, status: "ordered", ...p }),
      JSON.stringify(items),
    ],
  );
const receive = (
  user: string,
  po: string,
  lines: unknown[],
  receiptId = nid(),
  shop = A,
) =>
  call<{ s: string }>(
    user,
    "SELECT public.receive_purchase($1,$2,$3,$4::jsonb) AS s",
    [shop, po, receiptId, JSON.stringify(lines)],
  );
const pay = (user: string, o: Record<string, unknown>) =>
  call<{ id: string }>(
    user,
    "SELECT public.record_supplier_payment($1::jsonb) AS id",
    [JSON.stringify({ id: nid(), shop_id: A, method: "cash", ...o })],
  );
const setCost = (
  user: string,
  room: string,
  pid: string,
  vid: string | null,
  cost: number | null,
) =>
  call(user, "SELECT public.set_inventory_cost($1,$2,$3,$4,$5)", [
    A,
    room,
    pid,
    vid,
    cost,
  ]);

const levelQty = async (room: string, pid: string, vid: string | null = null) =>
  Number(
    (
      await admin<{ q: number }>(
        "SELECT COALESCE(sum(quantity),0)::int q FROM public.inventory_levels WHERE room_id=$1 AND product_id=$2 AND variant_id IS NOT DISTINCT FROM $3::uuid",
        [room, pid, vid],
      )
    )[0].q,
  );
const costOf = async (room: string, pid: string, vid: string | null = null) => {
  const r = await admin<{ c: string }>(
    "SELECT avg_cost::text c FROM public.inventory_costs WHERE room_id=$1 AND product_id=$2 AND variant_id IS NOT DISTINCT FROM $3::uuid",
    [room, pid, vid],
  );
  return r[0] ? Number(r[0].c) : null;
};
const itemsOf = (po: string) =>
  admin<{ id: string; qty_received: number }>(
    "SELECT id, qty_received FROM public.po_items WHERE po_id=$1 ORDER BY id",
    [po],
  );
const status = async (po: string) =>
  (
    await admin<{ s: string }>(
      "SELECT status::text s FROM public.purchase_orders WHERE id=$1",
      [po],
    )
  )[0].s;

/** Stock a product through the existing manual path (no supplier, no cost). */
const manualStock = (
  pid: string,
  room: string,
  qty: number,
  vid: string | null = null,
) =>
  call(O, "SELECT public.record_inventory_movement($1::jsonb)", [
    JSON.stringify({
      shop_id: A,
      product_id: pid,
      variant_id: vid,
      location_id: room,
      quantity: qty,
      movement_type: "RESTOCK",
      idempotency_key: "adj_" + nid(),
    }),
  ]);

beforeAll(async () => {
  db = await fullChainDb();
  await seedUsers(db, [
    [O, "o@t.test"],
    [S, "s@t.test"],
    [OB, "ob@t.test"],
  ]);
  await db.exec(`
    INSERT INTO public.shops (id,name) VALUES ('${A}','A'),('${B}','B');
    INSERT INTO public.shop_members (shop_id,user_id,role) VALUES
      ('${A}','${O}','owner'),('${B}','${O}','owner'),('${A}','${S}','staff'),('${B}','${OB}','owner');
    INSERT INTO public.rooms (id,shop_id,name) VALUES ('${RA}','${A}','RA'),('${RA2}','${A}','RA2'),('${RB}','${B}','RB');
    INSERT INTO public.products (id,shop_id,room_id,name,sku,category,quantity,price) VALUES
      ('${PA}','${A}','${RA}','Tyre','SKU-A','Tyres',0,5000),('${PSZ}','${A}','${RA}','Battery','SKU-SZ','Batteries',0,7000),
      ('${PB}','${B}','${RB}','B tyre','SKU-B','Tyres',0,100);
    INSERT INTO public.product_variants (id,product_id,size,quantity) VALUES ('${VSZ}','${PSZ}','70Ah',0);`);
}, 300_000);
afterAll(async () => db?.close());

describe("existing data safety", () => {
  it("adds no column to products / variants / levels (staff-readable tables)", async () => {
    const cols = await admin<{ c: string }>(
      "SELECT column_name c FROM information_schema.columns WHERE table_schema='public' AND table_name IN ('products','product_variants','inventory_levels') AND column_name ~* 'cost'",
    );
    expect(cols).toEqual([]);
  });
  it("manual stock works with no supplier, no purchase and no cost", async () => {
    const r = await manualStock(PA, RA, 10);
    expect(r.error).toBeUndefined();
    expect(await levelQty(RA, PA)).toBe(10);
    expect(await costOf(RA, PA)).toBeNull(); // unknown, NOT zero
  });
  it("selling price is untouched by cost / purchases", async () => {
    expect(
      Number(
        (
          await admin<{ p: string }>(
            "SELECT price::text p FROM public.products WHERE id=$1",
            [PA],
          )
        )[0].p,
      ),
    ).toBe(5000);
  });
});

describe("optional cost price", () => {
  it("owner sets an opening cost per location; locations are independent", async () => {
    expect((await setCost(O, RA, PA, null, 8000)).error).toBeUndefined();
    expect(await costOf(RA, PA)).toBe(8000);
    expect(await costOf(RA2, PA)).toBeNull();
  });
  it("NULL clears the cost (back to unknown)", async () => {
    await setCost(O, RA2, PA, null, 100);
    await setCost(O, RA2, PA, null, null);
    expect(await costOf(RA2, PA)).toBeNull();
  });
  it("staff cannot set or read cost; negative and foreign rows are refused", async () => {
    expect((await setCost(S, RA, PA, null, 1)).error).toMatch(/Only owners/);
    expect(
      (await call(S, "SELECT * FROM public.inventory_costs")).rows,
    ).toEqual([]);
    expect((await setCost(O, RA, PA, null, -5)).error).toMatch(
      /cannot be negative/,
    );
    expect((await setCost(O, RB, PA, null, 5)).error).toMatch(
      /Location does not belong/,
    );
    expect(
      (
        await call(O, "SELECT public.set_inventory_cost($1,$2,$3,NULL,5)", [
          A,
          RA,
          PB,
        ])
      ).error,
    ).toMatch(/Product not found/);
  });
});

describe("suppliers", () => {
  it("owner creates and edits; name required; duplicate name refused", async () => {
    const r = await saveSupplier(O, { name: "Tyre Wholesale", phone: "0700" });
    expect(r.error).toBeUndefined();
    const id = r.rows![0].id;
    expect(
      (
        await saveSupplier(O, {
          id,
          name: "Tyre Wholesale Ltd",
          is_active: true,
        })
      ).error,
    ).toBeUndefined();
    expect(
      (
        await admin<{ name: string }>(
          "SELECT name FROM public.suppliers WHERE id=$1",
          [id],
        )
      )[0].name,
    ).toBe("Tyre Wholesale Ltd");
    expect((await saveSupplier(O, { name: "  " })).error).toMatch(
      /name is required/,
    );
    expect(
      (await saveSupplier(O, { name: "tyre wholesale ltd" })).error,
    ).toMatch(/already exists/);
  });
  it("staff cannot create or read; other tenants cannot touch or read", async () => {
    const id = (await saveSupplier(O, {})).rows![0].id;
    expect((await saveSupplier(S, {})).error).toMatch(/Only owners/);
    expect((await call(S, "SELECT id FROM public.suppliers")).rows).toEqual([]);
    expect(
      (await call(OB, "SELECT id FROM public.suppliers WHERE id=$1", [id]))
        .rows,
    ).toEqual([]);
    expect(
      (
        await call(OB, "SELECT public.save_supplier($1::jsonb)", [
          JSON.stringify({ id, shop_id: B, name: "hijack" }),
        ])
      ).error,
    ).toBeDefined();
    expect(
      (
        await call(OB, "SELECT public.save_supplier($1::jsonb)", [
          JSON.stringify({ id, shop_id: A, name: "hijack" }),
        ])
      ).error,
    ).toMatch(/Only owners/);
    expect(
      (
        await admin<{ name: string }>(
          "SELECT name FROM public.suppliers WHERE id=$1",
          [id],
        )
      )[0].name,
    ).not.toBe("hijack");
  });
  it("direct table writes are refused", async () => {
    expect(
      (
        await call(
          O,
          "INSERT INTO public.suppliers (shop_id,name) VALUES ($1,'x')",
          [A],
        )
      ).error,
    ).toBeDefined();
    expect(
      (await call(O, "UPDATE public.purchase_orders SET grand_total = 1"))
        .error,
    ).toBeDefined();
  });
  it("a supplier without history can be deleted; with history only deactivated", async () => {
    const lone = (await saveSupplier(O, {})).rows![0].id;
    expect(
      (await call(O, "SELECT public.delete_supplier($1,$2)", [A, lone])).error,
    ).toBeUndefined();
    const used = (await saveSupplier(O, {})).rows![0].id;
    await savePurchase(O, { supplier_id: used }, [
      { product_id: PA, quantity: 1, unit_cost: 10 },
    ]);
    expect(
      (await call(O, "SELECT public.delete_supplier($1,$2)", [A, used])).error,
    ).toMatch(/Mark it inactive/);
    expect(
      (await saveSupplier(O, { id: used, name: "kept", is_active: false }))
        .error,
    ).toBeUndefined();
  });
  it("an inactive supplier cannot get a NEW purchase", async () => {
    const id = (await saveSupplier(O, { is_active: false })).rows![0].id;
    expect(
      (
        await savePurchase(O, { supplier_id: id }, [
          { product_id: PA, quantity: 1, unit_cost: 10 },
        ])
      ).error,
    ).toMatch(/inactive/);
  });
});

describe("purchase creation", () => {
  let sup: string;
  beforeAll(async () => {
    sup = (await saveSupplier(O, {})).rows![0].id;
  });

  it("does NOT change stock, and totals are computed on the server", async () => {
    const before = await levelQty(RA, PA);
    const r = await savePurchase(
      O,
      {
        supplier_id: sup,
        discount: 50,
        tax: 100,
        other_charges: 200,
        grand_total: 1,
      },
      [
        { product_id: PA, quantity: 10, unit_cost: 100, discount: 100 },
        { product_id: PSZ, variant_id: VSZ, quantity: 2, unit_cost: 500 },
      ],
    );
    expect(r.error).toBeUndefined();
    expect(await levelQty(RA, PA)).toBe(before);
    const po = (
      await admin<{ subtotal: string; grand_total: string; status: string }>(
        "SELECT subtotal::text, grand_total::text, status::text FROM public.purchase_orders WHERE id=$1",
        [r.rows![0].id],
      )
    )[0];
    expect(Number(po.subtotal)).toBe(900 + 1000);
    expect(Number(po.grand_total)).toBe(1900 - 50 + 100 + 200); // client-sent grand_total ignored
  });
  it("validation: sizes, quantity, cost, discount, location, foreign product, staff", async () => {
    const it0 = { product_id: PA, quantity: 1, unit_cost: 10 };
    expect(
      (
        await savePurchase(O, { supplier_id: sup }, [
          { product_id: PSZ, quantity: 1, unit_cost: 10 },
        ])
      ).error,
    ).toMatch(/Choose a size/);
    expect(
      (await savePurchase(O, { supplier_id: sup }, [{ ...it0, quantity: 0 }]))
        .error,
    ).toMatch(/Quantity/);
    expect(
      (await savePurchase(O, { supplier_id: sup }, [{ ...it0, unit_cost: -1 }]))
        .error,
    ).toMatch(/Unit cost/);
    expect(
      (await savePurchase(O, { supplier_id: sup }, [{ ...it0, discount: 99 }]))
        .error,
    ).toMatch(/Item discount/);
    expect((await savePurchase(O, { supplier_id: sup }, [])).error).toMatch(
      /at least one/,
    );
    expect(
      (await savePurchase(O, { supplier_id: sup, location_id: RB }, [it0]))
        .error,
    ).toMatch(/destination/);
    expect(
      (
        await savePurchase(O, { supplier_id: sup }, [
          { ...it0, product_id: PB },
        ])
      ).error,
    ).toMatch(/Product not found/);
    expect(
      (await savePurchase(O, { supplier_id: sup, discount: 9999 }, [it0]))
        .error,
    ).toMatch(/Discount cannot/);
    expect((await savePurchase(S, { supplier_id: sup }, [it0])).error).toMatch(
      /Only owners/,
    );
  });
  it("another tenant cannot read a purchase or receive it", async () => {
    const po = (
      await savePurchase(O, { supplier_id: sup }, [
        { product_id: PA, quantity: 1, unit_cost: 10 },
      ])
    ).rows![0].id;
    expect(
      (
        await call(OB, "SELECT id FROM public.purchase_orders WHERE id=$1", [
          po,
        ])
      ).rows,
    ).toEqual([]);
    expect(
      (await call(S, "SELECT id FROM public.purchase_orders WHERE id=$1", [po]))
        .rows,
    ).toEqual([]);
    expect(
      (await call(OB, "SELECT id FROM public.po_items WHERE po_id=$1", [po]))
        .rows,
    ).toEqual([]);
    const it1 = (await itemsOf(po))[0].id;
    expect(
      (await receive(OB, po, [{ item_id: it1, quantity: 1 }], nid(), B)).error,
    ).toMatch(/Purchase not found/);
    expect(
      (await receive(OB, po, [{ item_id: it1, quantity: 1 }], nid(), A)).error,
    ).toMatch(/Only owners/);
    expect(await status(po)).toBe("ordered");
  });
  it("cancel: draft/ordered only; received purchases cannot be cancelled", async () => {
    const po = (
      await savePurchase(O, { supplier_id: sup, status: "draft" }, [
        { product_id: PA, quantity: 1, unit_cost: 10 },
      ])
    ).rows![0].id;
    expect(
      (
        await call(O, "SELECT public.set_purchase_status($1,$2,'cancelled')", [
          A,
          po,
        ])
      ).error,
    ).toBeUndefined();
    expect(await status(po)).toBe("cancelled");
    expect(
      (
        await receive(O, po, [
          { item_id: (await itemsOf(po))[0].id, quantity: 1 },
        ])
      ).error,
    ).toMatch(/cannot be received/);
    expect(
      (
        await savePurchase(O, { id: po, supplier_id: sup }, [
          { product_id: PA, quantity: 1, unit_cost: 10 },
        ])
      ).error,
    ).toMatch(/no longer be edited/);
  });
});

describe("receiving + weighted average cost", () => {
  let sup: string;
  beforeAll(async () => {
    sup = (await saveSupplier(O, {})).rows![0].id;
  });

  it("the 10 @ 8000 + 10 @ 9000 example gives 8500, stock 20, history preserved", async () => {
    const pid = nid();
    await admin(
      "INSERT INTO public.products (id,shop_id,room_id,name,sku,category,quantity,price) VALUES ($1,$2,$3,'WA','WA-1','T',0,12345)",
      [pid, A, RA],
    );
    await manualStock(pid, RA, 10);
    await setCost(O, RA, pid, null, 8000);
    const po = (
      await savePurchase(O, { supplier_id: sup, reference: "INV-1" }, [
        { product_id: pid, quantity: 10, unit_cost: 9000 },
      ])
    ).rows![0].id;
    expect(await levelQty(RA, pid)).toBe(10); // creating it changed nothing
    const r = await receive(O, po, [
      { item_id: (await itemsOf(po))[0].id, quantity: 10 },
    ]);
    expect(r.rows![0].s).toBe("received");
    expect(await levelQty(RA, pid)).toBe(20);
    expect(await costOf(RA, pid)).toBe(8500);
    expect(
      Number(
        (
          await admin<{ p: string }>(
            "SELECT price::text p FROM public.products WHERE id=$1",
            [pid],
          )
        )[0].p,
      ),
    ).toBe(12345); // selling price untouched
    const mv = await admin<{
      movement_type: string;
      quantity: number;
      to_location_id: string;
      reference_type: string;
    }>(
      "SELECT movement_type, quantity, to_location_id, reference_type FROM public.inventory_movements WHERE product_id=$1 AND reference_id=$2",
      [pid, po],
    );
    expect(mv).toEqual([
      {
        movement_type: "RECEIVE",
        quantity: 10,
        to_location_id: RA,
        reference_type: "purchase_order",
      },
    ]);
    expect(
      (await admin("SELECT 1 FROM public.purchase_receipt_items")).length,
    ).toBeGreaterThan(0);
    // products.quantity and the level stay consistent
    expect(
      Number(
        (
          await admin<{ q: number }>(
            "SELECT quantity q FROM public.products WHERE id=$1",
            [pid],
          )
        )[0].q,
      ),
    ).toBe(20);
  });
  it("partial receiving: only received quantity counts; over-receipt refused; then completes", async () => {
    const pid = nid();
    await admin(
      "INSERT INTO public.products (id,shop_id,room_id,name,sku,category,quantity) VALUES ($1,$2,$3,'PR','PR-1','T',0)",
      [pid, A, RA],
    );
    const po = (
      await savePurchase(O, { supplier_id: sup }, [
        { product_id: pid, quantity: 10, unit_cost: 100 },
      ])
    ).rows![0].id;
    const item = (await itemsOf(po))[0].id;
    expect(
      (await receive(O, po, [{ item_id: item, quantity: 11 }])).error,
    ).toMatch(/Cannot receive more/);
    expect(await levelQty(RA, pid)).toBe(0);
    expect(
      (await receive(O, po, [{ item_id: item, quantity: 4 }])).rows![0].s,
    ).toBe("partial");
    expect(await levelQty(RA, pid)).toBe(4);
    expect(
      (await receive(O, po, [{ item_id: item, quantity: 7 }])).error,
    ).toMatch(/Cannot receive more/);
    expect(
      (await receive(O, po, [{ item_id: item, quantity: 0 }])).error,
    ).toMatch(/between 1 and/);
    expect(
      (await receive(O, po, [{ item_id: item, quantity: 6 }])).rows![0].s,
    ).toBe("received");
    expect(await levelQty(RA, pid)).toBe(10);
    expect(
      (await receive(O, po, [{ item_id: item, quantity: 1 }])).error,
    ).toMatch(/cannot be received/);
    expect(await costOf(RA, pid)).toBe(100);
  });
  it("replaying the same receipt id is idempotent (no double stock)", async () => {
    const pid = nid();
    await admin(
      "INSERT INTO public.products (id,shop_id,room_id,name,sku,category,quantity) VALUES ($1,$2,$3,'RP','RP-1','T',0)",
      [pid, A, RA],
    );
    const po = (
      await savePurchase(O, { supplier_id: sup }, [
        { product_id: pid, quantity: 5, unit_cost: 50 },
      ])
    ).rows![0].id;
    const item = (await itemsOf(po))[0].id;
    const rid = nid();
    await receive(O, po, [{ item_id: item, quantity: 2 }], rid);
    const again = await receive(O, po, [{ item_id: item, quantity: 2 }], rid);
    expect(again.error).toBeUndefined();
    expect(await levelQty(RA, pid)).toBe(2);
    expect((await itemsOf(po))[0].qty_received).toBe(2);
  });
  it("unknown existing cost is never treated as zero; line discount lowers item cost", async () => {
    const pid = nid();
    await admin(
      "INSERT INTO public.products (id,shop_id,room_id,name,sku,category,quantity) VALUES ($1,$2,$3,'UC','UC-1','T',0)",
      [pid, A, RA],
    );
    await manualStock(pid, RA, 10); // cost unknown
    const po = (
      await savePurchase(O, { supplier_id: sup }, [
        { product_id: pid, quantity: 10, unit_cost: 100, discount: 100 },
      ])
    ).rows![0].id;
    await receive(O, po, [
      { item_id: (await itemsOf(po))[0].id, quantity: 10 },
    ]);
    expect(await costOf(RA, pid)).toBe(90); // (10*100-100)/10; existing unknown-cost units take it
  });
  it("sized product: cost and stock are per size; two locations stay separate", async () => {
    const po = (
      await savePurchase(O, { supplier_id: sup, location_id: RA2 }, [
        { product_id: PSZ, variant_id: VSZ, quantity: 6, unit_cost: 700 },
      ])
    ).rows![0].id;
    await receive(O, po, [{ item_id: (await itemsOf(po))[0].id, quantity: 6 }]);
    expect(await levelQty(RA2, PSZ, VSZ)).toBe(6);
    expect(await levelQty(RA, PSZ, VSZ)).toBe(0);
    expect(await costOf(RA2, PSZ, VSZ)).toBe(700);
    expect(await costOf(RA, PSZ, VSZ)).toBeNull();
    expect(
      Number(
        (
          await admin<{ q: number }>(
            "SELECT quantity q FROM public.product_variants WHERE id=$1",
            [VSZ],
          )
        )[0].q,
      ),
    ).toBe(6);
  });
  it("item from another purchase / duplicate item / archived product are refused, nothing changes", async () => {
    const pid = nid();
    await admin(
      "INSERT INTO public.products (id,shop_id,room_id,name,sku,category,quantity) VALUES ($1,$2,$3,'X','X-1','T',0)",
      [pid, A, RA],
    );
    const po1 = (
      await savePurchase(O, { supplier_id: sup }, [
        { product_id: pid, quantity: 3, unit_cost: 10 },
      ])
    ).rows![0].id;
    const po2 = (
      await savePurchase(O, { supplier_id: sup }, [
        { product_id: pid, quantity: 3, unit_cost: 10 },
      ])
    ).rows![0].id;
    const i1 = (await itemsOf(po1))[0].id;
    expect(
      (await receive(O, po2, [{ item_id: i1, quantity: 1 }])).error,
    ).toMatch(/does not belong/);
    expect(
      (
        await receive(O, po1, [
          { item_id: i1, quantity: 1 },
          { item_id: i1, quantity: 1 },
        ])
      ).error,
    ).toMatch(/twice/);
    expect(await levelQty(RA, pid)).toBe(0);
    expect(await status(po1)).toBe("ordered");
  });
  it("a purchased product cannot be deleted (friendly error); archive still works", async () => {
    const r = await call(
      O,
      "SELECT public.manage_product('DELETE', $1::jsonb)",
      [JSON.stringify({ id: PA, shop_id: A })],
    );
    expect(r.error).toMatch(/Archive it instead/);
    expect(
      (
        await call(O, "SELECT public.manage_product('ARCHIVE', $1::jsonb)", [
          JSON.stringify({ id: nid(), shop_id: A }),
        ])
      ).error,
    ).toBeUndefined();
  });
});

describe("transfers between locations stay internal and carry cost", () => {
  it("moves stock and blends cost into the destination; no purchase created", async () => {
    const pid = nid();
    await admin(
      "INSERT INTO public.products (id,shop_id,room_id,name,sku,category,quantity) VALUES ($1,$2,$3,'TR','TR-1','T',0)",
      [pid, A, RA],
    );
    await manualStock(pid, RA, 10);
    await manualStock(pid, RA2, 10);
    await setCost(O, RA, pid, null, 100);
    await setCost(O, RA2, pid, null, 200);
    const pos = Number(
      (
        await admin<{ n: number }>(
          "SELECT count(*)::int n FROM public.purchase_orders",
        )
      )[0].n,
    );
    const t = await call(
      O,
      "SELECT public.transfer_stock($1,$2,NULL,$3,$4,$5,5,'move')",
      [nid(), pid, RA, A, RA2],
    );
    expect(t.error).toBeUndefined();
    expect(await levelQty(RA, pid)).toBe(5);
    expect(await levelQty(RA2, pid)).toBe(15);
    expect(await costOf(RA, pid)).toBe(100); // source unchanged
    expect(await costOf(RA2, pid)).toBe(166.6667); // (10*200 + 5*100)/15
    expect(
      Number(
        (
          await admin<{ n: number }>(
            "SELECT count(*)::int n FROM public.purchase_orders",
          )
        )[0].n,
      ),
    ).toBe(pos);
  });
  it("source cost unknown: destination cost unchanged", async () => {
    const pid = nid();
    await admin(
      "INSERT INTO public.products (id,shop_id,room_id,name,sku,category,quantity) VALUES ($1,$2,$3,'TU','TU-1','T',0)",
      [pid, A, RA],
    );
    await manualStock(pid, RA, 5);
    await manualStock(pid, RA2, 5);
    await setCost(O, RA2, pid, null, 300);
    await call(
      O,
      "SELECT public.transfer_stock($1,$2,NULL,$3,$4,$5,2,'move')",
      [nid(), pid, RA, A, RA2],
    );
    expect(await costOf(RA2, pid)).toBe(300);
  });
});

describe("supplier payments", () => {
  let sup: string, po: string;
  beforeAll(async () => {
    sup = (await saveSupplier(O, {})).rows![0].id;
    const pid = nid();
    await admin(
      "INSERT INTO public.products (id,shop_id,room_id,name,sku,category,quantity) VALUES ($1,$2,$3,'PY','PY-1','T',0)",
      [pid, A, RA],
    );
    po = (
      await savePurchase(O, { supplier_id: sup, tax: 0 }, [
        { product_id: pid, quantity: 10, unit_cost: 100 },
      ])
    ).rows![0].id; // 1000
  });
  const summary = async () =>
    (
      await call<{
        supplier_id: string;
        total_purchases: string;
        total_payments: string;
        outstanding: string;
      }>(O, "SELECT * FROM public.get_supplier_summaries($1)", [A])
    ).rows!.find((r) => r.supplier_id === sup)!;

  it("ordered, not received: no liability yet; a deposit up to the total is allowed", async () => {
    expect(Number((await summary()).outstanding)).toBe(0);
    expect(
      (await pay(O, { supplier_id: sup, purchase_id: po, amount: 200 })).error,
    ).toBeUndefined();
    expect(
      (await pay(O, { supplier_id: sup, purchase_id: po, amount: 801 })).error,
    ).toMatch(/more than what is still owed/);
  });
  it("after full receipt: balance = total - payments; partial then full; overpayment refused", async () => {
    await receive(O, po, [
      { item_id: (await itemsOf(po))[0].id, quantity: 10 },
    ]);
    let s = await summary();
    expect([
      Number(s.total_purchases),
      Number(s.total_payments),
      Number(s.outstanding),
    ]).toEqual([1000, 200, 800]);
    expect(
      (await pay(O, { supplier_id: sup, purchase_id: po, amount: 300 })).error,
    ).toBeUndefined();
    expect((await pay(O, { supplier_id: sup, amount: 501 })).error).toMatch(
      /more than the outstanding/,
    );
    expect(
      (await pay(O, { supplier_id: sup, amount: 500 })).error,
    ).toBeUndefined(); // account payment
    s = await summary();
    expect(Number(s.outstanding)).toBe(0);
    expect((await pay(O, { supplier_id: sup, amount: 1 })).error).toMatch(
      /more than the outstanding/,
    );
    expect(
      (await pay(O, { supplier_id: sup, purchase_id: po, amount: 1 })).error,
    ).toMatch(/more than/);
  });
  it("validation + idempotent replay + tenant/role isolation", async () => {
    const id = nid();
    const sup2 = (await saveSupplier(O, {})).rows![0].id;
    const po2 = (
      await savePurchase(O, { supplier_id: sup2 }, [
        { product_id: PA, quantity: 1, unit_cost: 1000 },
      ])
    ).rows![0].id;
    await receive(O, po2, [
      { item_id: (await itemsOf(po2))[0].id, quantity: 1 },
    ]);
    expect(
      (await pay(O, { id, supplier_id: sup2, amount: 400 })).error,
    ).toBeUndefined();
    expect(
      (await pay(O, { id, supplier_id: sup2, amount: 400 })).error,
    ).toBeUndefined(); // replay
    expect(
      Number(
        (
          await admin<{ n: number }>(
            "SELECT count(*)::int n FROM public.supplier_payments WHERE supplier_id=$1",
            [sup2],
          )
        )[0].n,
      ),
    ).toBe(1);
    expect((await pay(O, { supplier_id: sup2, amount: 0 })).error).toMatch(
      /greater than zero/,
    );
    expect((await pay(O, { supplier_id: sup2, amount: -5 })).error).toMatch(
      /cannot be negative/,
    );
    expect((await pay(O, { supplier_id: sup2, amount: 1.234 })).error).toMatch(
      /2 decimal places/,
    );
    expect(
      (await pay(O, { supplier_id: sup2, amount: 1, method: "barter" })).error,
    ).toMatch(/payment method/);
    expect((await pay(S, { supplier_id: sup2, amount: 1 })).error).toMatch(
      /Only owners/,
    );
    expect(
      (
        await call(OB, "SELECT public.record_supplier_payment($1::jsonb)", [
          JSON.stringify({
            id: nid(),
            shop_id: B,
            supplier_id: sup2,
            amount: 1,
            method: "cash",
          }),
        ])
      ).error,
    ).toMatch(/Supplier not found/);
    expect(
      (await call(OB, "SELECT * FROM public.get_supplier_summaries($1)", [A]))
        .error,
    ).toMatch(/Only owners/);
    expect(
      (await call(OB, "SELECT id FROM public.supplier_payments")).rows,
    ).toEqual([]);
    expect(
      (await pay(O, { supplier_id: sup2, purchase_id: po, amount: 1 })).error,
    ).toMatch(/Purchase not found for this supplier/);
  });
  it("a purchase with payments cannot be cancelled", async () => {
    const s3 = (await saveSupplier(O, {})).rows![0].id;
    const p3 = (
      await savePurchase(O, { supplier_id: s3 }, [
        { product_id: PA, quantity: 1, unit_cost: 10 },
      ])
    ).rows![0].id;
    await pay(O, { supplier_id: s3, purchase_id: p3, amount: 5 });
    expect(
      (
        await call(O, "SELECT public.set_purchase_status($1,$2,'cancelled')", [
          A,
          p3,
        ])
      ).error,
    ).toMatch(/payments recorded/);
  });
});

describe("purchase history is protected", () => {
  let sup: string;
  beforeAll(async () => {
    sup = (await saveSupplier(O, {})).rows![0].id;
  });

  it("a size on a purchase cannot be deleted; lines stay intact", async () => {
    const pid = nid(),
      vid = nid();
    await admin(
      "INSERT INTO public.products (id,shop_id,room_id,name,sku,category,quantity) VALUES ($1,$2,$3,'DV','DV-1','T',0)",
      [pid, A, RA],
    );
    await admin(
      "INSERT INTO public.product_variants (id,product_id,size,quantity) VALUES ($1,$2,'55Ah',0)",
      [vid, pid],
    );
    const po = (
      await savePurchase(O, { supplier_id: sup }, [
        { product_id: pid, variant_id: vid, quantity: 2, unit_cost: 10 },
      ])
    ).rows![0].id;
    const r = await call(O, "SELECT public.delete_product_variant($1)", [vid]);
    const direct = await admin(
      "DELETE FROM public.product_variants WHERE id=$1",
      [vid],
    ).then(
      () => null,
      (e: Error) => e.message,
    );
    expect(r.error).toMatch(/on a purchase/);
    expect(direct).toMatch(/on a purchase/);
    expect((await itemsOf(po)).length).toBe(1);
    expect(
      (await admin("SELECT 1 FROM public.product_variants WHERE id=$1", [vid]))
        .length,
    ).toBe(1);
  });
  it("editing cannot lower a purchase below what is already paid", async () => {
    const po = (
      await savePurchase(O, { supplier_id: sup }, [
        { product_id: PA, quantity: 10, unit_cost: 100 },
      ])
    ).rows![0].id; // 1000
    expect(
      (await pay(O, { supplier_id: sup, purchase_id: po, amount: 800 })).error,
    ).toBeUndefined();
    const low = await savePurchase(O, { id: po, supplier_id: sup }, [
      { product_id: PA, quantity: 5, unit_cost: 100 },
    ]); // 500
    expect(low.error).toMatch(/total cannot be lowered/);
    expect(
      (
        await savePurchase(O, { id: po, supplier_id: sup, status: "draft" }, [
          { product_id: PA, quantity: 10, unit_cost: 100 },
        ])
      ).error,
    ).toMatch(/back to draft/);
    expect(
      (
        await savePurchase(
          O,
          { id: po, supplier_id: (await saveSupplier(O, {})).rows![0].id },
          [{ product_id: PA, quantity: 10, unit_cost: 100 }],
        )
      ).error,
    ).toMatch(/supplier cannot be changed/);
    expect(
      Number(
        (
          await admin<{ g: string }>(
            "SELECT grand_total::text g FROM public.purchase_orders WHERE id=$1",
            [po],
          )
        )[0].g,
      ),
    ).toBe(1000);
    expect(
      (
        await savePurchase(O, { id: po, supplier_id: sup }, [
          { product_id: PA, quantity: 9, unit_cost: 100 },
        ])
      ).error,
    ).toBeUndefined(); // 900 >= 800
  });
});

describe("blend_average_cost rules", () => {
  const b = async (
    q: number | null,
    c: number | null,
    q2: number,
    c2: number | null,
  ) =>
    (
      await admin<{ v: string | null }>(
        "SELECT public.blend_average_cost($1,$2,$3,$4)::text v",
        [q, c, q2, c2],
      )
    )[0].v;
  it("covers every rule", async () => {
    expect(await b(10, 8000, 10, 9000)).toBe("8500.0000");
    expect(await b(0, 8000, 5, 9000)).toBe("9000.0000"); // no stock: take incoming
    expect(await b(-3, 8000, 5, 9000)).toBe("9000.0000");
    expect(await b(10, null, 5, 9000)).toBe("9000.0000"); // unknown existing, never zero
    expect(await b(10, 8000, 5, null)).toBe("8000"); // unknown incoming: unchanged
    expect(await b(10, null, 5, null)).toBeNull();
    expect(await b(3, 100, 4, 250)).toBe("185.7143");
  });
});

describe("shop deletion still works with purchases present", () => {
  it("deleting a shop cascades through purchases, suppliers and costs", async () => {
    const shop = nid(),
      room = nid(),
      pid = nid();
    await admin("INSERT INTO public.shops (id,name) VALUES ($1,'Temp')", [
      shop,
    ]);
    await admin(
      "INSERT INTO public.shop_members (shop_id,user_id,role) VALUES ($1,$2,'owner')",
      [shop, O],
    );
    await admin(
      "INSERT INTO public.rooms (id,shop_id,name) VALUES ($1,$2,'R')",
      [room, shop],
    );
    await admin(
      "INSERT INTO public.products (id,shop_id,room_id,name,sku,category,quantity) VALUES ($1,$2,$3,'T','T-1','T',0)",
      [pid, shop, room],
    );
    const sup = (
      await call<{ id: string }>(
        O,
        "SELECT public.save_supplier($1::jsonb) AS id",
        [JSON.stringify({ shop_id: shop, name: "S" })],
      )
    ).rows![0].id;
    const po = (
      await call<{ id: string }>(
        O,
        "SELECT public.save_purchase($1::jsonb,$2::jsonb) AS id",
        [
          JSON.stringify({
            shop_id: shop,
            supplier_id: sup,
            location_id: room,
            status: "ordered",
          }),
          JSON.stringify([{ product_id: pid, quantity: 2, unit_cost: 5 }]),
        ],
      )
    ).error;
    expect(po).toBeUndefined();
    await seedUsers(db, [[ADM, "adm@t.test"]]);
    // Authority is platform_admins.role (the is_admin flag alone no longer authorizes).
    await admin(
      "INSERT INTO public.platform_admins (user_id, role) VALUES ($1, 'super_admin')",
      [ADM],
    );
    await admin("UPDATE public.shops SET deleted_at = now() WHERE id = $1", [
      shop,
    ]);
    const del = await runAs(
      db,
      "service_role",
      null,
      "SELECT public.admin_permanently_delete_shop($1, $2)",
      [shop, ADM],
    );
    expect(del.error).toBeUndefined();
    expect(
      Number(
        (
          await admin<{ n: number }>(
            "SELECT count(*)::int n FROM public.purchase_orders WHERE shop_id=$1",
            [shop],
          )
        )[0].n,
      ),
    ).toBe(0);
    expect(
      Number(
        (
          await admin<{ n: number }>(
            "SELECT count(*)::int n FROM public.suppliers WHERE shop_id=$1",
            [shop],
          )
        )[0].n,
      ),
    ).toBe(0);
  });
});
