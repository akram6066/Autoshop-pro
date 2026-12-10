/**
 * 20261203120000_restock_workflow: restock groups (existing / new / unassigned
 * supplier), previous vs new vs unknown cost, drafts, partial receiving, per-supplier
 * balances, preferred supplier, audit, tenant isolation.
 *
 * Runs on the FULL migration chain (PGlite). LIMIT: PGlite has one connection, so
 * concurrency is covered by the locking design and replay tests, not by parallel
 * sessions. Run with: npm run test:db
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ID, TestDb } from "./harness";
import { fullChainDb } from "./fullChain";
import { runAs, seedUsers } from "./roleHelpers";

const O = ID(9701); // owner of A and B
const S = ID(9702); // staff of A
const OB = ID(9703); // owner of B only
const A = ID(9710),
  B = ID(9711);
const RA = ID(9720),
  RA2 = ID(9721),
  RB = ID(9722);

let db: TestDb;
let uc = 97000;
const nid = () => ID(uc++);

interface Group {
  purchase: Record<string, unknown>;
  items: unknown[];
  new_supplier?: Record<string, unknown>;
  make_preferred?: boolean;
}
interface WsRow {
  purchase_id: string;
  supplier_id: string | null;
  status: string;
  batch_id: string;
}

const call = <T = Record<string, unknown>>(
  user: string,
  sql: string,
  p: unknown[] = [],
) => runAs<T>(db, "authenticated", user, sql, p);
const admin = async <T = Record<string, unknown>>(
  sql: string,
  p: unknown[] = [],
) => (await db.asAdmin(), db.query<T>(sql, p));

const supplier = async (name = "Sup " + nid(), shop = A, user = O) =>
  (
    await call<{ id: string }>(
      user,
      "SELECT public.save_supplier($1::jsonb) AS id",
      [JSON.stringify({ shop_id: shop, name })],
    )
  ).rows![0].id;

const grp = (o: {
  supplier?: string | null;
  loc?: string;
  status?: "draft" | "ordered";
  id?: string;
  invoice?: string;
  items: unknown[];
  newSupplier?: Record<string, unknown>;
  preferred?: boolean;
  batch?: string;
}): Group => ({
  purchase: {
    id: o.id ?? nid(),
    supplier_id: o.supplier ?? null,
    location_id: o.loc ?? RA,
    status: o.status ?? "ordered",
    invoice_reference: o.invoice,
    batch_id: o.batch,
  },
  items: o.items,
  new_supplier: o.newSupplier,
  make_preferred: o.preferred,
});
const ws = (groups: Group[], user = O, shop = A) =>
  call<{ r: WsRow[] }>(
    user,
    "SELECT public.save_restock_workspace($1,$2::jsonb) AS r",
    [shop, JSON.stringify(groups)],
  );
const receive = (
  user: string,
  po: string,
  lines: unknown[],
  receiptId = nid(),
) =>
  call<{ s: string }>(
    user,
    "SELECT public.receive_purchase($1,$2,$3,$4::jsonb) AS s",
    [A, po, receiptId, JSON.stringify(lines)],
  );
const pay = (o: Record<string, unknown>) =>
  call<{ id: string }>(
    O,
    "SELECT public.record_supplier_payment($1::jsonb) AS id",
    [JSON.stringify({ id: nid(), shop_id: A, method: "cash", ...o })],
  );
const itemsOf = (po: string) =>
  admin<{
    id: string;
    product_id: string;
    unit_cost: string | null;
    cost_source: string | null;
    line_total: string;
    qty_received: number;
  }>(
    "SELECT id, product_id, unit_cost::text, cost_source, line_total::text, qty_received FROM public.po_items WHERE po_id=$1 ORDER BY id",
    [po],
  );
const po = async (id: string) =>
  (
    await admin<Record<string, string | null>>(
      "SELECT status::text, supplier_id, supplier_name, grand_total::text, subtotal::text, invoice_reference, batch_id, location_id FROM public.purchase_orders WHERE id=$1",
      [id],
    )
  )[0];
const summary = async (sup: string) =>
  (
    await call<{
      outstanding: string;
      total_purchases: string;
      unpriced_lines: number;
    }>(
      O,
      "SELECT outstanding::text, total_purchases::text, unpriced_lines FROM public.get_supplier_summaries($1) WHERE supplier_id=$2",
      [A, sup],
    )
  ).rows![0];
const level = async (room: string, pid: string) =>
  Number(
    (
      await admin<{ q: number }>(
        "SELECT COALESCE(sum(quantity),0)::int q FROM public.inventory_levels WHERE room_id=$1 AND product_id=$2",
        [room, pid],
      )
    )[0].q,
  );
const costOf = async (room: string, pid: string) => {
  const r = await admin<{ c: string }>(
    "SELECT avg_cost::text c FROM public.inventory_costs WHERE room_id=$1 AND product_id=$2",
    [room, pid],
  );
  return r[0] ? r[0].c : null;
};
const counts = async () =>
  (
    await admin<Record<string, number>>(
      `SELECT (SELECT count(*) FROM public.purchase_orders)::int po, (SELECT count(*) FROM public.po_items)::int items,
            (SELECT count(*) FROM public.suppliers)::int sup, (SELECT count(*) FROM public.inventory_movements)::int mv`,
    )
  )[0];
interface Ctx {
  last_cost: number | null;
  last_cost_at: string | null;
  last_supplier_name: string | null;
  preferred_supplier_id: string | null;
  outstanding_qty: number;
  draft_qty: number;
  target_stock: number | null;
  suppliers: {
    supplier_id: string;
    last_cost: number | null;
    is_preferred: boolean;
  }[];
}
const ctx = async (
  pid: string,
  vid: string | null = null,
  loc: string | null = RA,
  user = O,
) => {
  const r = await call<{ c: Ctx[] }>(
    user,
    "SELECT public.get_restock_context($1,$2::jsonb) AS c",
    [
      A,
      JSON.stringify([{ product_id: pid, variant_id: vid, location_id: loc }]),
    ],
  );
  return { error: r.error, row: r.rows?.[0]?.c?.[0] };
};
const newProduct = async (name: string, shop = A, room = RA) => {
  const id = nid();
  await admin(
    "INSERT INTO public.products (id,shop_id,room_id,name,sku,category,quantity,price,min_stock) VALUES ($1,$2,$3,$4,$5,'Batteries',0,9000,5)",
    [id, shop, room, name, "SKU-" + id.slice(-6)],
  );
  return id;
};
const audit = (entity: string) =>
  admin<{
    event_type: string;
    user_id: string;
    payload: Record<string, unknown>;
  }>(
    "SELECT event_type, user_id, payload FROM public.audit_logs WHERE entity_id=$1 ORDER BY created_at, id",
    [entity],
  );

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
    INSERT INTO public.rooms (id,shop_id,name) VALUES ('${RA}','${A}','Main'),('${RA2}','${A}','Branch'),('${RB}','${B}','RB');`);
}, 300_000);
afterAll(async () => db?.close());

describe("previous cost, new cost, unknown cost", () => {
  it("previous cost is shown with date and supplier; reusing it records the cost on the NEW line only", async () => {
    const p = await newProduct("Battery A");
    const sa = await supplier("Supplier A");
    const first = await ws([
      grp({
        supplier: sa,
        items: [
          { product_id: p, quantity: 10, unit_cost: 5000, cost_source: "new" },
        ],
      }),
    ]);
    expect(first.error).toBeUndefined();
    const c = await ctx(p);
    expect(c.row?.last_cost).toBe(5000);
    expect(c.row?.last_supplier_name).toBe("Supplier A");
    expect(c.row?.last_cost_at).toBeTruthy();

    const second = await ws([
      grp({
        supplier: sa,
        items: [
          {
            product_id: p,
            quantity: 5,
            unit_cost: c.row!.last_cost,
            cost_source: "previous",
          },
        ],
      }),
    ]);
    const line = (await itemsOf(second.rows![0].r[0].purchase_id))[0];
    expect(line.cost_source).toBe("previous");
    expect(line.unit_cost).toBe("5000.0000");
    // the first purchase is untouched
    expect(
      (await itemsOf(first.rows![0].r[0].purchase_id))[0].cost_source,
    ).toBe("new");
  });

  it("a new cost becomes the last cost only once the purchase is CONFIRMED; old purchases keep their cost", async () => {
    const p = await newProduct("Battery B");
    const sa = await supplier();
    const old = await ws([
      grp({
        supplier: sa,
        items: [{ product_id: p, quantity: 4, unit_cost: 7000 }],
      }),
    ]);
    const draft = await ws([
      grp({
        supplier: sa,
        status: "draft",
        items: [
          { product_id: p, quantity: 4, unit_cost: 7600, cost_source: "new" },
        ],
      }),
    ]);
    let sp = (
      await admin<{ last_cost: string }>(
        "SELECT last_cost::text FROM public.supplier_products WHERE supplier_id=$1 AND product_id=$2",
        [sa, p],
      )
    )[0];
    expect(sp.last_cost).toBe("7000.0000"); // a draft changes nothing
    expect(
      (
        await call(O, "SELECT public.set_purchase_status($1,$2,'ordered')", [
          A,
          draft.rows![0].r[0].purchase_id,
        ])
      ).error,
    ).toBeUndefined();
    sp = (
      await admin<{ last_cost: string }>(
        "SELECT last_cost::text FROM public.supplier_products WHERE supplier_id=$1 AND product_id=$2",
        [sa, p],
      )
    )[0];
    expect(sp.last_cost).toBe("7600.0000");
    expect((await itemsOf(old.rows![0].r[0].purchase_id))[0].unit_cost).toBe(
      "7000.0000",
    ); // history preserved
  });

  it("unknown cost is stored as NULL (never 0), adds no liability, and is flagged", async () => {
    const p = await newProduct("Battery C");
    const sa = await supplier();
    const r = await ws([
      grp({
        supplier: sa,
        items: [{ product_id: p, quantity: 5, cost_unknown: true }],
      }),
    ]);
    expect(r.error).toBeUndefined();
    const id = r.rows![0].r[0].purchase_id;
    const line = (await itemsOf(id))[0];
    expect(line.unit_cost).toBeNull();
    expect(line.cost_source).toBe("unknown");
    expect(line.line_total).toBe("0.00");
    expect((await po(id)).grand_total).toBe("0.00");
    // receive: stock arrives, liability stays 0, average cost stays unknown
    expect(
      (await receive(O, id, [{ item_id: line.id, quantity: 5 }])).error,
    ).toBeUndefined();
    expect(await level(RA, p)).toBe(5);
    expect(await costOf(RA, p)).toBeNull();
    const s = await summary(sa);
    expect(Number(s.outstanding)).toBe(0);
    expect(s.unpriced_lines).toBe(1);
  });

  it("completing the cost later raises the purchase and the supplier balance; average is set only if none existed", async () => {
    const p = await newProduct("Battery D");
    const sa = await supplier();
    const id = (
      await ws([
        grp({
          supplier: sa,
          items: [{ product_id: p, quantity: 5, cost_unknown: true }],
        }),
      ])
    ).rows![0].r[0].purchase_id;
    const line = (await itemsOf(id))[0];
    await receive(O, id, [{ item_id: line.id, quantity: 5 }]);
    expect(
      (
        await call(O, "SELECT public.set_purchase_item_cost($1,$2,$3,'new')", [
          A,
          line.id,
          1200,
        ])
      ).error,
    ).toBeUndefined();
    expect((await po(id)).grand_total).toBe("6000.00");
    const s = await summary(sa);
    expect(s.outstanding).toBe("6000.00");
    expect(s.unpriced_lines).toBe(0);
    expect(await costOf(RA, p)).toBe("1200.0000"); // none existed, so it is set
    expect(
      (
        await call(O, "SELECT public.set_purchase_item_cost($1,$2,$3,'new')", [
          A,
          line.id,
          900,
        ])
      ).error,
    ).toMatch(/already has a cost/);
    expect((await audit(id)).map((e) => e.event_type)).toContain(
      "PURCHASE_COST_SET",
    );
  });

  it("an unknown-cost receipt never blends zero into an existing average", async () => {
    const p = await newProduct("Battery E");
    const sa = await supplier();
    const a = (
      await ws([
        grp({
          supplier: sa,
          items: [{ product_id: p, quantity: 10, unit_cost: 100 }],
        }),
      ])
    ).rows![0].r[0].purchase_id;
    await receive(O, a, [{ item_id: (await itemsOf(a))[0].id, quantity: 10 }]);
    expect(await costOf(RA, p)).toBe("100.0000");
    const b = (
      await ws([
        grp({
          supplier: sa,
          items: [{ product_id: p, quantity: 10, cost_unknown: true }],
        }),
      ])
    ).rows![0].r[0].purchase_id;
    await receive(O, b, [{ item_id: (await itemsOf(b))[0].id, quantity: 10 }]);
    expect(await level(RA, p)).toBe(20);
    expect(await costOf(RA, p)).toBe("100.0000");
    // completing it after the fact does NOT re-blend stock already on hand
    await call(O, "SELECT public.set_purchase_item_cost($1,$2,$3,'new')", [
      A,
      (await itemsOf(b))[0].id,
      300,
    ]);
    expect(await costOf(RA, p)).toBe("100.0000");
  });

  it("a missing cost without the explicit flag, or both together, is refused", async () => {
    const p = await newProduct("Battery F");
    const sa = await supplier();
    const before = await counts();
    expect(
      (
        await ws([
          grp({ supplier: sa, items: [{ product_id: p, quantity: 1 }] }),
        ])
      ).error,
    ).toMatch(/Unit cost is required/);
    expect(
      (
        await ws([
          grp({
            supplier: sa,
            items: [
              { product_id: p, quantity: 1, unit_cost: 5, cost_unknown: true },
            ],
          }),
        ])
      ).error,
    ).toMatch(/not both/);
    expect(
      (
        await ws([
          grp({
            supplier: sa,
            items: [
              { product_id: p, quantity: 1, cost_unknown: true, discount: 1 },
            ],
          }),
        ])
      ).error,
    ).toMatch(/discount needs a known cost/);
    expect(await counts()).toEqual(before);
  });
});

describe("supplier selection", () => {
  it("existing, NEW (created inside the workspace, retry-safe) and unassigned suppliers", async () => {
    const p1 = await newProduct("S-1"),
      p2 = await newProduct("S-2"),
      p3 = await newProduct("S-3");
    const existing = await supplier("Existing Co");
    const newId = nid();
    const groups = [
      grp({
        supplier: existing,
        items: [{ product_id: p1, quantity: 2, unit_cost: 10 }],
      }),
      grp({
        newSupplier: { id: newId, name: "Brand New Ltd", phone: "0700" },
        items: [{ product_id: p2, quantity: 2, unit_cost: 20 }],
      }),
      grp({
        status: "draft",
        items: [{ product_id: p3, quantity: 2, cost_unknown: true }],
      }),
    ];
    const r = await ws(groups);
    expect(r.error).toBeUndefined();
    const rows = r.rows![0].r;
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((x) => x.batch_id)).size).toBe(1); // one workspace, one batch
    const created = rows.find((x) => x.supplier_id === newId)!;
    expect((await po(created.purchase_id)).supplier_name).toBe("Brand New Ltd");
    const unassigned = rows.find((x) => x.supplier_id === null)!;
    const u = await po(unassigned.purchase_id);
    expect(u.supplier_id).toBeNull();
    expect(u.supplier_name).toBe("Unassigned");
    expect(u.status).toBe("draft");
    // retry the same submit: no duplicate supplier, no duplicate purchases
    const before = await counts();
    expect((await ws(groups)).error).toBeUndefined();
    expect(await counts()).toEqual(before);
  });

  it("an unassigned purchase can only be a draft, cannot be received, and creates no payable", async () => {
    const p = await newProduct("U-1");
    const before = await counts();
    expect(
      (
        await ws([
          grp({
            status: "ordered",
            items: [{ product_id: p, quantity: 1, unit_cost: 5 }],
          }),
        ])
      ).error,
    ).toMatch(/Choose a supplier/);
    expect(await counts()).toEqual(before);
    const id = (
      await ws([
        grp({
          status: "draft",
          items: [{ product_id: p, quantity: 3, unit_cost: 5 }],
        }),
      ])
    ).rows![0].r[0].purchase_id;
    expect(
      (
        await call(O, "SELECT public.set_purchase_status($1,$2,'ordered')", [
          A,
          id,
        ])
      ).error,
    ).toMatch(/Choose a supplier/);
    expect(
      (
        await receive(O, id, [
          { item_id: (await itemsOf(id))[0].id, quantity: 1 },
        ])
      ).error,
    ).toMatch(/Confirm this purchase/); // a draft (always the case without a supplier) cannot be received
    expect(await level(RA, p)).toBe(0);
    // assigning the supplier later (same draft id) then confirming works
    const sa = await supplier();
    expect(
      (
        await ws([
          {
            purchase: {
              id,
              supplier_id: sa,
              location_id: RA,
              status: "ordered",
            },
            items: [{ product_id: p, quantity: 3, unit_cost: 5 }],
          },
        ])
      ).error,
    ).toBeUndefined();
    expect((await po(id)).supplier_id).toBe(sa);
    const ev = (await audit(id)).map((e) => e.event_type);
    expect(ev).toEqual(
      expect.arrayContaining([
        "PURCHASE_CREATED",
        "PURCHASE_SUPPLIER_CHANGED",
        "PURCHASE_CONFIRMED",
      ]),
    );
  });

  it("changing the supplier on a current draft changes only that purchase", async () => {
    const p = await newProduct("C-1");
    const s1 = await supplier(),
      s2 = await supplier();
    const other = (
      await ws([
        grp({
          supplier: s1,
          items: [{ product_id: p, quantity: 1, unit_cost: 50 }],
        }),
      ])
    ).rows![0].r[0].purchase_id;
    const id = (
      await ws([
        grp({
          supplier: s1,
          status: "draft",
          items: [{ product_id: p, quantity: 1, unit_cost: 60 }],
        }),
      ])
    ).rows![0].r[0].purchase_id;
    await ws([
      {
        purchase: { id, supplier_id: s2, location_id: RA, status: "draft" },
        items: [{ product_id: p, quantity: 1, unit_cost: 60 }],
      },
    ]);
    expect((await po(id)).supplier_id).toBe(s2);
    expect((await po(other)).supplier_id).toBe(s1);
  });
});

describe("combined workspace", () => {
  it("several suppliers, separate invoices; all-or-nothing", async () => {
    const p1 = await newProduct("W-1"),
      p2 = await newProduct("W-2"),
      p3 = await newProduct("W-3");
    const sa = await supplier(),
      sb = await supplier();
    const ok = await ws([
      grp({
        supplier: sa,
        invoice: "INV-A-1",
        items: [{ product_id: p1, quantity: 10, unit_cost: 5000 }],
      }),
      grp({
        supplier: sb,
        invoice: "INV-B-9",
        items: [{ product_id: p2, quantity: 8, unit_cost: 7000 }],
      }),
      grp({
        supplier: null,
        status: "draft",
        items: [{ product_id: p3, quantity: 5, cost_unknown: true }],
      }),
    ]);
    const rows = ok.rows![0].r;
    expect(
      (await po(rows.find((x) => x.supplier_id === sa)!.purchase_id))
        .invoice_reference,
    ).toBe("INV-A-1");
    expect(
      (await po(rows.find((x) => x.supplier_id === sb)!.purchase_id))
        .invoice_reference,
    ).toBe("INV-B-9");
    expect(
      (await po(rows.find((x) => x.supplier_id === sa)!.purchase_id))
        .grand_total,
    ).toBe("50000.00");

    const before = await counts();
    const bad = await ws([
      grp({
        supplier: sa,
        items: [{ product_id: p1, quantity: 1, unit_cost: 10 }],
      }),
      grp({
        newSupplier: { id: nid(), name: "Ghost Supplier" },
        items: [{ product_id: p2, quantity: 1, unit_cost: "NaN" }],
      }),
    ]);
    expect(bad.error).toBeDefined();
    expect(await counts()).toEqual(before); // first group AND the new supplier rolled back
  });

  it("lost invoice: a purchase works without one and the invoice can be added later (audited, path-checked)", async () => {
    const p = await newProduct("L-1");
    const sa = await supplier();
    const id = (
      await ws([
        grp({
          supplier: sa,
          items: [{ product_id: p, quantity: 2, unit_cost: 100 }],
        }),
      ])
    ).rows![0].r[0].purchase_id;
    expect((await po(id)).invoice_reference).toBeNull();
    expect(
      (
        await call(
          O,
          "SELECT public.set_purchase_invoice($1,$2,'INV-77','2026-12-01', NULL)",
          [A, id],
        )
      ).error,
    ).toBeUndefined();
    expect((await po(id)).invoice_reference).toBe("INV-77");
    expect(
      (
        await call(
          O,
          "SELECT public.set_purchase_invoice($1,$2,'X','2026-12-01',$3)",
          [A, id, "other/place/file.pdf"],
        )
      ).error,
    ).toMatch(/not valid/);
    expect(
      (
        await call(
          O,
          "SELECT public.set_purchase_invoice($1,$2,'INV-77','2026-12-01',$3)",
          [A, id, `${A}/${id}/inv.pdf`],
        )
      ).error,
    ).toBeUndefined();
    expect(
      (await audit(id)).filter(
        (e) => e.event_type === "PURCHASE_INVOICE_CHANGED",
      ).length,
    ).toBeGreaterThan(0);
  });

  it("different receiving locations keep stock and cost per location", async () => {
    const p = await newProduct("Loc-1");
    const sa = await supplier();
    const a = (
      await ws([
        grp({
          supplier: sa,
          loc: RA,
          items: [{ product_id: p, quantity: 4, unit_cost: 100 }],
        }),
      ])
    ).rows![0].r[0].purchase_id;
    const b = (
      await ws([
        grp({
          supplier: sa,
          loc: RA2,
          items: [{ product_id: p, quantity: 6, unit_cost: 200 }],
        }),
      ])
    ).rows![0].r[0].purchase_id;
    await receive(O, a, [{ item_id: (await itemsOf(a))[0].id, quantity: 4 }]);
    await receive(O, b, [{ item_id: (await itemsOf(b))[0].id, quantity: 6 }]);
    expect(await level(RA, p)).toBe(4);
    expect(await level(RA2, p)).toBe(6);
    expect(await costOf(RA, p)).toBe("100.0000");
    expect(await costOf(RA2, p)).toBe("200.0000");
  });
});

describe("receiving, outstanding quantity and supplier balances", () => {
  it("a draft or confirmed purchase adds no stock; partial then full receiving; outstanding follows", async () => {
    const p = await newProduct("R-1");
    const sa = await supplier();
    const draft = (
      await ws([
        grp({
          supplier: sa,
          status: "draft",
          items: [{ product_id: p, quantity: 3, unit_cost: 10 }],
        }),
      ])
    ).rows![0].r[0].purchase_id;
    expect(await level(RA, p)).toBe(0);
    let c = (await ctx(p)).row!;
    expect(c.draft_qty).toBe(3);
    expect(c.outstanding_qty).toBe(0);
    await call(O, "SELECT public.set_purchase_status($1,$2,'ordered')", [
      A,
      draft,
    ]);
    expect(await level(RA, p)).toBe(0);
    c = (await ctx(p)).row!;
    expect(c.outstanding_qty).toBe(3);
    const item = (await itemsOf(draft))[0].id;
    expect(
      (await receive(O, draft, [{ item_id: item, quantity: 1 }])).rows![0].s,
    ).toBe("partial");
    expect(await level(RA, p)).toBe(1);
    expect((await ctx(p)).row!.outstanding_qty).toBe(2);
    expect(
      (await receive(O, draft, [{ item_id: item, quantity: 2 }])).rows![0].s,
    ).toBe("received");
    expect(await level(RA, p)).toBe(3);
    expect((await ctx(p)).row!.outstanding_qty).toBe(0);
  });

  it("duplicate receiving is prevented (same receipt id, over-receipt)", async () => {
    const p = await newProduct("R-2");
    const sa = await supplier();
    const id = (
      await ws([
        grp({
          supplier: sa,
          items: [{ product_id: p, quantity: 5, unit_cost: 10 }],
        }),
      ])
    ).rows![0].r[0].purchase_id;
    const item = (await itemsOf(id))[0].id;
    const rid = nid();
    await receive(O, id, [{ item_id: item, quantity: 2 }], rid);
    await receive(O, id, [{ item_id: item, quantity: 2 }], rid);
    await receive(O, id, [{ item_id: item, quantity: 2 }], rid);
    expect(await level(RA, p)).toBe(2);
    expect(
      (await receive(O, id, [{ item_id: item, quantity: 4 }])).error,
    ).toMatch(/more than the quantity still expected/);
    expect(await level(RA, p)).toBe(2);
  });

  it("balances are independent per supplier; payments reduce only the paid supplier; duplicates are ignored", async () => {
    const p1 = await newProduct("B-1"),
      p2 = await newProduct("B-2");
    const sa = await supplier(),
      sb = await supplier();
    const rows = (
      await ws([
        grp({
          supplier: sa,
          invoice: "A-1",
          items: [{ product_id: p1, quantity: 10, unit_cost: 100 }],
        }),
        grp({
          supplier: sb,
          invoice: "B-1",
          items: [{ product_id: p2, quantity: 5, unit_cost: 300 }],
        }),
      ])
    ).rows![0].r;
    const pa = rows.find((x) => x.supplier_id === sa)!.purchase_id;
    const pb = rows.find((x) => x.supplier_id === sb)!.purchase_id;
    // ordered purchases are not yet a payable
    expect(Number((await summary(sa)).outstanding)).toBe(0);
    await receive(O, pa, [
      { item_id: (await itemsOf(pa))[0].id, quantity: 10 },
    ]);
    await receive(O, pb, [{ item_id: (await itemsOf(pb))[0].id, quantity: 5 }]);
    expect((await summary(sa)).outstanding).toBe("1000.00");
    expect((await summary(sb)).outstanding).toBe("1500.00");
    const pid = nid();
    const payment = {
      id: pid,
      supplier_id: sa,
      purchase_id: pa,
      amount: "400.00",
      reference: "TX-1",
    };
    expect((await pay(payment)).error).toBeUndefined();
    expect((await pay(payment)).error).toBeUndefined(); // replay: same payment, once
    expect((await summary(sa)).outstanding).toBe("600.00");
    expect((await summary(sb)).outstanding).toBe("1500.00");
    expect(
      (await pay({ supplier_id: sa, purchase_id: pa, amount: "700.00" })).error,
    ).toMatch(/more than/);
  });

  it("a partial receipt creates the payable for the whole priced total (existing policy), unknown lines excluded", async () => {
    const p1 = await newProduct("P-1"),
      p2 = await newProduct("P-2");
    const sa = await supplier();
    const id = (
      await ws([
        grp({
          supplier: sa,
          items: [
            { product_id: p1, quantity: 10, unit_cost: 100 },
            { product_id: p2, quantity: 10, cost_unknown: true },
          ],
        }),
      ])
    ).rows![0].r[0].purchase_id;
    const [i1] = await itemsOf(id);
    await receive(O, id, [{ item_id: i1.id, quantity: 1 }]);
    const s = await summary(sa);
    expect(s.outstanding).toBe("1000.00"); // priced total; the unknown line adds nothing
    expect(s.unpriced_lines).toBe(1);
  });
});

describe("preferred supplier", () => {
  it("changing the preferred supplier never changes historical purchases; only one preferred; staff refused", async () => {
    const p = await newProduct("Pref-1");
    const s1 = await supplier(),
      s2 = await supplier();
    const hist = (
      await ws([
        grp({
          supplier: s1,
          preferred: true,
          items: [{ product_id: p, quantity: 1, unit_cost: 40 }],
        }),
      ])
    ).rows![0].r[0].purchase_id;
    expect((await ctx(p)).row!.preferred_supplier_id).toBe(s1);
    const snap = JSON.stringify(await po(hist));
    expect(
      (
        await call(O, "SELECT public.set_preferred_supplier($1,$2,NULL,$3)", [
          A,
          p,
          s2,
        ])
      ).error,
    ).toBeUndefined();
    const row = (await ctx(p)).row!;
    expect(row.preferred_supplier_id).toBe(s2);
    expect(row.suppliers.filter((x) => x.is_preferred)).toHaveLength(1);
    expect(JSON.stringify(await po(hist))).toBe(snap);
    expect((await itemsOf(hist))[0].unit_cost).toBe("40.0000");
    expect(
      (
        await call(O, "SELECT public.set_preferred_supplier($1,$2,NULL,NULL)", [
          A,
          p,
        ])
      ).error,
    ).toBeUndefined();
    expect((await ctx(p)).row!.preferred_supplier_id).toBeNull();
    expect(
      (
        await call(S, "SELECT public.set_preferred_supplier($1,$2,NULL,$3)", [
          A,
          p,
          s1,
        ])
      ).error,
    ).toMatch(/Only owners/);
  });

  it("multiple suppliers per product are tracked with their own last cost", async () => {
    const p = await newProduct("Multi-1");
    const s1 = await supplier(),
      s2 = await supplier();
    await ws([
      grp({
        supplier: s1,
        items: [{ product_id: p, quantity: 1, unit_cost: 10 }],
      }),
    ]);
    await ws([
      grp({
        supplier: s2,
        items: [{ product_id: p, quantity: 1, unit_cost: 12 }],
      }),
    ]);
    const row = (await ctx(p)).row!;
    expect(row.suppliers.map((x) => x.last_cost).sort()).toEqual([10, 12]);
  });
});

describe("target stock", () => {
  it("is optional, owner-only, validated; the context returns it", async () => {
    const p = await newProduct("T-1");
    expect((await ctx(p)).row!.target_stock).toBeNull();
    expect(
      (
        await call(O, "SELECT public.set_product_target_stock($1,$2,40)", [
          A,
          p,
        ])
      ).error,
    ).toBeUndefined();
    expect((await ctx(p)).row!.target_stock).toBe(40);
    expect(
      (
        await call(O, "SELECT public.set_product_target_stock($1,$2,-1)", [
          A,
          p,
        ])
      ).error,
    ).toMatch(/between 0/);
    expect(
      (await call(S, "SELECT public.set_product_target_stock($1,$2,5)", [A, p]))
        .error,
    ).toMatch(/Only owners/);
    expect(
      (
        await call(O, "SELECT public.set_product_target_stock($1,$2,NULL)", [
          A,
          p,
        ])
      ).error,
    ).toBeUndefined();
    expect((await ctx(p)).row!.target_stock).toBeNull();
  });
});

describe("audit and isolation", () => {
  it("records who created, confirmed and received, with a timestamp", async () => {
    const p = await newProduct("Aud-1");
    const sa = await supplier();
    const id = (
      await ws([
        grp({
          supplier: sa,
          status: "draft",
          items: [{ product_id: p, quantity: 1, unit_cost: 5 }],
        }),
      ])
    ).rows![0].r[0].purchase_id;
    await call(O, "SELECT public.set_purchase_status($1,$2,'ordered')", [
      A,
      id,
    ]);
    await receive(O, id, [{ item_id: (await itemsOf(id))[0].id, quantity: 1 }]);
    const ev = await audit(id);
    expect(ev.map((e) => e.event_type)).toEqual(
      expect.arrayContaining([
        "PURCHASE_CREATED",
        "PURCHASE_CONFIRMED",
        "PURCHASE_RECEIVED",
      ]),
    );
    expect(ev.every((e) => e.user_id === O)).toBe(true);
    const created = ev.find((e) => e.event_type === "PURCHASE_CREATED")!;
    expect(JSON.stringify(created.payload)).toContain("unit_cost");
  });

  it("another shop's product, supplier or location is refused; staff and anon are denied", async () => {
    const mine = await newProduct("Iso-1");
    const foreign = await newProduct("Iso-B", B, RB);
    const sa = await supplier();
    const sb = await supplier("Foreign Sup", B, OB);
    const before = await counts();
    expect(
      (
        await ws([
          grp({
            supplier: sa,
            items: [{ product_id: foreign, quantity: 1, unit_cost: 5 }],
          }),
        ])
      ).error,
    ).toMatch(/not found/i);
    expect(
      (
        await ws([
          grp({
            supplier: sb,
            items: [{ product_id: mine, quantity: 1, unit_cost: 5 }],
          }),
        ])
      ).error,
    ).toMatch(/Supplier not found/);
    expect(
      (
        await ws([
          grp({
            supplier: sa,
            loc: RB,
            items: [{ product_id: mine, quantity: 1, unit_cost: 5 }],
          }),
        ])
      ).error,
    ).toMatch(/destination location/);
    expect(await counts()).toEqual(before);
    expect(
      (
        await ws(
          [
            grp({
              supplier: sa,
              items: [{ product_id: mine, quantity: 1, unit_cost: 5 }],
            }),
          ],
          S,
        )
      ).error,
    ).toMatch(/Only owners/);
    expect((await ctx(mine, null, RA, S)).error).toMatch(/Only owners/);
    expect((await ctx(foreign)).row).toBeUndefined(); // no information about another shop
    expect(
      (await call(S, "SELECT * FROM public.supplier_products")).rows,
    ).toEqual([]);
    expect(
      (
        await runAs(
          db,
          "anon",
          null,
          "SELECT public.save_restock_workspace($1,'[]')",
          [A],
        )
      ).error,
    ).toBeDefined();
    expect(
      (
        await call(
          O,
          "INSERT INTO public.supplier_products (shop_id,supplier_id,product_id) VALUES ($1,$2,$3)",
          [A, sa, mine],
        )
      ).error,
    ).toMatch(/permission denied/);
  });

  it("every new function pins search_path and is not executable by anon", async () => {
    const rows = await admin<{
      proname: string;
      cfg: string | null;
      anon: boolean;
    }>(
      `SELECT proname, proconfig::text cfg, has_function_privilege('anon', oid, 'EXECUTE') anon FROM pg_proc
        WHERE pronamespace='public'::regnamespace AND proname IN ('save_restock_workspace','get_restock_context','set_preferred_supplier',
          'set_product_target_stock','set_purchase_item_cost','set_purchase_invoice','_purchase_audit','_touch_supplier_products','_do_set_preferred')`,
    );
    expect(rows).toHaveLength(9);
    for (const r of rows) {
      expect(r.cfg, r.proname).toMatch(/search_path/);
      expect(r.anon, r.proname).toBe(false);
    }
  });

  it("existing manual restock and sales-side stock keep working with no supplier, purchase or cost", async () => {
    const p = await newProduct("Manual-1");
    const r = await call(
      O,
      "SELECT public.record_inventory_movement($1::jsonb)",
      [
        JSON.stringify({
          shop_id: A,
          product_id: p,
          location_id: RA,
          quantity: 7,
          movement_type: "RESTOCK",
          idempotency_key: "m" + nid(),
        }),
      ],
    );
    expect(r.error).toBeUndefined();
    expect(await level(RA, p)).toBe(7);
    expect(await costOf(RA, p)).toBeNull();
  });
});
