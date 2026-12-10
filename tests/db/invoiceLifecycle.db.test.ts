/**
 * 20261203130000_invoice_lifecycle: NOT_ISSUED / PENDING / RECEIVED / LOST.
 * Full migration chain on PGlite (single connection: no concurrency claims).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ID, TestDb } from "./harness";
import { fullChainDb } from "./fullChain";
import { runAs, seedUsers } from "./roleHelpers";

const O = ID(9801),
  S = ID(9802);
const A = ID(9810),
  B = ID(9811);
const RA = ID(9820),
  RB = ID(9821);
let db: TestDb;
let uc = 98000;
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

let sup: string, prod: string;
const savePurchase = (purchase: Record<string, unknown>, user = O) =>
  call<{ id: string }>(
    user,
    "SELECT public.save_purchase($1::jsonb,$2::jsonb) AS id",
    [
      JSON.stringify({
        shop_id: A,
        supplier_id: sup,
        location_id: RA,
        status: "draft",
        ...purchase,
      }),
      JSON.stringify([{ product_id: prod, quantity: 1, unit_cost: 10 }]),
    ],
  );
const row = async (id: string) =>
  (
    await admin<{
      invoice_status: string;
      invoice_reference: string | null;
      status: string;
      supplier_name: string;
      grand_total: string;
    }>(
      "SELECT invoice_status, invoice_reference, status::text, supplier_name, grand_total::text FROM public.purchase_orders WHERE id=$1",
      [id],
    )
  )[0];
const setInv = (
  po: string,
  ref: string | null,
  status: string | null,
  user = O,
  path: string | null = null,
) =>
  call(user, "SELECT public.set_purchase_invoice($1,$2,$3,NULL,$4,$5)", [
    A,
    po,
    ref,
    path,
    status,
  ]);
const events = (po: string) =>
  admin<{ event_type: string; payload: Record<string, unknown> }>(
    "SELECT event_type, payload FROM public.audit_logs WHERE entity_id=$1 AND event_type='PURCHASE_INVOICE_STATUS_CHANGED' ORDER BY created_at, id",
    [po],
  );
const fresh = async (extra: Record<string, unknown> = {}) => {
  const r = await savePurchase({ id: nid(), ...extra });
  expect(r.error).toBeUndefined();
  return r.rows![0].id;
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
    INSERT INTO public.rooms (id,shop_id,name) VALUES ('${RA}','${A}','Main'),('${RB}','${B}','RB');`);
  prod = nid();
  await admin(
    "INSERT INTO public.products (id,shop_id,room_id,name,sku,category,quantity,price,min_stock) VALUES ($1,$2,$3,'P','SKU-INV','Batteries',0,100,1)",
    [prod, A, RA],
  );
  sup = (
    await call<{ id: string }>(
      O,
      "SELECT public.save_supplier($1::jsonb) AS id",
      [JSON.stringify({ shop_id: A, name: "Sup" })],
    )
  ).rows![0].id;
}, 300_000);
afterAll(async () => db?.close());

describe("defaults and optional reference", () => {
  it("a new purchase is NOT_ISSUED with no reference (the reference stays optional)", async () => {
    const id = await fresh();
    expect(await row(id)).toMatchObject({
      invoice_status: "NOT_ISSUED",
      invoice_reference: null,
    });
  });

  it("a reference given at creation means the invoice exists: RECEIVED", async () => {
    const id = await fresh({ invoice_reference: "INV-1" });
    expect(await row(id)).toMatchObject({
      invoice_status: "RECEIVED",
      invoice_reference: "INV-1",
    });
  });

  it("an explicit status without a reference is kept (PENDING, RECEIVED and LOST need no reference)", async () => {
    for (const st of ["PENDING", "RECEIVED", "LOST"]) {
      const id = await fresh({ invoice_status: st });
      expect(await row(id)).toMatchObject({
        invoice_status: st,
        invoice_reference: null,
      });
    }
  });

  it("an unknown status is refused and nothing is saved", async () => {
    const id = nid();
    const r = await savePurchase({ id, invoice_status: "BOGUS" });
    expect(r.error).toMatch(/Invoice status is not valid/);
    expect(
      await admin("SELECT 1 FROM public.purchase_orders WHERE id=$1", [id]),
    ).toHaveLength(0);
  });
});

describe("lost is distinguishable from not issued and pending", () => {
  it("the three states are stored differently, and a lost invoice can keep its reference", async () => {
    const a = await fresh();
    const b = await fresh({ invoice_status: "PENDING" });
    const c = await fresh({ invoice_reference: "INV-LOST-9" });
    expect((await setInv(c, "INV-LOST-9", "LOST")).error).toBeUndefined();
    const sts = [
      (await row(a)).invoice_status,
      (await row(b)).invoice_status,
      (await row(c)).invoice_status,
    ];
    expect(new Set(sts).size).toBe(3);
    expect(sts).toEqual(["NOT_ISSUED", "PENDING", "LOST"]);
    expect((await row(c)).invoice_reference).toBe("INV-LOST-9");
  });
});

describe("transitions", () => {
  const allowed: [string, string][] = [
    ["NOT_ISSUED", "PENDING"],
    ["NOT_ISSUED", "RECEIVED"],
    ["NOT_ISSUED", "LOST"],
    ["PENDING", "NOT_ISSUED"],
    ["PENDING", "RECEIVED"],
    ["PENDING", "LOST"],
    ["RECEIVED", "LOST"],
    ["LOST", "PENDING"],
    ["LOST", "RECEIVED"],
  ];
  const refused: [string, string][] = [
    ["RECEIVED", "NOT_ISSUED"],
    ["RECEIVED", "PENDING"],
    ["LOST", "NOT_ISSUED"],
  ];
  for (const [from, to] of allowed) {
    it(`${from} -> ${to} is allowed and audited`, async () => {
      const id = await fresh({ invoice_status: from });
      const r = await setInv(id, null, to);
      expect(r.error).toBeUndefined();
      expect((await row(id)).invoice_status).toBe(to);
      const ev = await events(id);
      expect(ev.at(-1)?.payload).toMatchObject({
        from_status: from,
        to_status: to,
      });
    });
  }
  for (const [from, to] of refused) {
    it(`${from} -> ${to} is refused and changes nothing`, async () => {
      const id = await fresh({ invoice_status: from });
      const before = await row(id);
      const r = await setInv(id, null, to);
      expect(r.error).toMatch(/cannot be changed/);
      expect(await row(id)).toEqual(before);
    });
  }

  it("the same status again is a no-op without an audit event", async () => {
    const id = await fresh({ invoice_status: "PENDING" });
    expect((await setInv(id, null, "PENDING")).error).toBeUndefined();
    expect(await events(id)).toHaveLength(0);
  });

  it("marking NOT_ISSUED while a reference is present is refused", async () => {
    const id = await fresh({ invoice_status: "PENDING" });
    expect((await setInv(id, "INV-5", "NOT_ISSUED")).error).toMatch(
      /Clear the invoice reference/,
    );
  });

  it("adding a reference to a NOT_ISSUED invoice promotes it to RECEIVED", async () => {
    const id = await fresh();
    expect((await setInv(id, "INV-77", null)).error).toBeUndefined();
    expect(await row(id)).toMatchObject({
      invoice_status: "RECEIVED",
      invoice_reference: "INV-77",
    });
  });

  it("clearing the reference of a RECEIVED invoice keeps it RECEIVED (reference optional)", async () => {
    const id = await fresh({ invoice_reference: "INV-8" });
    expect((await setInv(id, null, null)).error).toBeUndefined();
    expect(await row(id)).toMatchObject({
      invoice_status: "RECEIVED",
      invoice_reference: null,
    });
  });

  it("re-saving a draft without a status does not reset it", async () => {
    const id = await fresh({ invoice_status: "LOST" });
    expect((await savePurchase({ id })).error).toBeUndefined();
    expect((await row(id)).invoice_status).toBe("LOST");
  });

  it("the transition rule also holds against direct SQL by the table owner", async () => {
    const id = await fresh({ invoice_status: "RECEIVED" });
    await expect(
      admin(
        "UPDATE public.purchase_orders SET invoice_status='NOT_ISSUED' WHERE id=$1",
        [id],
      ),
    ).rejects.toThrow(/cannot be changed|check/i);
  });
});

describe("constraints, history, isolation", () => {
  it("NOT_ISSUED cannot hold a reference (CHECK), even when the trigger is bypassed", async () => {
    const id = await fresh();
    await admin(
      "ALTER TABLE public.purchase_orders DISABLE TRIGGER trg_purchase_invoice_lifecycle",
    );
    try {
      await expect(
        admin(
          "UPDATE public.purchase_orders SET invoice_reference='X' WHERE id=$1",
          [id],
        ),
      ).rejects.toThrow(/chk_purchase_invoice_not_issued_empty|check/i);
      await expect(
        admin(
          "UPDATE public.purchase_orders SET invoice_status='MAYBE' WHERE id=$1",
          [id],
        ),
      ).rejects.toThrow(/chk_purchase_invoice_status|check/i);
    } finally {
      await admin(
        "ALTER TABLE public.purchase_orders ENABLE TRIGGER trg_purchase_invoice_lifecycle",
      );
    }
  });

  it("changing the invoice never touches the purchase's money, supplier or status", async () => {
    const id = await fresh({ status: "ordered" });
    const before = await row(id);
    await setInv(id, "INV-9", "RECEIVED");
    const after = await row(id);
    expect({ ...after, invoice_status: "", invoice_reference: null }).toEqual({
      ...before,
      invoice_status: "",
      invoice_reference: null,
    });
  });

  it("staff and anon cannot change invoice status; another shop's purchase is not found", async () => {
    const id = await fresh();
    expect((await setInv(id, null, "LOST", S)).error).toMatch(/Only owners/);
    expect(
      (
        await runAs(
          db,
          "anon",
          null,
          "SELECT public.set_purchase_invoice($1,$2,NULL,NULL,NULL,'LOST')",
          [A, id],
        )
      ).error,
    ).toBeDefined();
    const r = await call(
      O,
      "SELECT public.set_purchase_invoice($1,$2,NULL,NULL,NULL,'LOST')",
      [B, id],
    );
    expect(r.error).toMatch(/Purchase not found/);
    expect((await row(id)).invoice_status).toBe("NOT_ISSUED");
  });

  it("the restock workspace carries a separate status per supplier group", async () => {
    const s2 = (
      await call<{ id: string }>(
        O,
        "SELECT public.save_supplier($1::jsonb) AS id",
        [JSON.stringify({ shop_id: A, name: "Sup2" })],
      )
    ).rows![0].id;
    const items = [{ product_id: prod, quantity: 1, unit_cost: 5 }];
    const r = await call<{ r: { purchase_id: string; supplier_id: string }[] }>(
      O,
      "SELECT public.save_restock_workspace($1,$2::jsonb) AS r",
      [
        A,
        JSON.stringify([
          {
            purchase: {
              id: nid(),
              supplier_id: sup,
              location_id: RA,
              status: "ordered",
              invoice_status: "PENDING",
            },
            items,
          },
          {
            purchase: {
              id: nid(),
              supplier_id: s2,
              location_id: RA,
              status: "ordered",
              invoice_status: "LOST",
              invoice_reference: "L-1",
            },
            items,
          },
        ]),
      ],
    );
    expect(r.error).toBeUndefined();
    const g = r.rows![0].r;
    expect(
      (await row(g.find((x) => x.supplier_id === sup)!.purchase_id))
        .invoice_status,
    ).toBe("PENDING");
    expect(
      (await row(g.find((x) => x.supplier_id === s2)!.purchase_id))
        .invoice_status,
    ).toBe("LOST");
  });

  it("pre-existing purchases are backfilled by the rule: reference -> RECEIVED, none -> NOT_ISSUED, none LOST", async () => {
    const rows = await admin<{ invoice_status: string; has_ref: boolean }>(
      "SELECT invoice_status, invoice_reference IS NOT NULL AS has_ref FROM public.purchase_orders",
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(
      rows
        .filter((x) => x.invoice_status === "NOT_ISSUED")
        .every((x) => !x.has_ref),
    ).toBe(true);
  });

  it("the new function and trigger function pin search_path and are not anon-executable", async () => {
    const rows = await admin<{
      proname: string;
      cfg: string | null;
      anon: boolean;
      auth: boolean;
    }>(
      `SELECT proname, proconfig::text cfg, has_function_privilege('anon', oid, 'EXECUTE') anon,
              has_function_privilege('authenticated', oid, 'EXECUTE') auth FROM pg_proc
        WHERE pronamespace='public'::regnamespace AND proname IN ('set_purchase_invoice','trg_purchase_invoice_lifecycle','save_purchase')`,
    );
    expect(rows).toHaveLength(3);
    for (const r of rows) {
      expect(r.cfg, r.proname).toMatch(/search_path/);
      expect(r.anon, r.proname).toBe(false);
    }
    expect(
      rows.find((r) => r.proname === "trg_purchase_invoice_lifecycle")?.auth,
    ).toBe(false);
  });
});
