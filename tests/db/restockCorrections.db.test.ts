/**
 * 20261203140000_restock_corrections: patch-style invoice updates, strict attachment
 * paths, no receiving of drafts, per-location / per-size targets and suggestions.
 * Full migration chain on PGlite (single connection: no concurrency claims).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ID, TestDb } from "./harness";
import { chainSql, fullChainDb } from "./fullChain";
import { runAs, seedUsers } from "./roleHelpers";

const O = ID(9901),
  S = ID(9902);
const A = ID(9910),
  B = ID(9911);
const R1 = ID(9920),
  R2 = ID(9921),
  RB = ID(9922);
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

let sup: string;
const mkProduct = async (name: string, room = R1, shop = A) => {
  const id = nid();
  await admin(
    "INSERT INTO public.products (id,shop_id,room_id,name,sku,category,quantity,price,min_stock) VALUES ($1,$2,$3,$4,$5,'Tires',0,100,2)",
    [id, shop, room, name, "SKU-" + id.slice(-6)],
  );
  return id;
};
const stock = async (pid: string, room: string, qty: number) => {
  const r = await call(
    O,
    "SELECT public.record_inventory_movement($1::jsonb)",
    [
      JSON.stringify({
        shop_id: A,
        product_id: pid,
        location_id: room,
        quantity: qty,
        movement_type: "RESTOCK",
        idempotency_key: "k" + nid(),
      }),
    ],
  );
  expect(r.error).toBeUndefined();
};
const mkVariant = async (
  pid: string,
  size: string,
  level: { room: string; qty: number; min?: number }[],
) => {
  const id = nid();
  await admin(
    "INSERT INTO public.product_variants (id,product_id,size,quantity,min_stock) VALUES ($1,$2,$3,0,1)",
    [id, pid, size],
  );
  for (const l of level) {
    await admin(
      "INSERT INTO public.inventory_levels (shop_id,room_id,product_id,variant_id,quantity,min_stock) VALUES ($1,$2,$3,$4,$5,$6)",
      [A, l.room, pid, id, l.qty, l.min ?? 3],
    );
  }
  return id;
};
const savePurchase = (
  purchase: Record<string, unknown>,
  items: unknown[],
  user = O,
) =>
  call<{ id: string }>(
    user,
    "SELECT public.save_purchase($1::jsonb,$2::jsonb) AS id",
    [
      JSON.stringify({
        shop_id: A,
        supplier_id: sup,
        location_id: R1,
        status: "draft",
        ...purchase,
      }),
      JSON.stringify(items),
    ],
  );
const po = async (id: string) =>
  (
    await admin<{
      invoice_status: string;
      invoice_reference: string | null;
      invoice_date: string | null;
      invoice_attachment_path: string | null;
      status: string;
      grand_total: string;
    }>(
      "SELECT invoice_status, invoice_reference, invoice_date::text, invoice_attachment_path, status::text, grand_total::text FROM public.purchase_orders WHERE id=$1",
      [id],
    )
  )[0];
const inv = (
  id: string,
  changes: Record<string, unknown>,
  user = O,
  shop = A,
) =>
  call<{ r: { changed: string[] } }>(
    user,
    "SELECT public.update_purchase_invoice($1,$2,$3::jsonb) AS r",
    [shop, id, JSON.stringify(changes)],
  );
const events = async (id: string, like = "PURCHASE_INVOICE%") =>
  admin<{
    event_type: string;
    payload: Record<string, unknown>;
    user_id: string;
  }>(
    "SELECT event_type, payload, user_id FROM public.audit_logs WHERE entity_id=$1 AND event_type LIKE $2 ORDER BY created_at, id",
    [id, like],
  );
const newPo = async (extra: Record<string, unknown> = {}) => {
  const pid = await mkProduct("P" + nid());
  const r = await savePurchase({ id: nid(), ...extra }, [
    { product_id: pid, quantity: 4, unit_cost: 10 },
  ]);
  expect(r.error).toBeUndefined();
  return { id: r.rows![0].id, pid };
};

beforeAll(async () => {
  db = await fullChainDb();
  await seedUsers(db, [
    [O, "o@t.test"],
    [S, "s@t.test"],
  ]);
  await db.exec(`
    INSERT INTO public.shops (id,name) VALUES ('${A}','A'),('${B}','B');
    INSERT INTO public.shop_members (shop_id,user_id,role) VALUES ('${A}','${O}','owner'),('${B}','${O}','owner'),('${A}','${S}','staff');
    INSERT INTO public.rooms (id,shop_id,name) VALUES ('${R1}','${A}','Main'),('${R2}','${A}','Branch'),('${RB}','${B}','RB');`);
  sup = (
    await call<{ id: string }>(
      O,
      "SELECT public.save_supplier($1::jsonb) AS id",
      [JSON.stringify({ shop_id: A, name: "Sup" })],
    )
  ).rows![0].id;
}, 300_000);
afterAll(async () => db?.close());

describe("1. invoice updates are patches", () => {
  it("status only: the reference and the date are preserved; exactly one audit row (the status change)", async () => {
    const { id } = await newPo({
      invoice_reference: "INV-1",
      invoice_date: "2026-11-30",
    });
    const before = (await events(id)).length;
    expect((await inv(id, { status: "LOST" })).error).toBeUndefined();
    expect(await po(id)).toMatchObject({
      invoice_status: "LOST",
      invoice_reference: "INV-1",
      invoice_date: "2026-11-30",
    });
    const ev = (await events(id)).slice(before);
    expect(ev.map((e) => e.event_type)).toEqual([
      "PURCHASE_INVOICE_STATUS_CHANGED",
    ]);
    expect(ev[0].payload).toMatchObject({
      from_status: "RECEIVED",
      to_status: "LOST",
    });
    expect(ev[0].user_id).toBe(O);
  });

  it("reference only: the status and the date are preserved; the event lists only the reference", async () => {
    const { id } = await newPo({
      invoice_reference: "INV-1",
      invoice_date: "2026-11-30",
      invoice_status: "PENDING",
    });
    const before = (await events(id)).length;
    const r = await inv(id, { reference: "INV-2" });
    expect(r.rows![0].r.changed).toEqual(["reference"]);
    expect(await po(id)).toMatchObject({
      invoice_status: "PENDING",
      invoice_reference: "INV-2",
      invoice_date: "2026-11-30",
    });
    const ev = (await events(id)).slice(before);
    expect(ev).toHaveLength(1);
    expect(ev[0].event_type).toBe("PURCHASE_INVOICE_CHANGED");
    expect(ev[0].payload).toEqual({
      changes: { reference: { from: "INV-1", to: "INV-2" } },
    });
  });

  it("date only: the reference and the status are preserved", async () => {
    const { id } = await newPo({
      invoice_reference: "INV-1",
      invoice_date: "2026-11-30",
      invoice_status: "LOST",
    });
    expect((await inv(id, { date: "2026-12-02" })).rows![0].r.changed).toEqual([
      "date",
    ]);
    expect(await po(id)).toMatchObject({
      invoice_status: "LOST",
      invoice_reference: "INV-1",
      invoice_date: "2026-12-02",
    });
  });

  it("an unchanged request writes nothing: no update, no audit row, updated_at untouched", async () => {
    const { id } = await newPo({
      invoice_reference: "INV-1",
      invoice_date: "2026-11-30",
    });
    const before = (
      await admin<{ u: string }>(
        "SELECT updated_at::text u FROM public.purchase_orders WHERE id=$1",
        [id],
      )
    )[0].u;
    const n = (await events(id, "%")).length;
    const r = await inv(id, {
      reference: "INV-1",
      date: "2026-11-30",
      status: "RECEIVED",
    });
    expect(r.rows![0].r.changed).toEqual([]);
    expect((await events(id, "%")).length).toBe(n);
    expect(
      (
        await admin<{ u: string }>(
          "SELECT updated_at::text u FROM public.purchase_orders WHERE id=$1",
          [id],
        )
      )[0].u,
    ).toBe(before);
    expect((await inv(id, {})).rows![0].r.changed).toEqual([]);
  });

  it("an explicit null clears a field; the others stay", async () => {
    const { id } = await newPo({
      invoice_reference: "INV-1",
      invoice_date: "2026-11-30",
    });
    expect((await inv(id, { reference: null })).error).toBeUndefined();
    expect(await po(id)).toMatchObject({
      invoice_reference: null,
      invoice_date: "2026-11-30",
      invoice_status: "RECEIVED",
    });
    expect((await inv(id, { date: null })).error).toBeUndefined();
    expect((await po(id)).invoice_date).toBeNull();
  });

  it("a combined change records only what changed, with the actor and the purchase", async () => {
    const { id } = await newPo({
      invoice_reference: "INV-1",
      invoice_date: "2026-11-30",
    });
    const before = (await events(id)).length;
    await inv(id, { reference: "INV-1", date: "2026-12-05", status: "LOST" });
    const ev = (await events(id)).slice(before);
    const changed = ev.find((e) => e.event_type === "PURCHASE_INVOICE_CHANGED");
    expect(changed?.payload).toEqual({
      changes: { date: { from: "2026-11-30", to: "2026-12-05" } },
    });
    expect(ev.every((e) => e.user_id === O)).toBe(true);
    expect(ev.map((e) => e.event_type).sort()).toEqual([
      "PURCHASE_INVOICE_CHANGED",
      "PURCHASE_INVOICE_STATUS_CHANGED",
    ]);
  });

  it("refuses unknown fields, a cleared status, bad types and bad dates, and changes nothing", async () => {
    const { id } = await newPo({ invoice_reference: "INV-1" });
    const snap = JSON.stringify(await po(id));
    expect((await inv(id, { colour: "red" })).error).toMatch(
      /Unknown invoice field/,
    );
    expect((await inv(id, { status: null })).error).toMatch(
      /cannot be cleared/,
    );
    expect((await inv(id, { status: "SOMETIMES" })).error).toMatch(/not valid/);
    expect((await inv(id, { reference: 5 })).error).toMatch(/must be text/);
    expect((await inv(id, { date: "not-a-date" })).error).toMatch(
      /date is not valid/,
    );
    expect((await inv(id, { reference: "x".repeat(101) })).error).toMatch(
      /too long/,
    );
    expect((await inv(id, { status: "NOT_ISSUED" })).error).toMatch(
      /cannot be changed/,
    );
    expect(JSON.stringify(await po(id))).toBe(snap);
  });

  it("owner-only and shop-scoped: staff, anon, another shop and a cancelled purchase are refused", async () => {
    const { id } = await newPo();
    expect((await inv(id, { status: "LOST" }, S)).error).toMatch(/Only owners/);
    expect(
      (
        await runAs(
          db,
          "anon",
          null,
          "SELECT public.update_purchase_invoice($1,$2,'{}')",
          [A, id],
        )
      ).error,
    ).toBeDefined();
    expect((await inv(id, { status: "LOST" }, O, B)).error).toMatch(
      /Purchase not found/,
    );
    expect((await po(id)).invoice_status).toBe("NOT_ISSUED");
    await call(O, "SELECT public.set_purchase_status($1,$2,'cancelled')", [
      A,
      id,
    ]);
    expect((await inv(id, { status: "LOST" })).error).toMatch(/cancelled/);
  });

  it("a LOST invoice changes no money, supplier, stock or status of the purchase", async () => {
    const { id } = await newPo({ status: "ordered" });
    const m0 = (
      await admin<{ n: number }>(
        "SELECT count(*)::int n FROM public.inventory_movements",
      )
    )[0].n;
    const before = await po(id);
    await inv(id, { status: "LOST" });
    const after = await po(id);
    expect({ ...after, invoice_status: "" }).toEqual({
      ...before,
      invoice_status: "",
    });
    expect(
      (
        await admin<{ n: number }>(
          "SELECT count(*)::int n FROM public.inventory_movements",
        )
      )[0].n,
    ).toBe(m0);
  });

  it("the 6-argument set_purchase_invoice still works (full replace of reference/date) and no longer audits a no-op", async () => {
    const { id } = await newPo({
      invoice_reference: "INV-1",
      invoice_date: "2026-11-30",
    });
    const n = (await events(id, "%")).length;
    expect(
      (
        await call(
          O,
          "SELECT public.set_purchase_invoice($1,$2,'INV-1','2026-11-30',NULL,NULL)",
          [A, id],
        )
      ).error,
    ).toBeUndefined();
    expect((await events(id, "%")).length).toBe(n);
    expect(
      (
        await call(
          O,
          "SELECT public.set_purchase_invoice($1,$2,NULL,NULL,NULL,NULL)",
          [A, id],
        )
      ).error,
    ).toBeUndefined();
    expect(await po(id)).toMatchObject({
      invoice_reference: null,
      invoice_date: null,
    });
  });
});

describe("2. editing a purchase keeps its invoice fields", () => {
  it("re-saving without invoice keys preserves reference and date; explicit null clears; no spurious audit", async () => {
    const { id, pid } = await newPo({
      invoice_reference: "INV-1",
      invoice_date: "2026-11-30",
      invoice_status: "LOST",
    });
    const items = [{ product_id: pid, quantity: 6, unit_cost: 10 }];
    const n = (await events(id)).length;
    expect((await savePurchase({ id }, items)).error).toBeUndefined();
    expect(await po(id)).toMatchObject({
      invoice_reference: "INV-1",
      invoice_date: "2026-11-30",
      invoice_status: "LOST",
      grand_total: "60.00",
    });
    expect((await events(id)).length).toBe(n);
    expect(
      (await savePurchase({ id, invoice_reference: null }, items)).error,
    ).toBeUndefined();
    expect(await po(id)).toMatchObject({
      invoice_reference: null,
      invoice_date: "2026-11-30",
    });
  });
});

describe("6. attachment path allowlist (validation only; no upload exists)", () => {
  const ok = async (id: string, file: string) =>
    inv(id, { attachment_path: `${A}/${id}/${file}` });
  it("accepts <shop>/<purchase>/<file name> and clears with null", async () => {
    const { id } = await newPo();
    expect((await ok(id, "invoice-1.pdf")).error).toBeUndefined();
    expect((await po(id)).invoice_attachment_path).toBe(
      `${A}/${id}/invoice-1.pdf`,
    );
    expect((await inv(id, { attachment_path: null })).error).toBeUndefined();
    expect((await po(id)).invoice_attachment_path).toBeNull();
  });
  const bad: [string, (id: string) => string][] = [
    ["other shop", (id) => `${B}/${id}/a.pdf`],
    ["other purchase", () => `${A}/${ID(1)}/a.pdf`],
    ["no prefix", () => "a.pdf"],
    ["plain traversal", (id) => `${A}/${id}/../x.pdf`],
    ["traversal in name", (id) => `${A}/${id}/a..pdf`],
    ["encoded traversal", (id) => `${A}/${id}/%2e%2e/x`],
    ["encoded slash", (id) => `${A}/${id}/a%2fb.pdf`],
    ["percent in name", (id) => `${A}/${id}/a%20b.pdf`],
    ["URL", (id) => `${A}/${id}/https://evil.example/x`],
    ["scheme only", (id) => `https://evil.example/${A}/${id}/a.pdf`],
    ["backslash", (id) => `${A}/${id}/a\\b.pdf`],
    ["double slash", (id) => `${A}//${id}/a.pdf`],
    ["extra folder", (id) => `${A}/${id}/sub/a.pdf`],
    ["trailing slash", (id) => `${A}/${id}/`],
    ["empty name", (id) => `${A}/${id}/.`],
    ["leading dot name", (id) => `${A}/${id}/.hidden`],
    ["space", (id) => `${A}/${id}/a b.pdf`],
    ["newline", (id) => `${A}/${id}/a${String.fromCharCode(10)}b.pdf`],
    ["tab", (id) => `${A}/${id}/a${String.fromCharCode(9)}b.pdf`],
    ["control char", (id) => `${A}/${id}/a${String.fromCharCode(1)}b.pdf`],
    ["very long name", (id) => `${A}/${id}/${"a".repeat(201)}.pdf`],
  ];
  for (const [label, make] of bad) {
    it(`rejects: ${label}`, async () => {
      const { id } = await newPo();
      const r = await inv(id, { attachment_path: make(id) });
      expect(r.error, label).toMatch(/attachment path is not valid/);
      expect((await po(id)).invoice_attachment_path).toBeNull();
    });
  }
  it("rejects a non-string path", async () => {
    const { id } = await newPo();
    expect((await inv(id, { attachment_path: 42 })).error).toMatch(/not valid/);
  });
});

describe("3. a draft cannot be received", () => {
  it("is refused with no stock, no ledger row, no receipt and no payable; confirming first allows it", async () => {
    const pid = await mkProduct("Recv");
    const id = nid();
    expect(
      (
        await savePurchase({ id }, [
          { product_id: pid, quantity: 5, unit_cost: 100 },
        ])
      ).error,
    ).toBeUndefined();
    const item = (
      await admin<{ id: string }>(
        "SELECT id FROM public.po_items WHERE po_id=$1",
        [id],
      )
    )[0].id;
    const counts = async () =>
      (
        await admin<Record<string, number>>(
          `SELECT (SELECT count(*) FROM public.inventory_movements)::int mv, (SELECT count(*) FROM public.purchase_receipts)::int rc,
              (SELECT COALESCE(sum(quantity),0) FROM public.inventory_levels WHERE product_id='${pid}')::int st`,
        )
      )[0];
    const before = await counts();
    const summary = () =>
      call<{ outstanding: string }>(
        O,
        "SELECT outstanding::text FROM public.get_supplier_summaries($1) WHERE supplier_id=$2",
        [A, sup],
      );
    const owed0 = (await summary()).rows![0].outstanding;
    const rid = nid();
    const r = await call(
      O,
      "SELECT public.receive_purchase($1,$2,$3,$4::jsonb)",
      [A, id, rid, JSON.stringify([{ item_id: item, quantity: 5 }])],
    );
    expect(r.error).toMatch(/Confirm this purchase/);
    expect(await counts()).toEqual(before);
    expect((await summary()).rows![0].outstanding).toBe(owed0);
    expect((await po(id)).status).toBe("draft");
    // confirm, then the SAME receipt id works once and is idempotent
    expect(
      (
        await call(O, "SELECT public.set_purchase_status($1,$2,'ordered')", [
          A,
          id,
        ])
      ).error,
    ).toBeUndefined();
    expect(
      (
        await call(O, "SELECT public.receive_purchase($1,$2,$3,$4::jsonb)", [
          A,
          id,
          rid,
          JSON.stringify([{ item_id: item, quantity: 2 }]),
        ])
      ).error,
    ).toBeUndefined();
    expect(
      (
        await call(O, "SELECT public.receive_purchase($1,$2,$3,$4::jsonb)", [
          A,
          id,
          rid,
          JSON.stringify([{ item_id: item, quantity: 2 }]),
        ])
      ).error,
    ).toBeUndefined();
    expect((await counts()).st).toBe(2);
    expect((await po(id)).status).toBe("partial");
    expect(
      (
        await call(O, "SELECT public.receive_purchase($1,$2,$3,$4::jsonb)", [
          A,
          id,
          nid(),
          JSON.stringify([{ item_id: item, quantity: 3 }]),
        ])
      ).error,
    ).toBeUndefined();
    expect((await counts()).st).toBe(5);
    expect((await po(id)).status).toBe("received");
  });

  it("a draft that is replayed AFTER it was confirmed and received still answers idempotently", async () => {
    const pid = await mkProduct("Replay");
    const id = nid();
    await savePurchase({ id, status: "ordered" }, [
      { product_id: pid, quantity: 1, unit_cost: 1 },
    ]);
    const item = (
      await admin<{ id: string }>(
        "SELECT id FROM public.po_items WHERE po_id=$1",
        [id],
      )
    )[0].id;
    const rid = nid();
    await call(O, "SELECT public.receive_purchase($1,$2,$3,$4::jsonb)", [
      A,
      id,
      rid,
      JSON.stringify([{ item_id: item, quantity: 1 }]),
    ]);
    const again = await call(
      O,
      "SELECT public.receive_purchase($1,$2,$3,$4::jsonb) AS s",
      [A, id, rid, JSON.stringify([{ item_id: item, quantity: 1 }])],
    );
    expect(again.error).toBeUndefined();
    expect(
      Number(
        (
          await admin<{ q: number }>(
            "SELECT COALESCE(sum(quantity),0)::int q FROM public.inventory_levels WHERE product_id=$1",
            [pid],
          )
        )[0].q,
      ),
    ).toBe(1);
  });
});

describe("3b. no alternate route lets a draft gain stock or become payable", () => {
  it("every RPC and direct-write route is refused or inert; stock, ledger, receipts and supplier balance never change", async () => {
    const pid = await mkProduct("NoRoute");
    const id = nid();
    expect(
      (
        await savePurchase({ id }, [
          { product_id: pid, quantity: 5, unit_cost: 100 },
        ])
      ).error,
    ).toBeUndefined();
    const item = (
      await admin<{ id: string }>(
        "SELECT id FROM public.po_items WHERE po_id=$1",
        [id],
      )
    )[0].id;
    // the balance is read as the owner
    const owed = async () =>
      (
        await call<{ o: string }>(
          O,
          "SELECT COALESCE(sum(outstanding),0)::text o FROM public.get_supplier_summaries($1)",
          [A],
        )
      ).rows![0].o;
    const stockNow = async () =>
      Number(
        (
          await admin<{ q: number }>(
            "SELECT COALESCE(sum(quantity),0)::int q FROM public.inventory_levels WHERE product_id=$1",
            [pid],
          )
        )[0].q,
      );
    const counts = async () =>
      JSON.stringify(
        await admin(
          "SELECT (SELECT count(*) FROM public.inventory_movements)::int mv, (SELECT count(*) FROM public.purchase_receipts)::int rc",
        ),
      );
    const before = {
      c: await counts(),
      owed: await owed(),
      st: await stockNow(),
      po: await po(id),
    };

    const attempts: [string, Promise<{ error?: string }>][] = [
      [
        "receive_purchase",
        call(O, "SELECT public.receive_purchase($1,$2,$3,$4::jsonb)", [
          A,
          id,
          nid(),
          JSON.stringify([{ item_id: item, quantity: 5 }]),
        ]),
      ],
      [
        "save_purchase status received",
        savePurchase({ id, status: "received" }, [
          { product_id: pid, quantity: 5, unit_cost: 100 },
        ]),
      ],
      [
        "save_purchase status partial",
        savePurchase({ id, status: "partial" }, [
          { product_id: pid, quantity: 5, unit_cost: 100 },
        ]),
      ],
      [
        "set_purchase_status received",
        call(O, "SELECT public.set_purchase_status($1,$2,'received')", [A, id]),
      ],
      [
        "set_purchase_status partial",
        call(O, "SELECT public.set_purchase_status($1,$2,'partial')", [A, id]),
      ],
      [
        "direct UPDATE purchase_orders",
        call(
          O,
          "UPDATE public.purchase_orders SET status='received' WHERE id=$1",
          [id],
        ),
      ],
      [
        "direct UPDATE po_items",
        call(O, "UPDATE public.po_items SET qty_received=5 WHERE id=$1", [
          item,
        ]),
      ],
      [
        "direct INSERT receipt",
        call(
          O,
          "INSERT INTO public.purchase_receipts (id,shop_id,po_id) VALUES ($1,$2,$3)",
          [nid(), A, id],
        ),
      ],
      [
        "staff receive_purchase",
        call(S, "SELECT public.receive_purchase($1,$2,$3,$4::jsonb)", [
          A,
          id,
          nid(),
          JSON.stringify([{ item_id: item, quantity: 1 }]),
        ]),
      ],
    ];
    for (const [label, pr] of attempts) {
      const r = await pr;
      const stillDraft = (await po(id)).status === "draft";
      // Either refused, or (for a direct UPDATE that RLS filters out) inert: nothing may change.
      expect(stillDraft, label).toBe(true);
      expect(await counts(), label).toBe(before.c);
      expect(await stockNow(), label).toBe(before.st);
      expect(await owed(), label).toBe(before.owed);
      if (
        label !== "direct UPDATE purchase_orders" &&
        label !== "direct UPDATE po_items"
      )
        expect(r.error, label).toBeDefined();
    }
    expect(await po(id)).toEqual(before.po);
  });

  it("a generic inventory 'Receive Shipment' adjustment touches no purchase and creates no payable", async () => {
    const pid = await mkProduct("Adhoc");
    const id = nid();
    await savePurchase({ id }, [
      { product_id: pid, quantity: 5, unit_cost: 100 },
    ]);
    const owed0 = (
      await call<{ o: string }>(
        O,
        "SELECT COALESCE(sum(outstanding),0)::text o FROM public.get_supplier_summaries($1)",
        [A],
      )
    ).rows![0].o;
    await stock(pid, R1, 3);
    expect((await po(id)).status).toBe("draft");
    expect(
      (
        await admin<{ q: number }>(
          "SELECT qty_received::int q FROM public.po_items WHERE po_id=$1",
          [id],
        )
      )[0].q,
    ).toBe(0);
    expect(
      (
        await call<{ o: string }>(
          O,
          "SELECT COALESCE(sum(outstanding),0)::text o FROM public.get_supplier_summaries($1)",
          [A],
        )
      ).rows![0].o,
    ).toBe(owed0);
  });
});

describe("4. targets per location and size, suggestions", () => {
  const ctx = async (
    pid: string,
    vid: string | null,
    room: string | null,
    user = O,
  ) => {
    const r = await call<{ c: Record<string, unknown>[] }>(
      user,
      "SELECT public.get_restock_context($1,$2::jsonb) AS c",
      [
        A,
        JSON.stringify([
          { product_id: pid, variant_id: vid, location_id: room },
        ]),
      ],
    );
    return {
      error: r.error,
      row: r.rows?.[0]?.c?.[0] as
        | Record<string, number | string | null>
        | undefined,
    };
  };
  const target = (
    room: string,
    pid: string,
    vid: string | null,
    t: number | null,
    user = O,
  ) =>
    call(user, "SELECT public.set_stock_target($1,$2,$3,$4,$5)", [
      A,
      room,
      pid,
      vid,
      t,
    ]);

  it("the same product has a different target and current stock in each location", async () => {
    const pid = await mkProduct("Multi-loc", R1);
    await stock(pid, R1, 3);
    await stock(pid, R2, 20);
    expect((await target(R1, pid, null, 30)).error).toBeUndefined();
    expect((await target(R2, pid, null, 25)).error).toBeUndefined();
    const a = (await ctx(pid, null, R1)).row!;
    const b = (await ctx(pid, null, R2)).row!;
    expect([
      a.current_qty,
      a.target_stock,
      a.target_source,
      a.suggested_qty,
    ]).toEqual([3, 30, "location", 27]);
    expect([b.current_qty, b.target_stock, b.suggested_qty]).toEqual([
      20, 25, 5,
    ]);
  });

  it("each size has its own target and stock; a product-level target does not apply to a size", async () => {
    const pid = await mkProduct("Sized", R1);
    const v1 = await mkVariant(pid, "205/55R16", [
      { room: R1, qty: 4, min: 3 },
      { room: R2, qty: 9 },
    ]);
    const v2 = await mkVariant(pid, "225/45R17", [
      { room: R1, qty: 1, min: 6 },
    ]);
    await target(R1, pid, v1, 12);
    await target(R1, pid, v2, 8);
    await target(R1, pid, null, 99); // product-level row must never leak into a size
    const x = (await ctx(pid, v1, R1)).row!;
    const y = (await ctx(pid, v2, R1)).row!;
    const z = (await ctx(pid, v1, R2)).row!;
    expect([
      x.current_qty,
      x.target_stock,
      x.suggested_qty,
      x.min_stock,
    ]).toEqual([4, 12, 8, 3]);
    expect([
      y.current_qty,
      y.target_stock,
      y.suggested_qty,
      y.min_stock,
    ]).toEqual([1, 8, 7, 6]);
    expect([z.current_qty, z.target_stock, z.suggested_qty]).toEqual([
      9,
      null,
      null,
    ]); // no target at this location/size: nothing suggested
  });

  it("outstanding counts only ordered/partial remaining quantities at that location; draft, cancelled, received and other locations do not", async () => {
    const pid = await mkProduct("Outstanding", R1);
    await stock(pid, R1, 2);
    await target(R1, pid, null, 50);
    const mk = async (status: string, qty: number, room = R1) => {
      const id = nid();
      expect(
        (
          await savePurchase(
            {
              id,
              status: status === "cancelled" ? "ordered" : status,
              location_id: room,
            },
            [{ product_id: pid, quantity: qty, unit_cost: 5 }],
          )
        ).error,
      ).toBeUndefined();
      return id;
    };
    await mk("ordered", 10);
    const part = await mk("ordered", 8);
    const item = (
      await admin<{ id: string }>(
        "SELECT id FROM public.po_items WHERE po_id=$1",
        [part],
      )
    )[0].id;
    await call(O, "SELECT public.receive_purchase($1,$2,$3,$4::jsonb)", [
      A,
      part,
      nid(),
      JSON.stringify([{ item_id: item, quantity: 3 }]),
    ]); // 5 still expected, 3 now in stock
    const full = await mk("ordered", 4);
    const fi = (
      await admin<{ id: string }>(
        "SELECT id FROM public.po_items WHERE po_id=$1",
        [full],
      )
    )[0].id;
    await call(O, "SELECT public.receive_purchase($1,$2,$3,$4::jsonb)", [
      A,
      full,
      nid(),
      JSON.stringify([{ item_id: fi, quantity: 4 }]),
    ]); // fully received: 0 outstanding
    const canc = await mk("cancelled", 7);
    await call(O, "SELECT public.set_purchase_status($1,$2,'cancelled')", [
      A,
      canc,
    ]);
    await mk("draft", 6);
    await mk("ordered", 9, R2); // another location
    const c = (await ctx(pid, null, R1)).row!;
    expect(c.outstanding_qty).toBe(15); // 10 + 5
    expect(c.draft_qty).toBe(6);
    expect(c.current_qty).toBe(9); // 2 + 3 + 4 received
    expect(c.suggested_qty).toBe(26); // 50 - 9 - 15
  });

  it("never suggests a negative quantity, and nothing without a target", async () => {
    const pid = await mkProduct("Over", R1);
    await stock(pid, R1, 100);
    await target(R1, pid, null, 10);
    expect((await ctx(pid, null, R1)).row!.suggested_qty).toBe(0);
    await target(R1, pid, null, null);
    const row = (await ctx(pid, null, R1)).row!;
    expect([row.target_stock, row.suggested_qty, row.target_source]).toEqual([
      null,
      null,
      null,
    ]);
  });

  it("setting a target is owner-only, validated, shop-scoped and audited; null removes it", async () => {
    const pid = await mkProduct("Guard", R1);
    expect((await target(R1, pid, null, 5, S)).error).toMatch(/Only owners/);
    expect((await target(R1, pid, null, -1)).error).toMatch(/between 0/);
    expect((await target(RB, pid, null, 5)).error).toMatch(
      /Location not found/,
    );
    expect((await target(R1, ID(7), null, 5)).error).toMatch(
      /Product not found/,
    );
    const other = await mkProduct("Other", R1);
    const v = await mkVariant(other, "x", [{ room: R1, qty: 1 }]);
    expect((await target(R1, pid, v, 5)).error).toMatch(/Size not found/);
    expect(
      (
        await runAs(
          db,
          "anon",
          null,
          "SELECT public.set_stock_target($1,$2,$3,NULL,1)",
          [A, R1, pid],
        )
      ).error,
    ).toBeDefined();
    expect((await target(R1, pid, null, 7)).error).toBeUndefined();
    expect((await target(R1, pid, null, 7)).error).toBeUndefined(); // same value again: no second audit row
    expect((await target(R1, pid, null, 9)).error).toBeUndefined();
    const ev = await events(pid, "STOCK_TARGET_SET");
    expect(ev.map((e) => e.payload)).toEqual([
      { room_id: R1, variant_id: null, from: null, to: 7 },
      { room_id: R1, variant_id: null, from: 7, to: 9 },
    ]);
    expect((await target(R1, pid, null, null)).error).toBeUndefined();
    expect(
      Number(
        (
          await admin<{ n: number }>(
            "SELECT count(*)::int n FROM public.stock_targets WHERE product_id=$1",
            [pid],
          )
        )[0].n,
      ),
    ).toBe(0);
    expect((await call(S, "SELECT * FROM public.stock_targets")).rows).toEqual(
      [],
    );
    expect(
      (
        await call(
          O,
          "INSERT INTO public.stock_targets (shop_id,room_id,product_id,target_stock) VALUES ($1,$2,$3,1)",
          [A, R1, pid],
        )
      ).error,
    ).toMatch(/permission denied/);
  });

  it("another shop's product or location returns nothing", async () => {
    const pid = await mkProduct("Mine", R1);
    const r = await call<{ c: unknown[] }>(
      O,
      "SELECT public.get_restock_context($1,$2::jsonb) AS c",
      [B, JSON.stringify([{ product_id: pid, location_id: RB }])],
    );
    expect(r.rows![0].c).toEqual([]);
  });
});

describe("4b. migration of the legacy product-level target", () => {
  it("copies it only where unambiguous; everything else keeps its value, flagged and not applied", async () => {
    const old = await fullChainDb({ before: "20261203140000" });
    try {
      const OO = ID(9801),
        AA = ID(9810),
        X1 = ID(9820),
        X2 = ID(9821);
      await seedUsers(old, [[OO, "o@t.test"]]);
      await old.exec(`
        INSERT INTO public.shops (id,name) VALUES ('${AA}','A');
        INSERT INTO public.shop_members (shop_id,user_id,role) VALUES ('${AA}','${OO}','owner');
        INSERT INTO public.rooms (id,shop_id,name) VALUES ('${X1}','${AA}','Main'),('${X2}','${AA}','Branch');`);
      const mk = async (name: string, target: number | null, room: string) => {
        const id = ID(9830 + Math.floor(Math.random() * 100000));
        await old.asAdmin();
        await old.query(
          "INSERT INTO public.products (id,shop_id,room_id,name,sku,category,quantity,price,min_stock,target_stock) VALUES ($1,$2,$3,$4,$5,'Tires',0,1,1,$6)",
          [id, AA, room, name, "S" + id.slice(-5), target],
        );
        return id;
      };
      const lvl = async (
        pid: string,
        room: string,
        vid: string | null = null,
      ) => {
        await old.asAdmin();
        await old.query(
          "INSERT INTO public.inventory_levels (shop_id,room_id,product_id,variant_id,quantity) VALUES ($1,$2,$3,$4,5)",
          [AA, room, pid, vid],
        );
      };
      const single = await mk("single", 40, X1);
      await lvl(single, X1);
      const multi = await mk("multi", 40, X1);
      await lvl(multi, X1);
      await lvl(multi, X2);
      const sized = await mk("sized", 40, X1);
      await old.asAdmin();
      const vid = ID(9999);
      await old.query(
        "INSERT INTO public.product_variants (id,product_id,size) VALUES ($1,$2,'s')",
        [vid, sized],
      );
      await lvl(sized, X1, vid);
      const none = await mk("none", null, X1);
      await lvl(none, X1);
      await old.exec(chainSql("20261203140000_restock_corrections.sql"));
      await old.asAdmin();
      const rows = await old.query<{
        product_id: string;
        room_id: string;
        target_stock: number;
      }>("SELECT product_id, room_id, target_stock FROM public.stock_targets");
      expect(rows).toEqual([
        { product_id: single, room_id: X1, target_stock: 40 },
      ]);
      const legacy = await old.query<{ id: string; t: number | null }>(
        "SELECT id, target_stock t FROM public.products WHERE id = ANY($1::uuid[]) ORDER BY name",
        [[single, multi, sized, none]],
      );
      expect(Object.fromEntries(legacy.map((x) => [x.id, x.t]))).toEqual({
        [single]: 40,
        [multi]: 40,
        [sized]: 40,
        [none]: null,
      }); // nothing lost
      const ctx = async (
        pid: string,
        room: string,
        v: string | null = null,
      ) => {
        await runAs(old, "authenticated", OO, "SELECT 1");
        const r = await runAs<{ c: Record<string, unknown>[] }>(
          old,
          "authenticated",
          OO,
          "SELECT public.get_restock_context($1,$2::jsonb) AS c",
          [
            AA,
            JSON.stringify([
              { product_id: pid, variant_id: v, location_id: room },
            ]),
          ],
        );
        return r.rows![0].c[0];
      };
      expect(await ctx(multi, X1)).toMatchObject({
        target_stock: 40,
        target_source: "legacy_product",
        suggested_qty: 35,
      }); // own location only
      expect(await ctx(multi, X2)).toMatchObject({
        target_stock: null,
        target_source: null,
        legacy_product_target: 40,
        suggested_qty: null,
      }); // not multiplied
      expect(await ctx(sized, X1, vid)).toMatchObject({
        target_stock: null,
        legacy_product_target: 40,
        suggested_qty: null,
      });
    } finally {
      await old.close();
    }
  }, 300_000);
});

describe("hygiene", () => {
  it("new and replaced functions pin search_path; the new ones are not anon-executable", async () => {
    const rows = await admin<{
      proname: string;
      cfg: string | null;
      anon: boolean;
    }>(
      `SELECT proname, proconfig::text cfg, has_function_privilege('anon', oid, 'EXECUTE') anon FROM pg_proc
        WHERE pronamespace='public'::regnamespace AND proname IN ('update_purchase_invoice','set_stock_target','set_purchase_invoice','get_restock_context','save_purchase','receive_purchase')`,
    );
    expect(rows).toHaveLength(6);
    for (const r of rows) {
      expect(r.cfg, r.proname).toMatch(/search_path/);
      expect(r.anon, r.proname).toBe(false);
    }
  });
});
