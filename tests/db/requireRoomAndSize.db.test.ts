/**
 * Close the remaining inventory-consistency gaps:
 *   20261130160000_require_room_for_new_stock.sql          manage_product INSERT
 *   20261130170000_require_room_for_new_size_stock.sql     create_product_variants
 *   20261130180000_require_size_for_sized_product_movements.sql  record_inventory_movement
 *
 * The invariant (reconcile_inventory_levels, 20261004130000):
 *   product WITHOUT sizes: products.quantity         = SUM(its inventory_levels)
 *   size (variant):        product_variants.quantity = SUM(its inventory_levels)
 * (a product that HAS sizes keeps its stock on the sizes; its own total is not authoritative.)
 *
 * Runs on the FULL migration chain (PGlite): first on the chain just BEFORE the three
 * migrations (the defects are shown), then after them.
 *
 * LIMIT: PGlite has ONE connection; concurrency was measured separately on PostgreSQL 17.6.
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

const M160 = "20261130160000_require_room_for_new_stock.sql";
const M170 = "20261130170000_require_room_for_new_size_stock.sql";
const M180 = "20261130180000_require_size_for_sized_product_movements.sql";
const PROD_LATEST = "20261028181500_hard_delete_products_and_low_stock_fix.sql";

const O = ID(9501); // owner of A and of B
const S = ID(9502); // staff of A
const OUT = ID(9503); // member of nothing
const A = ID(9510),
  B = ID(9511);
const RA = ID(9520),
  RA2 = ID(9521),
  RB = ID(9522);

const MP = "SELECT public.manage_product($1, $2::jsonb) AS id";
const CV = "SELECT public.create_product_variants($1::jsonb) AS n";
const MV = "SELECT public.record_inventory_movement($1::jsonb) AS id";
const WRAP = "SELECT public.record_stock_movement($1::jsonb) AS id";

let db: TestDb;
let uc = 98000;
const nid = () => ID(uc++);

const NEED_ROOM = "Choose a location for this product: stock needs a location";
const NEED_ROOM_SIZE =
  "Choose a location for this product: its sizes cannot hold stock until the product has a location";
const NEED_SIZE =
  "Choose which size to adjust: this product has sizes, so stock is changed on a size, not on the product";
const WRONG_ROOM = "Location does not belong to this shop";

const prodJson = (o: Record<string, unknown>) =>
  JSON.stringify({
    shop_id: A,
    name: "Tyre",
    sku: "SKU-" + nid().slice(-8),
    category: "Tyres",
    quantity: 0,
    min_stock: 2,
    price: 0,
    size: null,
    ...o,
  });
const create = (o: Record<string, unknown>, user = O) =>
  runAs<{ id: string }>(db, "authenticated", user, MP, ["INSERT", prodJson(o)]);
const addSizes = (rows: Array<Record<string, unknown>>, user = O) =>
  runAs<{ n: number }>(db, "authenticated", user, CV, [JSON.stringify(rows)]);
const mv = (o: Record<string, unknown>, user = S) =>
  runAs<{ id: string }>(db, "authenticated", user, MV, [
    JSON.stringify({
      shop_id: A,
      quantity: 4,
      movement_type: "RECEIVE",
      idempotency_key: "adj_" + nid(),
      ...o,
    }),
  ]);
const wrap = (o: Record<string, unknown>, user = S) =>
  runAs<{ id: string }>(db, "authenticated", user, WRAP, [
    JSON.stringify({ shop_id: A, idempotency_key: "adj_" + nid(), ...o }),
  ]);

const one = async <T = Record<string, unknown>>(
  sql: string,
  p: unknown[] = [],
) => (await db.asAdmin(), (await db.query<T>(sql, p))[0]);
async function inv(pid: string, vid: string | null = null) {
  await db.asAdmin();
  const row = (
    await db.query<{ q: number }>(
      vid
        ? "SELECT quantity q FROM public.product_variants WHERE id=$1"
        : "SELECT quantity q FROM public.products WHERE id=$1",
      [vid ?? pid],
    )
  )[0];
  const lv = (
    await db.query<{ s: number; c: number }>(
      "SELECT COALESCE(sum(quantity),0)::int s, count(*)::int c FROM public.inventory_levels WHERE product_id=$1 AND variant_id IS NOT DISTINCT FROM $2::uuid",
      [pid, vid],
    )
  )[0];
  return {
    exists: !!row,
    total: row ? Number(row.q) : null,
    levels: Number(lv.s),
    rows: Number(lv.c),
    consistent: row ? Number(row.q) === Number(lv.s) : true,
  };
}
async function snap() {
  await db.asAdmin();
  return JSON.stringify({
    p: await db.query("SELECT id, quantity FROM public.products ORDER BY id"),
    v: await db.query(
      "SELECT id, quantity FROM public.product_variants ORDER BY id",
    ),
    l: await db.query(
      "SELECT room_id, product_id, variant_id, quantity FROM public.inventory_levels ORDER BY room_id, product_id, variant_id NULLS FIRST",
    ),
    m: (
      await db.query("SELECT count(*)::int n FROM public.inventory_movements")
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
const fnState = async (sig: string): Promise<Fn> =>
  one<Fn>(
    `SELECT (SELECT string_agg(COALESCE(r.rolname,'PUBLIC'), ',' ORDER BY r.rolname)
             FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x LEFT JOIN pg_roles r ON r.oid = x.grantee
            WHERE x.privilege_type='EXECUTE') AS acl,
          p.proconfig::text AS cfg, p.prosecdef AS secdef, pg_get_userbyid(p.proowner) AS owner,
          pg_get_function_identity_arguments(p.oid) AS args, pg_get_function_result(p.oid) AS ret
     FROM pg_proc p WHERE p.oid = '${sig}'::regprocedure`,
  );
const SIG_MP = "public.manage_product(text, jsonb)";
const SIG_CV = "public.create_product_variants(jsonb)";
const SIG_MV = "public.record_inventory_movement(jsonb)";

/** a sized product: parent with room `room`, one size with `qty` stocked through the real RPC (explicit location). */
async function sized(
  room: string | null,
  qty = 10,
): Promise<{ pid: string; vid: string }> {
  const pid = nid();
  await db.asAdmin();
  await db.query(
    "INSERT INTO public.products (id,shop_id,room_id,name,sku,category,quantity) VALUES ($1::uuid,$2::uuid,$3::uuid,'P','S-'||$1::text,'T',0)",
    [pid, A, room],
  );
  const vid = nid();
  await db.query(
    "INSERT INTO public.product_variants (id,product_id,size,quantity) VALUES ($1,$2,'70Ah',0)",
    [vid, pid],
  );
  if (qty > 0) {
    const r = await mv({
      product_id: pid,
      variant_id: vid,
      location_id: RA,
      quantity: qty,
    });
    if (r.error) throw new Error("seed: " + r.error);
  }
  return { pid, vid };
}

const before: Record<string, unknown> = {};
let preRuleInsert: { id: string; json: string };
let preRuleSize: { id: string; pid: string };
let preRuleMove: { id: string; pid: string; vid: string };
let fnBefore: { mp: Fn; cv: Fn; mv: Fn };
let fnAfter: { mp: Fn; cv: Fn; mv: Fn };

beforeAll(async () => {
  db = await fullChainDb({ before: M160 });
  await seedUsers(db, [
    [O, "o@t.test"],
    [S, "s@t.test"],
    [OUT, "x@t.test"],
  ]);
  await db.exec(`
    INSERT INTO public.shops (id,name) VALUES ('${A}','A'),('${B}','B');
    INSERT INTO public.shop_members (shop_id,user_id,role) VALUES ('${A}','${O}','owner'),('${B}','${O}','owner'),('${A}','${S}','staff');
    INSERT INTO public.rooms (id,shop_id,name) VALUES ('${RA}','${A}','RA'),('${RA2}','${A}','RA2'),('${RB}','${B}','RB');`);

  // ── BEFORE: the defects on the real chain ──
  const id1 = nid();
  const r1 = await create({ id: id1, quantity: 5 });
  before.insertNoRoom = { error: r1.error, ...(await inv(id1)) };
  const r2 = await create({ id: nid(), quantity: 5, room_id: "" });
  before.insertEmptyRoom = { error: r2.error };
  const parent = nid();
  await create({ id: parent });
  const vId = nid();
  const r3 = await addSizes([
    { id: vId, product_id: parent, size: "x", quantity: 5 },
  ]);
  before.sizeNoRoom = { error: r3.error, ...(await inv(parent, vId)) };
  const sz = await sized(RA, 10);
  const r4 = await mv({ product_id: sz.pid, location_id: RA, quantity: 5 }); // NO variant on a sized product
  before.sizedNoVariant = {
    error: r4.error,
    size: await inv(sz.pid, sz.vid),
    parent: await inv(sz.pid),
  };

  // entries applied BEFORE the rules (they must still replay afterwards)
  const pre = nid();
  preRuleInsert = {
    id: pre,
    json: prodJson({ id: pre, quantity: 5, sku: "PRE-1" }),
  };
  await runAs(db, "authenticated", O, MP, ["INSERT", preRuleInsert.json]);
  const pp = nid();
  await create({ id: pp });
  const ps = nid();
  await addSizes([{ id: ps, product_id: pp, size: "pre", quantity: 3 }]);
  preRuleSize = { id: ps, pid: pp };
  const pm = await sized(RA, 6);
  const pmid = nid();
  await mv({
    id: pmid,
    idempotency_key: "adj_pre_" + pmid,
    product_id: pm.pid,
    location_id: RA,
    quantity: 2,
  });
  preRuleMove = { id: pmid, pid: pm.pid, vid: pm.vid };

  fnBefore = {
    mp: await fnState(SIG_MP),
    cv: await fnState(SIG_CV),
    mv: await fnState(SIG_MV),
  };
  for (const m of [M160, M170, M180]) await db.exec(readMigration(m).sql);
  fnAfter = {
    mp: await fnState(SIG_MP),
    cv: await fnState(SIG_CV),
    mv: await fnState(SIG_MV),
  };
}, 300_000);
afterAll(async () => db?.close());

// ─── the defects, on the unfixed chain ────────────────────────────────────────
describe("before the migrations (the tests exercise the real defects)", () => {
  it("a product was created with stock and NO room row", () => {
    expect(before.insertNoRoom).toMatchObject({
      error: undefined,
      total: 5,
      levels: 0,
      consistent: false,
    });
  });
  it("an empty-string room was a raw invalid-uuid error", () => {
    expect((before.insertEmptyRoom as { error: string }).error).toMatch(
      /invalid input syntax for type uuid/,
    );
  });
  it("a size was created with stock and NO room row when its product had no room", () => {
    expect(before.sizeNoRoom).toMatchObject({
      error: undefined,
      total: 5,
      levels: 0,
      consistent: false,
    });
  });
  it("a movement with no size on a sized product left the size untouched and put the stock on the hidden parent", () => {
    const b = before.sizedNoVariant as {
      error?: string;
      size: { total: number };
      parent: { total: number };
    };
    expect(b.error).toBeUndefined();
    expect(b.size.total).toBe(10);
    expect(b.parent.total).toBe(5);
  });
});

// ─── Issue 1: manage_product INSERT ───────────────────────────────────────────
describe("after: manage_product INSERT needs a location for any stock", () => {
  it("quantity > 0 with no room is refused with a clear, permanent message; nothing is created", async () => {
    const s0 = await snap();
    const id = nid();
    const r = await create({ id, quantity: 5 });
    expect(r.error, JSON.stringify(r)).toBe(NEED_ROOM);
    expect((await inv(id)).exists).toBe(false);
    expect(await snap()).toEqual(s0);
  });
  it("an empty-string room, an explicit null and an absent key all mean 'no room' and get the same clear message", async () => {
    for (const room of ["", null, undefined, "   "]) {
      const id = nid();
      const r = await create({
        id,
        quantity: 3,
        ...(room === undefined ? {} : { room_id: room }),
      });
      expect(r.error, JSON.stringify({ room, r })).toBe(NEED_ROOM);
      expect((await inv(id)).exists).toBe(false);
    }
  });
  it("quantity 0 with no room (or an empty room) is still allowed: the location is optional for a product with no stock", async () => {
    for (const room of [undefined, null, ""]) {
      const id = nid();
      const r = await create({
        id,
        quantity: 0,
        ...(room === undefined ? {} : { room_id: room }),
      });
      expect(r.error, JSON.stringify({ room, r })).toBeUndefined();
      expect(await inv(id)).toMatchObject({
        exists: true,
        total: 0,
        levels: 0,
        consistent: true,
      });
    }
  });
  it("quantity > 0 with a valid room: created, and the total equals the room-level stock", async () => {
    const id = nid();
    expect(
      (await create({ id, quantity: 7, room_id: RA })).error,
    ).toBeUndefined();
    expect(await inv(id)).toMatchObject({
      total: 7,
      levels: 7,
      rows: 1,
      consistent: true,
    });
    expect(
      (
        await one<{ room_id: string }>(
          "SELECT room_id FROM public.inventory_levels WHERE product_id=$1",
          [id],
        )
      ).room_id,
    ).toBe(RA);
  });
  it("a room of ANOTHER shop is refused (as before), with nothing created", async () => {
    const s0 = await snap();
    const r = await create({ id: nid(), quantity: 5, room_id: RB });
    expect(r.error).toBe(WRONG_ROOM);
    expect(r.code).toBe("42501");
    expect(await snap()).toEqual(s0);
  });
  it("a negative quantity gets a clear message (was a raw CHECK violation)", async () => {
    const r = await create({ id: nid(), quantity: -3, room_id: RA });
    expect(r.error).toBe("Invalid product: quantity cannot be negative");
  });
  it("the exact payload useCreateProduct sends and queues offline (extra keys, staff at price 0) is accepted", async () => {
    const id = nid();
    const payload = {
      id,
      shop_id: A,
      updated_at: new Date().toISOString(),
      is_archived: false,
      room_id: RA,
      name: "Offline tyre",
      sku: "OFF-1",
      category: "Tyres",
      quantity: 6,
      min_stock: 5,
      price: 0,
      size: "205/55R16",
    };
    const r = await runAs(db, "authenticated", S, MP, [
      "INSERT",
      JSON.stringify(payload),
    ]); // staff
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    expect(await inv(id)).toMatchObject({
      total: 6,
      levels: 6,
      consistent: true,
    });
  });
  it("a replay of an INSERT that applied BEFORE the rule (stock, no room) is an idempotent success: it is not re-validated", async () => {
    const s0 = await snap();
    const r = await runAs(db, "authenticated", O, MP, [
      "INSERT",
      preRuleInsert.json,
    ]);
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    expect(await snap()).toEqual(s0);
  });
  it("replaying a valid insert is a no-op; another shop's id is still a Sync conflict; the price and authorization rules are intact", async () => {
    const id = nid();
    const j = prodJson({ id, quantity: 2, room_id: RA, sku: "RP-1" });
    expect(
      (await runAs(db, "authenticated", O, MP, ["INSERT", j])).error,
    ).toBeUndefined();
    const s0 = await snap();
    expect(
      (await runAs(db, "authenticated", O, MP, ["INSERT", j])).error,
    ).toBeUndefined();
    expect(await snap()).toEqual(s0);
    const foreignId = nid();
    await db.asAdmin();
    await db.query(
      "INSERT INTO public.products (id,shop_id,room_id,name,sku,category,quantity) VALUES ($1,$2,NULL,'B','B-1','T',0)",
      [foreignId, B],
    );
    expect((await create({ id: foreignId, quantity: 0 })).error).toMatch(
      /^Sync conflict: this product id is already used by another shop/,
    );
    expect(
      (
        await runAs(db, "authenticated", S, MP, [
          "INSERT",
          prodJson({ id: nid(), price: 50, room_id: RA }),
        ])
      ).error,
    ).toBe("Only owners can set prices");
    expect(
      (
        await runAs(db, "authenticated", OUT, MP, [
          "INSERT",
          prodJson({ id: nid(), quantity: 5 }),
        ])
      ).error,
    ).toBe("Not authorized");
  });
  it("UPDATE with an empty room is no longer a raw error (it keeps the product's room)", async () => {
    const id = nid();
    await create({ id, quantity: 4, room_id: RA });
    const r = await runAs(db, "authenticated", O, MP, [
      "UPDATE",
      JSON.stringify({ id, shop_id: A, name: "Renamed", room_id: "" }),
    ]);
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    expect(
      await one<{ room_id: string; name: string }>(
        "SELECT room_id, name FROM public.products WHERE id=$1",
        [id],
      ),
    ).toEqual({ room_id: RA, name: "Renamed" });
    expect(await inv(id)).toMatchObject({
      total: 4,
      levels: 4,
      consistent: true,
    });
  });
});

// ─── Issue 1b: sizes ──────────────────────────────────────────────────────────
describe("after: create_product_variants needs a location for any size stock", () => {
  it("a size with stock on a product WITH a room: created, total == room-level stock", async () => {
    const pid = nid();
    await create({ id: pid, room_id: RA });
    const vid = nid();
    expect(
      (await addSizes([{ id: vid, product_id: pid, size: "x", quantity: 5 }]))
        .error,
    ).toBeUndefined();
    expect(await inv(pid, vid)).toMatchObject({
      total: 5,
      levels: 5,
      rows: 1,
      consistent: true,
    });
  });
  it("a size with stock on a product with NO room: refused, nothing created; the whole batch is all-or-nothing", async () => {
    const noRoom = nid();
    await create({ id: noRoom });
    const withRoom = nid();
    await create({ id: withRoom, room_id: RA });
    const s0 = await snap();
    const good = nid(),
      bad = nid();
    const r = await addSizes([
      { id: good, product_id: withRoom, size: "a", quantity: 2 },
      { id: bad, product_id: noRoom, size: "b", quantity: 3 },
    ]);
    expect(r.error, JSON.stringify(r)).toBe(NEED_ROOM_SIZE);
    expect(await snap()).toEqual(s0);
    expect((await inv(withRoom, good)).exists).toBe(false);
  });
  it("a size with NO stock on a room-less product is allowed", async () => {
    const pid = nid();
    await create({ id: pid });
    const vid = nid();
    expect(
      (await addSizes([{ id: vid, product_id: pid, size: "x", quantity: 0 }]))
        .error,
    ).toBeUndefined();
    expect(await inv(pid, vid)).toMatchObject({
      total: 0,
      levels: 0,
      consistent: true,
    });
  });
  it("a product whose room points into another shop is refused for stocked sizes", async () => {
    const pid = nid();
    await create({ id: pid, room_id: RA });
    await db.asAdmin();
    await db.query("UPDATE public.products SET room_id=$1 WHERE id=$2", [
      RB,
      pid,
    ]); // legacy corruption
    const r = await addSizes([
      { id: nid(), product_id: pid, size: "x", quantity: 2 },
    ]);
    expect(r.error).toBe(WRONG_ROOM);
  });
  it("an authorization failure comes first: a non-member learns nothing about the product's room", async () => {
    const pid = nid();
    await create({ id: pid });
    expect(
      (
        await addSizes(
          [{ id: nid(), product_id: pid, size: "x", quantity: 2 }],
          OUT,
        )
      ).error,
    ).toBe("Not authorized for this product");
  });
  it("a replay of a size that applied BEFORE the rule is an idempotent success", async () => {
    const s0 = await snap();
    const r = await addSizes([
      {
        id: preRuleSize.id,
        product_id: preRuleSize.pid,
        size: "pre",
        quantity: 3,
      },
    ]);
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    expect(await snap()).toEqual(s0);
  });
});

// ─── Issue 2: movements on sized products ─────────────────────────────────────
describe("after: a movement on a product with sizes must name the size", () => {
  it.each([
    ["RESTOCK", { movement_type: "RESTOCK" }],
    ["RECEIVE", { movement_type: "RECEIVE" }],
    ["ADJUSTMENT_OUT", { movement_type: "ADJUSTMENT_OUT", quantity: 2 }],
    ["LOSS", { movement_type: "LOSS", quantity: 1 }],
  ])("%s with no size is refused and changes nothing", async (_n, o) => {
    const it = await sized(RA, 10);
    const s0 = await snap();
    const r = await mv({ product_id: it.pid, location_id: RA, ...o });
    expect(r.error, JSON.stringify(r)).toBe(NEED_SIZE);
    expect(await snap()).toEqual(s0);
  });
  it("the same movement WITH the size works: the size and its room move together, the parent is untouched", async () => {
    const it = await sized(RA, 10);
    expect(
      (
        await mv({
          product_id: it.pid,
          variant_id: it.vid,
          location_id: RA,
          movement_type: "RESTOCK",
          quantity: 5,
        })
      ).error,
    ).toBeUndefined();
    expect(
      (
        await mv({
          product_id: it.pid,
          variant_id: it.vid,
          location_id: RA2,
          movement_type: "RECEIVE",
          quantity: 2,
        })
      ).error,
    ).toBeUndefined();
    expect(await inv(it.pid, it.vid)).toMatchObject({
      total: 17,
      levels: 17,
      rows: 2,
      consistent: true,
    });
    expect(await inv(it.pid)).toMatchObject({ total: 0, levels: 0 }); // nothing leaked onto the parent
  });
  it("the product-page modal's NEW payload (size + location) works; its OLD payload (no size) is refused with the size message", async () => {
    const it = await sized(RA, 10);
    expect(
      (
        await mv({
          product_id: it.pid,
          variant_id: it.vid,
          location_id: RA2,
          movement_type: "ADJUSTMENT_IN",
          quantity: 3,
          reference_type: "manual_entry",
          metadata: { reference_note: "po-1" },
        })
      ).error,
    ).toBeUndefined();
    expect(
      (
        await mv({
          product_id: it.pid,
          location_id: RA2,
          movement_type: "ADJUSTMENT_IN",
          quantity: 3,
          reference_type: "manual_entry",
        })
      ).error,
    ).toBe(NEED_SIZE);
  });
  it("a product WITHOUT sizes is unchanged: a movement with no size works", async () => {
    const id = nid();
    await create({ id, quantity: 10, room_id: RA });
    expect(
      (
        await mv({
          product_id: id,
          location_id: RA,
          movement_type: "RESTOCK",
          quantity: 5,
        })
      ).error,
    ).toBeUndefined();
    expect(
      (await mv({ product_id: id, movement_type: "LOSS", quantity: 2 })).error,
    ).toBeUndefined();
    expect(await inv(id)).toMatchObject({
      total: 13,
      levels: 13,
      consistent: true,
    });
  });
  it("the legacy wrapper (restock list modal, quantity edit, import restock) is refused with no size and works with one", async () => {
    const it = await sized(RA, 10);
    const s0 = await snap();
    expect(
      (
        await wrap({
          product_id: it.pid,
          location_id: RA,
          type: "IN",
          delta: 5,
          reason: "restock",
        })
      ).error,
    ).toBe(NEED_SIZE);
    expect(
      (
        await wrap({
          product_id: it.pid,
          type: "OUT",
          delta: 2,
          reason: "adjustment",
        })
      ).error,
    ).toBe(NEED_SIZE);
    expect(await snap()).toEqual(s0);
    expect(
      (
        await wrap({
          product_id: it.pid,
          variant_id: it.vid,
          location_id: RA,
          type: "IN",
          delta: 5,
          reason: "restock",
        })
      ).error,
    ).toBeUndefined();
    expect(await inv(it.pid, it.vid)).toMatchObject({
      total: 15,
      levels: 15,
      consistent: true,
    });
  });
  it("a sized product with NO room and no location gets the SIZE message first (the size is the first thing to choose)", async () => {
    const it = await sized(null, 0);
    expect(
      (await mv({ product_id: it.pid, movement_type: "RECEIVE" })).error,
    ).toBe(NEED_SIZE);
  });
  it("a no-size movement applied BEFORE the rule still replays as an idempotent success", async () => {
    const s0 = await snap();
    const r = await mv({
      id: preRuleMove.id,
      idempotency_key: "adj_pre_" + preRuleMove.id,
      product_id: preRuleMove.pid,
      location_id: RA,
      quantity: 2,
    });
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    expect(r.rows![0].id).toBe(preRuleMove.id);
    expect(await snap()).toEqual(s0);
  });
});

// ─── the invariant, as a property ─────────────────────────────────────────────
describe("after: the invariant survives a long random mix of creations, sizes and movements", () => {
  function rng(seed: number) {
    return () => {
      seed |= 0;
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  it("400 seeded operations: every product WITHOUT sizes and every size stays equal to its room-level stock; a refused operation changes nothing", async () => {
    const r = rng(20261130);
    const ri = (lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
    const plain: string[] = [];
    const parents: string[] = [];
    const sizes: Array<{ pid: string; vid: string }> = [];
    const types = [
      "RECEIVE",
      "RESTOCK",
      "ADJUSTMENT_IN",
      "FOUND",
      "ADJUSTMENT_OUT",
      "DAMAGE",
      "LOSS",
    ];
    const checkAll = async (ctx: string) => {
      for (const id of plain) {
        const s = await inv(id);
        expect(s.consistent, `${ctx}: plain ${id} ${JSON.stringify(s)}`).toBe(
          true,
        );
      }
      for (const z of sizes) {
        const s = await inv(z.pid, z.vid);
        expect(s.consistent, `${ctx}: size ${z.vid} ${JSON.stringify(s)}`).toBe(
          true,
        );
      }
    };
    const stats = {
      created: 0,
      refusedCreate: 0,
      sizeAdded: 0,
      refusedSize: 0,
      moved: 0,
      refusedMove: 0,
      needSize: 0,
      needRoom: 0,
    };
    for (let i = 0; i < 400; i++) {
      const k = r();
      const s0 = await snap();
      if (k < 0.25) {
        // create a product
        const id = nid();
        const qty = [0, 0, 0, 3, 8][ri(0, 4)];
        const room = [undefined, null, "", RA, RA2][ri(0, 4)];
        const res = await create({
          id,
          quantity: qty,
          ...(room === undefined ? {} : { room_id: room }),
        });
        if (res.error) {
          stats.refusedCreate++;
          if (res.error === NEED_ROOM) stats.needRoom++;
          expect(await snap(), `create ${i}`).toEqual(s0);
          expect((await inv(id)).exists).toBe(false);
        } else {
          stats.created++;
          plain.push(id);
        }
      } else if (k < 0.45 && plain.length) {
        // add a size to a product that has NO stock yet (a stocked parent is a known, reported case)
        const cand = plain.filter((id) => !parents.includes(id));
        if (!cand.length) continue;
        const pid = cand[ri(0, cand.length - 1)];
        if ((await inv(pid)).total !== 0) continue;
        const vid = nid();
        const res = await addSizes([
          {
            id: vid,
            product_id: pid,
            size: "s" + i,
            quantity: [0, 4][ri(0, 1)],
          },
        ]);
        if (res.error) {
          stats.refusedSize++;
          expect(await snap(), `size ${i}`).toEqual(s0);
        } else {
          stats.sizeAdded++;
          parents.push(pid);
          plain.splice(plain.indexOf(pid), 1);
          sizes.push({ pid, vid });
        }
      } else {
        // a movement on a plain product or a size, with or without a size / location
        const pool = [
          ...plain.map((id) => ({ pid: id, vid: null as string | null })),
          ...sizes,
        ];
        if (!pool.length) continue;
        const it = pool[ri(0, pool.length - 1)];
        const sendSize = it.vid ? r() < 0.7 : false;
        const loc = r() < 0.6 ? [RA, RA2][ri(0, 1)] : undefined;
        const res = await mv({
          product_id: it.pid,
          ...(sendSize ? { variant_id: it.vid } : {}),
          ...(loc ? { location_id: loc } : {}),
          movement_type: types[ri(0, types.length - 1)],
          quantity: ri(1, 6),
        });
        if (res.error) {
          stats.refusedMove++;
          if (res.error === NEED_SIZE) stats.needSize++;
          expect(await snap(), `move ${i}: ${res.error}`).toEqual(s0);
        } else stats.moved++;
      }
      await checkAll(`op ${i}`);
    }
    // the interesting branches really ran
    const why = JSON.stringify(stats);
    expect(stats.created, why).toBeGreaterThan(20);
    expect(stats.needRoom, why).toBeGreaterThan(5);
    expect(stats.sizeAdded, why).toBeGreaterThanOrEqual(5);
    expect(stats.moved, why).toBeGreaterThan(40);
    expect(stats.needSize, why).toBeGreaterThan(3);
  });
});

// ─── the migrations ───────────────────────────────────────────────────────────
describe("the migrations", () => {
  it("manage_product: same signature, owner, SECURITY mode and EXECUTE list; search_path 'public' -> 'public, pg_temp'", () => {
    const { cfg: c0, ...b } = fnBefore.mp;
    const { cfg: c1, ...a } = fnAfter.mp;
    expect(a).toEqual(b);
    expect(a.acl).toBe("authenticated,postgres,service_role");
    expect(c0).toBe("{search_path=public}");
    expect(c1).toBe('{"search_path=public, pg_temp"}');
  });
  it("create_product_variants and record_inventory_movement: privileges, owner, SECURITY mode and search_path are unchanged", () => {
    expect(fnAfter.cv).toEqual(fnBefore.cv);
    expect(fnAfter.cv.acl).toBe("authenticated,postgres"); // the owner + authenticated; NOT service_role and NOT anon (as before)
    expect(fnAfter.mv).toEqual(fnBefore.mv);
    expect(fnAfter.mv.cfg).toBe('{"search_path=public, pg_temp"}');
  });
  it("record_inventory_movement still locks product -> variant -> level, and the size rule sits after the product lock and before location resolution", async () => {
    const { src } = await one<{ src: string }>(
      "SELECT prosrc src FROM pg_proc WHERE oid='public.record_inventory_movement(jsonb)'::regprocedure",
    );
    const at = (re: RegExp) => {
      const m = re.exec(src);
      expect(m, String(re)).not.toBeNull();
      return m!.index;
    };
    const p = at(/FROM public\.products p\s+WHERE[\s\S]*?FOR UPDATE/);
    const sizeRule = at(/\[size-required:begin\]/);
    const v = at(/FROM public\.product_variants v\s+WHERE[\s\S]*?FOR UPDATE/);
    const resolve = at(/Location: always a real room/);
    const l = at(/FROM public\.inventory_levels l\s+WHERE[\s\S]*?FOR UPDATE/);
    expect(p).toBeLessThan(sizeRule);
    expect(sizeRule).toBeLessThan(resolve);
    expect(v).toBeLessThan(l);
  });
  it.each([
    [M160, "manage_product", SIG_MP],
    [M170, "create_product_variants", SIG_CV],
    [M180, "record_inventory_movement", SIG_MV],
  ])(
    "%s is atomic: a forced failure before COMMIT leaves the previous function in place",
    async (m, _n, sig) => {
      const fresh = await fullChainDb({ before: M160 });
      try {
        for (const prior of [M160, M170, M180].filter((x) => x < m))
          await fresh.exec(readMigration(prior).sql);
        const md5 = async () =>
          (
            await fresh.one<{ s: string }>(
              `SELECT md5(prosrc) s FROM pg_proc WHERE oid='${sig}'::regprocedure`,
            )
          ).s;
        const old = await md5();
        expect(
          await fresh.tryExec(
            withInjectedFailureBeforeCommit(readMigration(m).sql),
          ),
        ).toMatch(/division by zero/i);
        expect(await md5()).toBe(old);
      } finally {
        await fresh.close();
      }
    },
  );
  it("applying all three again is harmless", async () => {
    for (const m of [M160, M170, M180])
      expect(await db.tryExec(readMigration(m).sql), m).toBeNull();
    expect(await fnState(SIG_MP)).toEqual(fnAfter.mp);
    expect(await fnState(SIG_CV)).toEqual(fnAfter.cv);
    expect(await fnState(SIG_MV)).toEqual(fnAfter.mv);
  });
  it("every migration fails closed, naming a precondition, on an empty database", async () => {
    for (const m of [M160, M170, M180]) {
      const empty = await TestDb.createEmpty();
      try {
        expect(await empty.tryExec(readMigration(m).sql), m).toMatch(
          /Precondition failed/,
        );
      } finally {
        await empty.close();
      }
    }
  });
  it("on a production-like chain (through 20261028181500): manage_product and create_product_variants FAIL CLOSED (they depend on earlier pending migrations); the movement migration applies alone and works", async () => {
    const prod = await fullChainDb({ through: PROD_LATEST });
    try {
      expect(await prod.tryExec(readMigration(M160).sql)).toMatch(
        /Precondition failed.*apply 20261124100000 and 20261126100000 first/,
      );
      expect(await prod.tryExec(readMigration(M170).sql)).toMatch(
        /Precondition failed/,
      );
      await seedUsers(prod, [[S, "s@t.test"]]);
      await prod.exec(`
        INSERT INTO public.shops (id,name) VALUES ('${A}','A');
        INSERT INTO public.shop_members (shop_id,user_id,role) VALUES ('${A}','${S}','staff');
        INSERT INTO public.rooms (id,shop_id,name) VALUES ('${RA}','${A}','RA');
        INSERT INTO public.products (id,shop_id,room_id,name,sku,category,quantity) VALUES ('${ID(9991)}','${A}','${RA}','P','SKU-1','T',0);
        INSERT INTO public.product_variants (id,product_id,size,quantity) VALUES ('${ID(9992)}','${ID(9991)}','x',0);`);
      const call = (o: Record<string, unknown>) =>
        runAs<{ id: string }>(prod, "authenticated", S, MV, [
          JSON.stringify({
            shop_id: A,
            product_id: ID(9991),
            location_id: RA,
            quantity: 3,
            movement_type: "RECEIVE",
            ...o,
          }),
        ]);
      expect((await call({ idempotency_key: "adj_1" })).error).toBeUndefined(); // the old function: stock lands on the hidden parent
      expect(await prod.tryExec(readMigration(M180).sql)).toBeNull();
      expect((await call({ idempotency_key: "adj_2" })).error).toBe(NEED_SIZE);
      expect(
        (await call({ idempotency_key: "adj_3", variant_id: ID(9992) })).error,
      ).toBeUndefined();
    } finally {
      await prod.close();
    }
  });
});
