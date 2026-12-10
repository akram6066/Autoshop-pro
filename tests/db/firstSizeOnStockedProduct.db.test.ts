/**
 * 20261130190000_block_first_size_on_stocked_product.sql
 *
 * create_product_variants: the FIRST size of a product that still holds stock of
 * its own is refused (the stock is never spread over the sizes silently); the
 * parents are locked in id order before their stock is read.
 *
 * THE INVARIANT: a product that has sizes keeps its stock on its sizes; a product
 * without sizes keeps it on itself, and for both: total = SUM(its location rows).
 *
 * Runs on the FULL chain (PGlite): first on the chain just BEFORE the migration
 * (the defect is shown), then after it.
 * LIMIT: PGlite has ONE connection; the lock and the race were measured on a real
 * PostgreSQL 17.6 (scratch server), see the delivery report.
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

const M190 = "20261130190000_block_first_size_on_stocked_product.sql";
const M170 = "20261130170000_require_room_for_new_size_stock.sql";

const O = ID(9601); // owner of A
const S = ID(9602); // staff of A
const OUT = ID(9603); // member of nothing
const A = ID(9610),
  B = ID(9611);
const RA = ID(9620),
  RA2 = ID(9621),
  RB = ID(9622);

const MP = "SELECT public.manage_product($1, $2::jsonb) AS id";
const CV = "SELECT public.create_product_variants($1::jsonb) AS n";
const MV = "SELECT public.record_inventory_movement($1::jsonb) AS id";

let db: TestDb;
let uc = 99000;
const nid = () => ID(uc++);

const FIRST_SIZE =
  /^Invalid sizes: this product still holds (\d+) unit\(s\) of its own stock\. Adjust that stock to 0 before adding its first size/;

const create = (o: Record<string, unknown>, user = O) =>
  runAs<{ id: string }>(db, "authenticated", user, MP, [
    "INSERT",
    JSON.stringify({
      shop_id: A,
      name: "Tyre",
      sku: "SKU-" + nid().slice(-8),
      category: "Tyres",
      quantity: 0,
      min_stock: 2,
      price: 0,
      ...o,
    }),
  ]);
const addSizes = (rows: Array<Record<string, unknown>>, user = O) =>
  runAs<{ n: number }>(db, "authenticated", user, CV, [JSON.stringify(rows)]);
const mv = (o: Record<string, unknown>, user = O) =>
  runAs<{ id: string }>(db, "authenticated", user, MV, [
    JSON.stringify({
      shop_id: A,
      quantity: 4,
      movement_type: "RECEIVE",
      idempotency_key: "adj_" + nid(),
      ...o,
    }),
  ]);

/** a product WITHOUT sizes holding `qty` in `room`, made through the real RPC */
async function stocked(qty: number, room: string = RA): Promise<string> {
  const id = nid();
  const r = await create({ id, quantity: qty, room_id: room });
  if (r.error) throw new Error("seed: " + r.error);
  return id;
}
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
const fnState = async (): Promise<Fn> => {
  await db.asAdmin();
  return (
    await db.query<Fn>(
      `SELECT (SELECT string_agg(COALESCE(r.rolname,'PUBLIC'), ',' ORDER BY r.rolname)
               FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x LEFT JOIN pg_roles r ON r.oid = x.grantee
              WHERE x.privilege_type='EXECUTE') AS acl,
            p.proconfig::text AS cfg, p.prosecdef AS secdef, pg_get_userbyid(p.proowner) AS owner,
            pg_get_function_identity_arguments(p.oid) AS args, pg_get_function_result(p.oid) AS ret
       FROM pg_proc p WHERE p.oid = 'public.create_product_variants(jsonb)'::regprocedure`,
    )
  )[0];
};

const before: Record<string, unknown> = {};
let preRule: { sizeId: string; pid: string };
let fnBefore: Fn;
let fnAfter: Fn;

beforeAll(async () => {
  db = await fullChainDb({ before: M190 });
  await seedUsers(db, [
    [O, "o@t.test"],
    [S, "s@t.test"],
    [OUT, "x@t.test"],
  ]);
  await db.exec(`
    INSERT INTO public.shops (id,name) VALUES ('${A}','A'),('${B}','B');
    INSERT INTO public.shop_members (shop_id,user_id,role) VALUES ('${A}','${O}','owner'),('${A}','${S}','staff'),('${B}','${O}','owner');
    INSERT INTO public.rooms (id,shop_id,name) VALUES ('${RA}','${A}','RA'),('${RA2}','${A}','RA2'),('${RB}','${B}','RB');`);

  // ── BEFORE: the defect on the real chain ──
  const p = await stocked(5);
  const pre = await inv(p);
  const sid = nid();
  const r = await addSizes([
    { id: sid, product_id: p, size: "70Ah", quantity: 0 },
  ]);
  before.firstSize = { error: r.error, pre, parent: await inv(p) };
  const adj = await mv({
    product_id: p,
    location_id: RA,
    movement_type: "ADJUSTMENT_OUT",
    quantity: 5,
  });
  before.parentMovementAfter = adj.error;

  // a first size applied BEFORE the rule (an empty product): its replay must still succeed afterwards
  const pp = await stocked(0);
  const psid = nid();
  await addSizes([{ id: psid, product_id: pp, size: "pre", quantity: 0 }]);
  preRule = { sizeId: psid, pid: pp };

  fnBefore = await fnState();
  await db.exec(readMigration(M190).sql);
  fnAfter = await fnState();
}, 300_000);
afterAll(async () => db?.close());

// ─── the defect, on the unfixed chain ─────────────────────────────────────────
describe("before the migration (the test exercises the real defect)", () => {
  it("the first size hid the parent's stock: total 5 stayed, its level row was deleted", () => {
    expect(before.firstSize).toMatchObject({
      error: undefined,
      pre: { total: 5, levels: 5, consistent: true },
      parent: { total: 5, levels: 0, rows: 0, consistent: false },
    });
  });
  it("and the hidden stock could not be adjusted any more", () => {
    expect(before.parentMovementAfter).toMatch(/^Choose which size to adjust/);
  });
});

// ─── the rule ─────────────────────────────────────────────────────────────────
describe("the first size of a product that still holds its own stock", () => {
  it("is refused, names the quantity, and changes nothing", async () => {
    const p = await stocked(5);
    const s0 = await snap();
    const r = await addSizes([
      { id: nid(), product_id: p, size: "70Ah", quantity: 0 },
    ]);
    expect(r.error).toMatch(FIRST_SIZE);
    expect(r.error).toContain("holds 5 unit(s)");
    expect(await snap()).toBe(s0);
    expect(await inv(p)).toMatchObject({
      total: 5,
      levels: 5,
      consistent: true,
    });
  });
  it("is refused whatever quantity the new size carries", async () => {
    const p = await stocked(3);
    const s0 = await snap();
    expect(
      (await addSizes([{ id: nid(), product_id: p, size: "a", quantity: 3 }]))
        .error,
    ).toMatch(FIRST_SIZE);
    expect(await snap()).toBe(s0);
  });
  it("is refused when the stock sits in several rooms (and names the whole stock)", async () => {
    const p = await stocked(5);
    const t = await runAs(
      db,
      "authenticated",
      O,
      "SELECT public.transfer_stock(p_transfer_id=>$1::uuid, p_source_product_id=>$2::uuid, p_variant_id=>NULL, p_from_room_id=>$3::uuid, p_dest_shop_id=>$4::uuid, p_dest_room_id=>$5::uuid, p_quantity=>2) AS id",
      [nid(), p, RA, A, RA2],
    );
    expect(t.error, JSON.stringify(t)).toBeUndefined();
    const s0 = await snap();
    const r = await addSizes([
      { id: nid(), product_id: p, size: "x", quantity: 0 },
    ]);
    expect(r.error).toMatch(FIRST_SIZE);
    expect(await snap()).toBe(s0);
  });
  it("is refused when only a product-level location row holds stock (total drifted to 0)", async () => {
    const p = await stocked(2);
    await db.asAdmin();
    await db.exec(
      `SELECT set_config('app.skip_level_sync','on',false); UPDATE public.products SET quantity = 0 WHERE id = '${p}'; SELECT set_config('app.skip_level_sync','off',false);`,
    );
    const r = await addSizes([
      { id: nid(), product_id: p, size: "x", quantity: 0 },
    ]);
    expect(r.error).toMatch(FIRST_SIZE);
  });
  it("is refused as one batch: a valid row beside it is not saved either", async () => {
    const stockedP = await stocked(4);
    const emptyP = await stocked(0);
    const s0 = await snap();
    const good = nid();
    const r = await addSizes([
      { id: good, product_id: emptyP, size: "ok", quantity: 0 },
      { id: nid(), product_id: stockedP, size: "bad", quantity: 0 },
    ]);
    expect(r.error).toMatch(FIRST_SIZE);
    expect((await inv(emptyP, good)).exists).toBe(false);
    expect(await snap()).toBe(s0);
  });
  it("the refusal is a PERMANENT business error for the offline queue", async () => {
    const { isDeterministicBusinessError } =
      await import("../../src/lib/sync/syncProtocol");
    const p = await stocked(1);
    expect(
      isDeterministicBusinessError(
        (await addSizes([{ id: nid(), product_id: p, size: "x" }])).error ?? "",
      ),
    ).toBe(true);
  });
});

describe("the valid workflows are unchanged", () => {
  it("a product with NO stock gets its first size (with stock) and stays consistent", async () => {
    const p = await stocked(0);
    const v = nid();
    expect(
      (await addSizes([{ id: v, product_id: p, size: "70Ah", quantity: 6 }]))
        .error,
    ).toBeUndefined();
    expect(await inv(p, v)).toMatchObject({
      total: 6,
      levels: 6,
      consistent: true,
    });
    expect(await inv(p)).toMatchObject({ total: 0, levels: 0, rows: 0 });
  });
  it("the documented path works: adjust the product's stock to 0, then add the sizes with their own quantities", async () => {
    const p = await stocked(5);
    expect(
      (await addSizes([{ id: nid(), product_id: p, size: "x", quantity: 0 }]))
        .error,
    ).toMatch(FIRST_SIZE);
    const adj = await mv({
      product_id: p,
      location_id: RA,
      movement_type: "ADJUSTMENT_OUT",
      quantity: 5,
    });
    expect(adj.error, JSON.stringify(adj)).toBeUndefined();
    const a = nid(),
      b = nid();
    expect(
      (
        await addSizes([
          { id: a, product_id: p, size: "70", quantity: 2 },
          { id: b, product_id: p, size: "80", quantity: 3 },
        ])
      ).error,
    ).toBeUndefined();
    expect(await inv(p, a)).toMatchObject({
      total: 2,
      levels: 2,
      consistent: true,
    });
    expect(await inv(p, b)).toMatchObject({
      total: 3,
      levels: 3,
      consistent: true,
    });
    expect(await inv(p)).toMatchObject({
      total: 0,
      levels: 0,
      consistent: true,
    });
  });
  it("a product that ALREADY has sizes can get more sizes (the rule is for the first size only)", async () => {
    const p = await stocked(0);
    await addSizes([{ id: nid(), product_id: p, size: "first", quantity: 0 }]);
    // legacy drift: the parent carries a hidden total (the case this migration prevents from now on)
    await db.asAdmin();
    await db.exec(
      `SELECT set_config('app.skip_level_sync','on',false); UPDATE public.products SET quantity = 7 WHERE id = '${p}'; SELECT set_config('app.skip_level_sync','off',false);`,
    );
    const v = nid();
    expect(
      (await addSizes([{ id: v, product_id: p, size: "second", quantity: 1 }]))
        .error,
    ).toBeUndefined();
    expect(await inv(p, v)).toMatchObject({
      total: 1,
      levels: 1,
      consistent: true,
    });
  });
  it("two sizes for the same empty product in one batch work", async () => {
    const p = await stocked(0);
    const r = await addSizes([
      { id: nid(), product_id: p, size: "a", quantity: 1 },
      { id: nid(), product_id: p, size: "b", quantity: 2 },
    ]);
    expect(r.error).toBeUndefined();
    expect(Number(r.rows?.[0]?.n)).toBe(2);
  });
  it("a replay of a size that applied before the rule still succeeds (inserts nothing)", async () => {
    const r = await addSizes([
      { id: preRule.sizeId, product_id: preRule.pid, size: "pre", quantity: 0 },
    ]);
    expect(r.error).toBeUndefined();
    expect(Number(r.rows?.[0]?.n)).toBe(0);
  });
  it("a replay after the product was stocked again is also a success (judged by what was stored)", async () => {
    const p = await stocked(0);
    const v = nid();
    await addSizes([{ id: v, product_id: p, size: "a", quantity: 0 }]);
    const again = await addSizes([
      { id: v, product_id: p, size: "a", quantity: 0 },
    ]);
    expect(again.error).toBeUndefined();
    expect(Number(again.rows?.[0]?.n)).toBe(0);
  });
});

describe("the earlier rules still come first and are unchanged", () => {
  it("a size with stock on a room-less product is still told to choose a location", async () => {
    const id = nid();
    expect((await create({ id })).error).toBeUndefined();
    const r = await addSizes([
      { id: nid(), product_id: id, size: "x", quantity: 4 },
    ]);
    expect(r.error).toBe(
      "Choose a location for this product: its sizes cannot hold stock until the product has a location",
    );
  });
  it("an unauthorized caller learns nothing about the product's stock", async () => {
    const p = await stocked(5);
    const r = await addSizes(
      [{ id: nid(), product_id: p, size: "x", quantity: 0 }],
      OUT,
    );
    expect(r.error).toBe("Not authorized for this product");
    expect(r.error).not.toMatch(/unit/);
  });
  it("a staff member is judged by the same rule (and may add a size with no price)", async () => {
    const p = await stocked(2);
    expect(
      (
        await addSizes(
          [{ id: nid(), product_id: p, size: "x", quantity: 0 }],
          S,
        )
      ).error,
    ).toMatch(FIRST_SIZE);
    const empty = await stocked(0);
    expect(
      (
        await addSizes(
          [{ id: nid(), product_id: empty, size: "x", quantity: 0 }],
          S,
        )
      ).error,
    ).toBeUndefined();
  });
  it("another shop's product is still a conflict/authorization error, not a stock hint", async () => {
    const pb = nid();
    await db.asAdmin();
    await db.query(
      "INSERT INTO public.products (id,shop_id,room_id,name,sku,category,quantity) VALUES ($1::uuid,$2::uuid,$3::uuid,'B','SB-'||$1::text,'T',9)",
      [pb, B, RB],
    );
    const r = await addSizes(
      [{ id: nid(), product_id: pb, size: "x", quantity: 0 }],
      S,
    ); // S is staff of A only
    expect(r.error).toBe("Not authorized for this product");
  });
});

// ─── the migration itself ─────────────────────────────────────────────────────
describe("the migration", () => {
  it("keeps the signature, SECURITY DEFINER, owner, search_path and grants", () => {
    expect(fnAfter).toEqual(fnBefore);
    expect(fnAfter.secdef).toBe(true);
    expect(fnAfter.cfg).toContain("search_path=public, pg_temp");
    expect(fnAfter.acl).toBe("authenticated,postgres");
  });
  it("locks the parents (FOR UPDATE, ORDER BY id) BEFORE it reads their stock, after authorization and the price rule", async () => {
    await db.asAdmin();
    const src = (
      await db.query<{ s: string }>(
        "SELECT prosrc s FROM pg_proc WHERE oid='public.create_product_variants(jsonb)'::regprocedure",
      )
    )[0].s;
    const at = (needle: string) => {
      const i = src.indexOf(needle);
      expect(i, needle).toBeGreaterThan(-1);
      return i;
    };
    const auth = at("Not authorized for this product");
    const price = at("Only owners can set a variant price");
    const lock = at("[first-size-lock:begin]");
    const lockSql = src.slice(lock, at("[first-size-lock:end]"));
    expect(lockSql).toMatch(/ORDER BY p\.id\s+FOR UPDATE/);
    const room = at("[room-required:begin]");
    const rule = at("[first-size:begin]");
    const insert = at("INSERT INTO public.product_variants");
    expect(auth).toBeLessThan(lock);
    expect(price).toBeLessThan(lock);
    expect(lock).toBeLessThan(room);
    expect(room).toBeLessThan(rule);
    expect(rule).toBeLessThan(insert);
  });
  it("is atomic: a failure before COMMIT leaves the previous function in place", async () => {
    const fresh = await fullChainDb({ before: M190 });
    try {
      const md5 = async () =>
        (
          await fresh.one<{ s: string }>(
            "SELECT md5(prosrc) s FROM pg_proc WHERE oid='public.create_product_variants(jsonb)'::regprocedure",
          )
        ).s;
      const old = await md5();
      expect(
        await fresh.tryExec(
          withInjectedFailureBeforeCommit(readMigration(M190).sql),
        ),
      ).toMatch(/division by zero/i);
      expect(await md5()).toBe(old);
    } finally {
      await fresh.close();
    }
  });
  it("applying it again is harmless", async () => {
    expect(await db.tryExec(readMigration(M190).sql)).toBeNull();
    expect(await fnState()).toEqual(fnAfter);
  });
  it("fails closed, naming a precondition, on a database without the 170000 definition", async () => {
    const empty = await TestDb.createEmpty();
    try {
      expect(await empty.tryExec(readMigration(M190).sql)).toMatch(
        /Precondition failed/,
      );
    } finally {
      await empty.close();
    }
    const olderChain = await fullChainDb({ before: M170 });
    try {
      expect(await olderChain.tryExec(readMigration(M190).sql)).toMatch(
        /Precondition failed: public\.create_product_variants is not the 20261130170000 definition/,
      );
    } finally {
      await olderChain.close();
    }
  });
});
