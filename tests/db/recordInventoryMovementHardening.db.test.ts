/**
 * record_inventory_movement hardening (20261130140000_harden_record_inventory_movement.sql).
 *
 * Runs on the FULL migration chain (PGlite): first against the chain just BEFORE
 * the migration (so the forged inputs are shown to work), then after it.
 *
 * What it proves:
 *   * system-owned types (SALE, SALE_VOID, TRANSFER_OUT, TRANSFER_IN, INITIAL_STOCK)
 *     are refused; the eight types the UI sends still work, on the plain and the
 *     size-variant path, and through the legacy record_stock_movement wrapper;
 *   * stock is validated on the current values with the existing messages, for an
 *     explicit AND a defaulted location (never a raw constraint error);
 *   * shop / product / variant / location / reference ownership;
 *   * metadata, reason, reference_type, key and quantity limits;
 *   * created_at is clamped (never rejected), the original kept by the server;
 *   * replay / conflict rules and messages are unchanged, and a movement applied
 *     BEFORE the rules still replays;
 *   * signature, privileges, SECURITY mode and search_path; atomicity; idempotent
 *     re-apply; fail-closed preconditions; applies alone on a production-like
 *     partial chain; the lock order is product -> variant -> level.
 *
 * LIMIT: PGlite has ONE connection. Nothing here proves behaviour under concurrent
 * sessions; that was measured separately on PostgreSQL 17.6 (see the report).
 *
 * Run with: npm run test:db
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ID,
  readMigration,
  withInjectedFailureBeforeCommit,
  TestDb,
} from "./harness";
import { fullChainDb } from "./fullChain";
import { runAs, seedUsers } from "./roleHelpers";

const MIGRATION = "20261130140000_harden_record_inventory_movement.sql";
const PROD_LATEST = "20261028181500_hard_delete_products_and_low_stock_fix.sql";

const S = ID(9701); // staff of A only
const X = ID(9702); // staff of A, owner of B
const OB = ID(9703); // owner of B only
const NOBODY = ID(9704);
const A = ID(9710),
  B = ID(9711);
const A_F = ID(9720),
  A_K = ID(9721),
  B_R = ID(9722);
const SALE_A = ID(9730),
  SALE_B = ID(9731),
  TRANSFER_A = ID(9732);

const MV = "SELECT public.record_inventory_movement($1::jsonb) AS id";
const WRAP = "SELECT public.record_stock_movement($1::jsonb) AS id";

let db: TestDb;
let pc = 9800;
let uc = 99000;
const nid = () => ID(uc++);

const mv = (user: string | null, o: Record<string, unknown>) =>
  runAs<{ id: string }>(db, user ? "authenticated" : "anon", user, MV, [
    JSON.stringify({
      shop_id: A,
      location_id: A_F,
      quantity: 3,
      movement_type: "ADJUSTMENT_IN",
      ...o,
    }),
  ]);

/** a fresh product in shop A with `qty` units in room A_F (so tests never interfere) */
async function product(qty = 20, shop = A, room = A_F): Promise<string> {
  const id = ID(pc++);
  await db.asAdmin();
  await db.query(
    "INSERT INTO public.products (id, shop_id, room_id, name, sku, category, quantity) VALUES ($1,$2,$3,'P',$4,'Tyres',$5)",
    [id, shop, room, "SKU-" + id.slice(-6), qty],
  );
  return id;
}
async function variantProduct(qty = 10): Promise<{ pid: string; vid: string }> {
  const pid = await product(0);
  const vid = ID(pc++);
  await db.query(
    "INSERT INTO public.product_variants (id, product_id, size, quantity) VALUES ($1,$2,'70Ah',0)",
    [vid, pid],
  );
  const r = await mv(S, {
    product_id: pid,
    variant_id: vid,
    movement_type: "RECEIVE",
    quantity: qty,
    idempotency_key: "seed_" + nid(),
  });
  if (r.error) throw new Error("seed failed: " + r.error);
  return { pid, vid };
}

const one = async <T = Record<string, unknown>>(
  sql: string,
  p: unknown[] = [],
) => {
  await db.asAdmin();
  return (await db.query<T>(sql, p))[0];
};
const total = async (p: string) =>
  Number(
    (
      await one<{ quantity: number }>(
        "SELECT quantity FROM public.products WHERE id=$1",
        [p],
      )
    ).quantity,
  );
const vtotal = async (v: string) =>
  Number(
    (
      await one<{ quantity: number }>(
        "SELECT quantity FROM public.product_variants WHERE id=$1",
        [v],
      )
    ).quantity,
  );
const level = async (p: string, room: string, v: string | null = null) =>
  Number(
    (
      await one<{ n: number }>(
        "SELECT COALESCE(sum(quantity),0) n FROM public.inventory_levels WHERE product_id=$1 AND room_id=$2 AND variant_id IS NOT DISTINCT FROM $3::uuid",
        [p, room, v],
      )
    ).n,
  );
const ledgerRows = async (p: string) => (
  await db.asAdmin(),
  db.query<{
    movement_type: string;
    quantity: number;
    quantity_before: number;
    quantity_after: number;
    reference_type: string | null;
    metadata: Record<string, unknown>;
    created_at: Date;
  }>(
    "SELECT movement_type, quantity, quantity_before, quantity_after, reference_type, metadata, created_at FROM public.inventory_movements WHERE product_id=$1 AND movement_type <> 'INITIAL_STOCK' ORDER BY created_at, id",
    [p],
  )
);
async function state() {
  await db.asAdmin();
  return JSON.stringify({
    products: await db.query(
      "SELECT id, quantity FROM public.products ORDER BY id",
    ),
    variants: await db.query(
      "SELECT id, quantity FROM public.product_variants ORDER BY id",
    ),
    levels: await db.query(
      "SELECT room_id, product_id, variant_id, quantity FROM public.inventory_levels ORDER BY room_id, product_id, variant_id NULLS FIRST",
    ),
    ledger: (
      await db.query("SELECT count(*)::int n FROM public.inventory_movements")
    )[0],
    legacy: (
      await db.query("SELECT count(*)::int n FROM public.stock_movements")
    )[0],
  });
}

interface Fn {
  acl: string;
  cfg: string | null;
  secdef: boolean;
  owner: string;
  args: string;
  ret: string;
}
async function fnState(): Promise<Fn> {
  return one<Fn>(
    `SELECT (SELECT string_agg(COALESCE(r.rolname,'PUBLIC'), ',' ORDER BY r.rolname)
               FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x LEFT JOIN pg_roles r ON r.oid = x.grantee
              WHERE x.privilege_type='EXECUTE') AS acl,
            p.proconfig::text AS cfg, p.prosecdef AS secdef, pg_get_userbyid(p.proowner) AS owner,
            pg_get_function_identity_arguments(p.oid) AS args, pg_get_function_result(p.oid) AS ret
       FROM pg_proc p WHERE p.oid = 'public.record_inventory_movement(jsonb)'::regprocedure`,
  );
}

const before: Record<string, { ok: boolean; error?: string }> = {};
let beforeFn: Fn;
let beforeSaleVoid: { total: [number, number] };
let afterFn: Fn;
let preRuleRowId: string;

beforeAll(async () => {
  db = await fullChainDb({ before: MIGRATION });
  await seedUsers(db, [
    [S, "s@t.test"],
    [X, "x@t.test"],
    [OB, "ob@t.test"],
    [NOBODY, "n@t.test"],
  ]);
  await db.exec(`
    INSERT INTO public.shops (id,name) VALUES ('${A}','A'),('${B}','B');
    INSERT INTO public.shop_members (shop_id,user_id,role) VALUES ('${A}','${S}','staff'),('${A}','${X}','staff'),('${B}','${X}','owner'),('${B}','${OB}','owner');
    INSERT INTO public.rooms (id,shop_id,name) VALUES ('${A_F}','${A}','Front'),('${A_K}','${A}','Back'),('${B_R}','${B}','B room');
    INSERT INTO public.sales (id, shop_id, total_amount, amount_paid) VALUES ('${SALE_A}','${A}',100,100),('${SALE_B}','${B}',100,100);
    INSERT INTO public.stock_transfers (id, from_shop_id, to_shop_id, user_id, reason) VALUES ('${TRANSFER_A}','${A}','${A}','${S}','seed');`);

  // ── BEFORE the migration: every forged input works ──
  const attempt = async (k: string, o: Record<string, unknown>) => {
    const p = await product(20);
    const r = await mv(S, {
      product_id: p,
      ...o,
      idempotency_key: "adj_" + nid(),
    });
    before[k] = { ok: !r.error, error: r.error };
    return p;
  };
  await attempt("SALE", { movement_type: "SALE" });
  const pv = await attempt("SALE_VOID", {
    movement_type: "SALE_VOID",
    quantity: 4,
  });
  beforeSaleVoid = { total: [20, await total(pv)] };
  await attempt("TRANSFER_OUT", { movement_type: "TRANSFER_OUT" });
  await attempt("INITIAL_STOCK", { movement_type: "INITIAL_STOCK" });
  await attempt("backdated", { created_at: "2001-01-01T00:00:00Z" });
  await attempt("foreign reference", {
    reference_id: SALE_B,
    reference_type: "sale",
  });
  const pm = await product(20);
  await mv(S, {
    product_id: pm,
    idempotency_key: "adj_" + nid(),
    metadata: {
      transfer_id: "x",
      dest_shop_name: "Evil",
      same_shop: false,
      blob: "y".repeat(5000),
    },
  });
  before.metadata = {
    ok: JSON.stringify((await ledgerRows(pm))[0].metadata).length > 4000,
  };
  // a forged movement that exists BEFORE the rules (used to prove replay still works afterwards)
  const pr = await product(20);
  preRuleRowId = nid();
  await mv(S, {
    id: preRuleRowId,
    product_id: pr,
    movement_type: "SALE",
    quantity: 2,
    idempotency_key: "adj_pre_" + preRuleRowId,
  });
  (before as Record<string, unknown>).preRuleProduct = pr;
  beforeFn = await fnState();

  await db.exec(readMigration(MIGRATION).sql);
  afterFn = await fnState();
}, 240_000);
afterAll(async () => db?.close());

// ─── the defects, on the unhardened chain ─────────────────────────────────────
describe("before the migration (the tests exercise the real defects)", () => {
  it("every forged input was accepted", () => {
    for (const k of [
      "SALE",
      "SALE_VOID",
      "TRANSFER_OUT",
      "INITIAL_STOCK",
      "backdated",
      "foreign reference",
      "metadata",
    ]) {
      expect(before[k].ok, `${k}: ${before[k].error}`).toBe(true);
    }
  });
  it("a client-sent SALE_VOID REDUCED stock (the opposite of a void)", () => {
    expect(beforeSaleVoid.total).toEqual([20, 16]);
  });
});

// ─── system-owned types ───────────────────────────────────────────────────────
describe("after: system-owned movement types cannot be created by a client", () => {
  it.each([
    "SALE",
    "SALE_VOID",
    "TRANSFER_OUT",
    "TRANSFER_IN",
    "INITIAL_STOCK",
  ])("%s is refused and changes nothing", async (t) => {
    const p = await product(20);
    const s0 = await state();
    const r = await mv(S, {
      product_id: p,
      movement_type: t,
      idempotency_key: "adj_" + nid(),
    });
    expect(r.error, JSON.stringify(r)).toBe(
      `Invalid movement_type: ${t} is recorded by the system and cannot be created here`,
    );
    expect(await state()).toEqual(s0);
  });
  it("lower-case spellings are refused the same way", async () => {
    const p = await product(20);
    const r = await mv(S, {
      product_id: p,
      movement_type: "sale_void",
      idempotency_key: "adj_" + nid(),
    });
    expect(r.error).toMatch(
      /^Invalid movement_type: SALE_VOID is recorded by the system/,
    );
  });
  it("an unknown or missing type keeps the existing message", async () => {
    const p = await product(20);
    expect(
      (
        await mv(S, {
          product_id: p,
          movement_type: "BOGUS",
          idempotency_key: "adj_" + nid(),
        })
      ).error,
    ).toBe("Invalid movement_type: BOGUS");
    expect(
      (
        await mv(S, {
          product_id: p,
          movement_type: undefined,
          idempotency_key: "adj_" + nid(),
        })
      ).error,
    ).toMatch(/^Invalid movement_type/);
  });
});

// ─── legitimate workflows ─────────────────────────────────────────────────────
describe("after: every type the UI sends still works, with the right direction", () => {
  it.each([
    ["RESTOCK", 1],
    ["RECEIVE", 1],
    ["ADJUSTMENT_IN", 1],
    ["RETURN", 1],
    ["FOUND", 1],
    ["ADJUSTMENT_OUT", -1],
    ["DAMAGE", -1],
    ["LOSS", -1],
  ] as Array<[string, number]>)("%s", async (type, sign) => {
    const p = await product(20);
    const r = await mv(S, {
      product_id: p,
      movement_type: type,
      quantity: 4,
      idempotency_key: "adj_" + nid(),
    });
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    expect(await total(p)).toBe(20 + sign * 4);
    expect(await level(p, A_F)).toBe(20 + sign * 4);
    const rows = await ledgerRows(p);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      movement_type: type,
      quantity: sign * 4,
      quantity_before: 20,
      quantity_after: 20 + sign * 4,
    });
  });

  it("the size-variant path (IN and OUT) updates the variant, its level and the ledger", async () => {
    const { pid, vid } = await variantProduct(10);
    expect(
      (
        await mv(S, {
          product_id: pid,
          variant_id: vid,
          movement_type: "ADJUSTMENT_OUT",
          quantity: 4,
          idempotency_key: "adj_" + nid(),
        })
      ).error,
    ).toBeUndefined();
    expect(
      (
        await mv(S, {
          product_id: pid,
          variant_id: vid,
          movement_type: "FOUND",
          quantity: 1,
          idempotency_key: "adj_" + nid(),
        })
      ).error,
    ).toBeUndefined();
    expect(await vtotal(vid)).toBe(7);
    expect(await level(pid, A_F, vid)).toBe(7);
    expect(await total(pid)).toBe(0); // the product total is not the variant's
  });

  it("a movement with no location_id uses the product's own room", async () => {
    const p = await product(20);
    const r = await mv(S, {
      product_id: p,
      location_id: undefined,
      movement_type: "LOSS",
      quantity: 5,
      idempotency_key: "adj_" + nid(),
    });
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    expect(await level(p, A_F)).toBe(15);
  });

  it("the legacy record_stock_movement wrapper still maps and works (restock / damage / loss / adjustment)", async () => {
    const p = await product(20);
    const w = (o: Record<string, unknown>) =>
      runAs(db, "authenticated", S, WRAP, [
        JSON.stringify({
          shop_id: A,
          product_id: p,
          location_id: A_F,
          ...o,
          idempotency_key: "adj_" + nid(),
        }),
      ]);
    expect(
      (await w({ type: "IN", delta: 5, reason: "restock" })).error,
    ).toBeUndefined();
    expect(
      (await w({ type: "OUT", delta: 2, reason: "damage" })).error,
    ).toBeUndefined();
    expect(
      (await w({ type: "OUT", delta: 1, reason: "loss" })).error,
    ).toBeUndefined();
    expect(
      (await w({ type: "OUT", delta: 1, reason: "adjustment" })).error,
    ).toBeUndefined();
    expect(await total(p)).toBe(20 + 5 - 2 - 1 - 1);
    expect((await ledgerRows(p)).map((r) => r.movement_type).sort()).toEqual([
      "ADJUSTMENT_OUT",
      "DAMAGE",
      "LOSS",
      "RESTOCK",
    ]);
  });

  it("the exact payload the current AND the deployed client send is accepted unchanged", async () => {
    const p = await product(20);
    const id = nid();
    const r = await mv(S, {
      id,
      product_id: p,
      variant_id: null,
      location_id: A_F,
      movement_type: "DAMAGE",
      quantity: 2,
      reason: "cracked",
      reference_type: "manual_entry",
      reference_id: null,
      metadata: { reference_note: "ticket 41" },
      idempotency_key: "adj_" + id,
      created_at: new Date().toISOString(),
    });
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    const row = (await ledgerRows(p))[0];
    expect(row.reference_type).toBe("manual_entry");
    expect(row.metadata).toEqual({ reference_note: "ticket 41" });
  });
});

// ─── stock validation ─────────────────────────────────────────────────────────
describe("after: stock is validated on the current values, with the existing messages", () => {
  it("an OUT above the chosen location's stock: 'Insufficient stock in chosen location'", async () => {
    const p = await product(20);
    const s0 = await state();
    const r = await mv(S, {
      product_id: p,
      movement_type: "ADJUSTMENT_OUT",
      quantity: 100000,
      idempotency_key: "adj_" + nid(),
    });
    expect(r.error).toBe(
      "Insufficient stock in chosen location (available: 20, requested: 100000)",
    );
    expect(await state()).toEqual(s0);
  });
  it("a DEFAULTED location is validated too: friendly error, never the raw CHECK violation", async () => {
    // 20 in total but only 5 in the product's own room (15 elsewhere)
    const p = await product(5);
    await db.asAdmin();
    expect(
      (
        await mv(S, {
          product_id: p,
          location_id: A_K,
          movement_type: "RECEIVE",
          quantity: 15,
          idempotency_key: "adj_" + nid(),
        })
      ).error,
    ).toBeUndefined();
    const r = await mv(S, {
      product_id: p,
      location_id: undefined,
      movement_type: "ADJUSTMENT_OUT",
      quantity: 10,
      idempotency_key: "adj_" + nid(),
    });
    expect(r.error, JSON.stringify(r)).toBe(
      "Insufficient stock in chosen location (available: 5, requested: 10)",
    );
    expect(r.code).not.toBe("23514");
    expect(await total(p)).toBe(20);
  });
  it("stock below the request in TOTAL: 'Insufficient stock (available, requested)'", async () => {
    const p = await product(20);
    const r = await mv(S, {
      product_id: p,
      location_id: undefined,
      movement_type: "LOSS",
      quantity: 21,
      idempotency_key: "adj_" + nid(),
    });
    expect(r.error).toMatch(/^Insufficient stock/);
  });
  it("a variant OUT above the variant's stock is refused cleanly", async () => {
    const { pid, vid } = await variantProduct(3);
    const r = await mv(S, {
      product_id: pid,
      variant_id: vid,
      movement_type: "DAMAGE",
      quantity: 9,
      idempotency_key: "adj_" + nid(),
    });
    expect(r.error).toBe(
      "Insufficient stock in chosen location (available: 3, requested: 9)",
    );
    expect(await vtotal(vid)).toBe(3);
  });
  it("zero, missing, non-numeric and absurd quantities are refused with clear messages", async () => {
    const p = await product(20);
    expect(
      (
        await mv(S, {
          product_id: p,
          quantity: 0,
          idempotency_key: "adj_" + nid(),
        })
      ).error,
    ).toBe("Movement quantity must be greater than zero");
    expect(
      (
        await mv(S, {
          product_id: p,
          quantity: undefined,
          idempotency_key: "adj_" + nid(),
        })
      ).error,
    ).toBe("Movement quantity must be greater than zero");
    expect(
      (
        await mv(S, {
          product_id: p,
          quantity: 99999999999,
          idempotency_key: "adj_" + nid(),
        })
      ).error,
    ).toBe("Invalid movement: quantity is too large");
    expect(await total(p)).toBe(20);
  });
  it("an IN that would overflow the stock integer is refused cleanly", async () => {
    const p = await product(2147483000);
    const r = await mv(S, {
      product_id: p,
      movement_type: "RECEIVE",
      quantity: 1000,
      idempotency_key: "adj_" + nid(),
    });
    expect(r.error).toBe(
      "Invalid movement: the resulting stock would be too large",
    );
  });
});

// ─── ownership ────────────────────────────────────────────────────────────────
describe("after: shop, product, variant, location and reference ownership", () => {
  it("another shop's product, location and variant are refused with the existing messages; a non-member is not authorized", async () => {
    const pB = await product(20, B, B_R);
    const pA = await product(20);
    const { pid: pidV, vid } = await variantProduct(5);
    const s0 = await state();
    expect(
      (await mv(S, { product_id: pB, idempotency_key: "adj_" + nid() })).error,
    ).toBe("Product not found");
    expect(
      (await mv(X, { product_id: pB, idempotency_key: "adj_" + nid() })).error,
    ).toBe("Product not found"); // member of BOTH, wrong shop id
    expect(
      (
        await mv(S, {
          product_id: pA,
          location_id: B_R,
          idempotency_key: "adj_" + nid(),
        })
      ).error,
    ).toBe("Location does not belong to this shop");
    expect(
      (
        await mv(S, {
          product_id: pA,
          variant_id: vid,
          idempotency_key: "adj_" + nid(),
        })
      ).error,
    ).toBe("Variant not found"); // variant of ANOTHER product
    expect(
      (await mv(NOBODY, { product_id: pA, idempotency_key: "adj_" + nid() }))
        .error,
    ).toBe("Not authorized");
    expect(
      (await mv(null, { product_id: pA, idempotency_key: "adj_" + nid() }))
        .error,
    ).toMatch(/permission denied for function record_inventory_movement/i);
    expect(await state()).toEqual(s0);
    expect(pidV).toBeTruthy();
  });

  it("reference_id: own sale / own transfer accepted; another shop's, unknown types and a type-less id refused", async () => {
    const p = await product(20);
    const ok = (o: Record<string, unknown>) =>
      mv(S, {
        product_id: p,
        movement_type: "RETURN",
        quantity: 1,
        idempotency_key: "adj_" + nid(),
        ...o,
      });
    expect(
      (await ok({ reference_id: SALE_A, reference_type: "sale" })).error,
    ).toBeUndefined();
    expect(
      (await ok({ reference_id: TRANSFER_A, reference_type: "transfer" }))
        .error,
    ).toBeUndefined();
    expect(
      (await ok({ reference_id: null, reference_type: "manual_entry" })).error,
    ).toBeUndefined();
    const s0 = await state();
    expect(
      (await ok({ reference_id: SALE_B, reference_type: "sale" })).error,
    ).toBe("Reference not found");
    expect(
      (await ok({ reference_id: nid(), reference_type: "sale" })).error,
    ).toBe("Reference not found"); // same answer: no oracle
    expect(
      (await ok({ reference_id: SALE_A, reference_type: "invoice" })).error,
    ).toBe("Invalid reference_type: invoice");
    expect((await ok({ reference_id: SALE_A })).error).toBe(
      "Invalid reference: a reference id needs a reference_type",
    );
    expect(await state()).toEqual(s0);
  });
});

// ─── stored text ──────────────────────────────────────────────────────────────
describe("after: metadata, reason, keys and ids are bounded and cannot spoof system fields", () => {
  it("metadata keeps only reference_note (capped); transfer_id, dest_shop_name, same_shop and the server's own keys are dropped", async () => {
    const p = await product(20);
    const r = await mv(S, {
      product_id: p,
      idempotency_key: "adj_" + nid(),
      metadata: {
        reference_note: "n".repeat(900),
        transfer_id: nid(),
        dest_shop_name: "Evil Ltd",
        same_shop: false,
        sale_id: SALE_B,
        client_created_at: "1999-01-01",
        created_at_adjusted: "none",
        blob: "y".repeat(5000),
      },
    });
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    const md = (await ledgerRows(p))[0].metadata;
    expect(Object.keys(md)).toEqual(["reference_note"]);
    expect((md.reference_note as string).length).toBe(500);
  });
  it("non-object metadata, and a non-string note, become {}", async () => {
    const p = await product(20);
    for (const md of ["text", [1, 2], 5, { reference_note: 7 }]) {
      expect(
        (
          await mv(S, {
            product_id: p,
            metadata: md,
            quantity: 1,
            idempotency_key: "adj_" + nid(),
          })
        ).error,
      ).toBeUndefined();
    }
    for (const row of await ledgerRows(p)) expect(row.metadata).toEqual({});
  });
  it("reason, reference_type and key lengths are capped; reserved key shapes stay reserved", async () => {
    const p = await product(20);
    expect(
      (
        await mv(S, {
          product_id: p,
          reason: "r".repeat(501),
          idempotency_key: "adj_" + nid(),
        })
      ).error,
    ).toBe("Reason is too long (max 500 characters)");
    expect(
      (
        await mv(S, {
          product_id: p,
          reference_type: "t".repeat(51),
          idempotency_key: "adj_" + nid(),
        })
      ).error,
    ).toBe("Invalid reference_type: too long (max 50 characters)");
    expect(
      (await mv(S, { product_id: p, idempotency_key: "k".repeat(201) })).error,
    ).toBe("Invalid idempotency_key: too long (max 200 characters).");
    for (const k of [
      "transfer_out:" + nid(),
      "return:" + nid(),
      "void:" + nid(),
      "x:item:" + nid(),
      "x:ord:12",
    ]) {
      expect((await mv(S, { product_id: p, idempotency_key: k })).error).toBe(
        "Invalid idempotency_key: this form is reserved for system-generated ledger entries.",
      );
    }
    expect(await total(p)).toBe(20);
  });
  it("device_id on the legacy row is truncated to 100 characters", async () => {
    const p = await product(20);
    const id = nid();
    expect(
      (
        await mv(S, {
          id,
          product_id: p,
          device_id: "d".repeat(400),
          idempotency_key: "adj_" + id,
        })
      ).error,
    ).toBeUndefined();
    expect(
      (
        await one<{ n: number }>(
          "SELECT length(device_id) n FROM public.stock_movements WHERE id=$1",
          [id],
        )
      ).n,
    ).toBe(100);
  });
});

// ─── created_at ───────────────────────────────────────────────────────────────
describe("after: created_at is clamped, never rejected; the original is kept by the server", () => {
  const at = async (id: string) =>
    one<{ d: number; c: Date; m: Record<string, unknown>; lc: Date }>(
      "SELECT extract(epoch from (now() - m.created_at)) d, m.created_at c, m.metadata m, s.created_at lc FROM public.inventory_movements m JOIN public.stock_movements s ON s.id = m.id WHERE m.id=$1",
      [id],
    );
  const run = async (created_at: unknown) => {
    const p = await product(20);
    const id = nid();
    const r = await mv(S, {
      id,
      product_id: p,
      created_at,
      idempotency_key: "adj_" + id,
    });
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    return at(id);
  };
  it("a plausible offline time (3 days ago) is kept exactly", async () => {
    const t = new Date(Date.now() - 3 * 86400_000).toISOString();
    const row = await run(t);
    expect(new Date(row.c).toISOString()).toBe(t);
    expect(row.m).toEqual({});
    expect(new Date(row.lc).toISOString()).toBe(t); // the legacy row carries the same time
  });
  it("a missing created_at is the server clock", async () => {
    const row = await run(undefined);
    expect(Math.abs(row.d)).toBeLessThan(30);
  });
  it("a few minutes of future clock skew is pulled back to now, silently", async () => {
    const row = await run(new Date(Date.now() + 2 * 60_000).toISOString());
    expect(Number(row.d)).toBeGreaterThanOrEqual(-1);
    expect(row.m).toEqual({});
  });
  it.each([
    [
      "a day in the FUTURE",
      () => new Date(Date.now() + 86400_000).toISOString(),
      "future",
    ],
    [
      "20 days ago",
      () => new Date(Date.now() - 20 * 86400_000).toISOString(),
      "older_than_14_days",
    ],
    ["the year 2001", () => "2001-01-01T00:00:00Z", "older_than_14_days"],
  ] as Array<[string, () => string, string]>)(
    "%s becomes now(), original preserved by the server",
    async (_n, make, tag) => {
      const claimed = make();
      const row = await run(claimed);
      expect(Math.abs(row.d)).toBeLessThan(30);
      expect(row.m.created_at_adjusted).toBe(tag);
      expect(new Date(row.m.client_created_at as string).toISOString()).toBe(
        new Date(claimed).toISOString(),
      );
    },
  );
});

// ─── idempotency ──────────────────────────────────────────────────────────────
describe("after: replay and conflict behaviour is unchanged", () => {
  it("the creator replaying by id, or by key with a new id, gets the original id and moves nothing", async () => {
    const p = await product(20);
    const id = nid();
    const key = "adj_" + id;
    const first = await mv(S, {
      id,
      product_id: p,
      quantity: 4,
      idempotency_key: key,
    });
    expect(first.rows![0].id).toBe(id);
    const s0 = await state();
    expect(
      (await mv(S, { id, product_id: p, quantity: 4, idempotency_key: key }))
        .rows![0].id,
    ).toBe(id);
    expect(
      (
        await mv(S, {
          id: nid(),
          product_id: p,
          quantity: 4,
          idempotency_key: key,
        })
      ).rows![0].id,
    ).toBe(id);
    expect(await state()).toEqual(s0);
    expect(await total(p)).toBe(24);
  });
  it("another user reusing the id or the key gets the existing 'Sync conflict' messages; nothing moves", async () => {
    const p = await product(20);
    const id = nid();
    const key = "adj_" + id;
    await mv(S, { id, product_id: p, idempotency_key: key });
    const s0 = await state();
    expect(
      (await mv(X, { id, product_id: p, idempotency_key: "adj_" + nid() }))
        .error,
    ).toBe(
      "Sync conflict: this stock movement id is already used by another shop or user. The movement was not recorded.",
    );
    expect(
      (await mv(X, { id: nid(), product_id: p, idempotency_key: key })).error,
    ).toBe(
      "Sync conflict: this stock movement idempotency key is already used by another user. The movement was not recorded.",
    );
    expect(await state()).toEqual(s0);
  });
  it("a movement applied BEFORE the rules (a forged SALE) still replays idempotently, even though SALE is now refused", async () => {
    const pr = (before as unknown as { preRuleProduct: string }).preRuleProduct;
    const s0 = await state();
    const r = await mv(S, {
      id: preRuleRowId,
      product_id: pr,
      movement_type: "SALE",
      quantity: 2,
      idempotency_key: "adj_pre_" + preRuleRowId,
    });
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    expect(r.rows![0].id).toBe(preRuleRowId);
    expect(await state()).toEqual(s0);
  });
});

// ─── atomicity ────────────────────────────────────────────────────────────────
describe("after: a failure after the stock moved rolls everything back", () => {
  it("nothing is left half-written (stock, level, ledger, legacy row)", async () => {
    const p = await product(20);
    const id = nid();
    await db.exec(`
      CREATE FUNCTION public.zz_fail_mv() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected failure after stock moved'; END $$;
      CREATE TRIGGER zz_fail_mv BEFORE INSERT ON public.stock_movements FOR EACH ROW WHEN (NEW.id = '${id}') EXECUTE FUNCTION public.zz_fail_mv();`);
    try {
      const s0 = await state();
      const r = await mv(S, {
        id,
        product_id: p,
        movement_type: "LOSS",
        quantity: 6,
        idempotency_key: "adj_" + id,
      });
      expect(r.error).toMatch(/injected failure after stock moved/);
      expect(await state()).toEqual(s0);
      expect(await total(p)).toBe(20);
      expect(await level(p, A_F)).toBe(20);
    } finally {
      await db.exec(
        "DROP TRIGGER zz_fail_mv ON public.stock_movements; DROP FUNCTION public.zz_fail_mv();",
      );
    }
    expect(
      (
        await mv(S, {
          id,
          product_id: p,
          movement_type: "LOSS",
          quantity: 6,
          idempotency_key: "adj_" + id,
        })
      ).error,
    ).toBeUndefined();
    expect(await total(p)).toBe(14);
  });
});

// ─── the migration itself ─────────────────────────────────────────────────────
describe("the migration", () => {
  it("keeps signature, return type, privileges, owner and SECURITY mode; search_path stays 'public, pg_temp'", () => {
    expect(afterFn).toEqual(beforeFn);
    expect(afterFn.args).toBe("p_movement jsonb");
    expect(afterFn.ret).toBe("uuid");
    expect(afterFn.acl).toBe("authenticated,postgres,service_role");
    expect(afterFn.secdef).toBe(true);
    expect(afterFn.cfg).toBe('{"search_path=public, pg_temp"}');
  });

  it("takes its locks in the order product -> variant -> level (the order transfer_stock and record_sale use)", async () => {
    const { src } = await one<{ src: string }>(
      "SELECT prosrc src FROM pg_proc WHERE oid='public.record_inventory_movement(jsonb)'::regprocedure",
    );
    const lock = (re: RegExp) => {
      const m = re.exec(src);
      expect(m, String(re)).not.toBeNull();
      return m!.index;
    };
    const product_ = lock(/FROM public\.products p\s+WHERE[\s\S]*?FOR UPDATE/);
    const variant_ = lock(
      /FROM public\.product_variants v\s+WHERE[\s\S]*?FOR UPDATE/,
    );
    const level_ = lock(
      /FROM public\.inventory_levels l\s+WHERE[\s\S]*?FOR UPDATE/,
    );
    expect(product_).toBeLessThan(variant_);
    expect(variant_).toBeLessThan(level_);
    // and the stock is validated only AFTER the locks: no unlocked level read before the product lock
    expect(src.indexOf("inventory_levels")).toBeGreaterThan(
      src.search(/FROM public\.products p\s+WHERE/),
    );
  });

  it("is atomic: a forced failure before COMMIT leaves the old function in place", async () => {
    const fresh = await fullChainDb({ before: MIGRATION });
    try {
      const body = async () =>
        (
          await fresh.one<{ s: string }>(
            "SELECT md5(prosrc) s FROM pg_proc WHERE oid='public.record_inventory_movement(jsonb)'::regprocedure",
          )
        ).s;
      const old = await body();
      expect(
        await fresh.tryExec(
          withInjectedFailureBeforeCommit(readMigration(MIGRATION).sql),
        ),
      ).toMatch(/division by zero/i);
      expect(await body()).toBe(old);
    } finally {
      await fresh.close();
    }
  });

  it("applying it twice is harmless", async () => {
    expect(await db.tryExec(readMigration(MIGRATION).sql)).toBeNull();
    expect(await fnState()).toEqual(afterFn);
  });

  it("fails closed, naming the precondition, when what it replaces is missing", async () => {
    const empty = await TestDb.createEmpty();
    try {
      expect(await empty.tryExec(readMigration(MIGRATION).sql)).toMatch(
        /Precondition failed/,
      );
    } finally {
      await empty.close();
    }
  });

  it("applies ALONE onto a production-like chain (through 20261028181500) and works there", async () => {
    const prod = await fullChainDb({ through: PROD_LATEST });
    try {
      await seedUsers(prod, [[S, "s@t.test"]]);
      await prod.exec(`
        INSERT INTO public.shops (id,name) VALUES ('${A}','A');
        INSERT INTO public.shop_members (shop_id,user_id,role) VALUES ('${A}','${S}','staff');
        INSERT INTO public.rooms (id,shop_id,name) VALUES ('${A_F}','${A}','Front');
        INSERT INTO public.products (id,shop_id,room_id,name,sku,category,quantity) VALUES ('${ID(9990)}','${A}','${A_F}','P','SKU-X','Tyres',20);`);
      const call = (o: Record<string, unknown>) =>
        runAs<{ id: string }>(prod, "authenticated", S, MV, [
          JSON.stringify({
            shop_id: A,
            product_id: ID(9990),
            location_id: A_F,
            quantity: 3,
            ...o,
          }),
        ]);
      expect(
        (await call({ movement_type: "SALE", idempotency_key: "adj_1" })).error,
      ).toBeUndefined(); // the hole, on the old function
      expect(await prod.tryExec(readMigration(MIGRATION).sql)).toBeNull();
      expect(
        (await call({ movement_type: "SALE", idempotency_key: "adj_2" })).error,
      ).toMatch(/^Invalid movement_type: SALE is recorded by the system/);
      expect(
        (await call({ movement_type: "DAMAGE", idempotency_key: "adj_3" }))
          .error,
      ).toBeUndefined();
      expect(
        (
          await call({
            movement_type: "ADJUSTMENT_OUT",
            quantity: 9999,
            idempotency_key: "adj_4",
          })
        ).error,
      ).toMatch(/^Insufficient stock in chosen location/);
    } finally {
      await prod.close();
    }
  });
});
