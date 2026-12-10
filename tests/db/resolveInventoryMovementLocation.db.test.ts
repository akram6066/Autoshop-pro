/**
 * record_inventory_movement: a movement can no longer change a product's TOTAL
 * without changing its ROOM-LEVEL stock
 * (20261130150000_resolve_inventory_movement_location.sql).
 *
 * The invariant (reconcile_inventory_levels, 20261004130000):
 *   product without sizes: products.quantity         = SUM(levels of the product)
 *   size (variant):        product_variants.quantity = SUM(levels of the size)
 *
 * Runs on the FULL migration chain (PGlite): first on the chain just BEFORE the
 * migration (the drift is shown), then after it.
 *
 * LIMIT: PGlite has ONE connection. Concurrency was measured separately on
 * PostgreSQL 17.6 (see the report). This is not a production check.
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

const MIGRATION = "20261130150000_resolve_inventory_movement_location.sql";
const PROD_LATEST = "20261028181500_hard_delete_products_and_low_stock_fix.sql";

const S = ID(9601); // staff of A
const X = ID(9602); // staff of A, owner of B
const OB = ID(9603);
const A = ID(9610),
  B = ID(9611);
const A_F = ID(9620),
  A_K = ID(9621),
  B_R = ID(9622);

const MV = "SELECT public.record_inventory_movement($1::jsonb) AS id";
const WRAP = "SELECT public.record_stock_movement($1::jsonb) AS id";

let db: TestDb;
let pc = 9700;
let uc = 99000;
const nid = () => ID(uc++);

interface Item {
  pid: string;
  vid: string | null;
}

const mv = (o: Record<string, unknown>, user = S) =>
  runAs<{ id: string }>(db, "authenticated", user, MV, [
    JSON.stringify({
      shop_id: A,
      quantity: 5,
      movement_type: "RECEIVE",
      idempotency_key: "adj_" + nid(),
      ...o,
    }),
  ]);
const move = (it: Item, o: Record<string, unknown>, user = S) =>
  mv(
    { product_id: it.pid, ...(it.vid ? { variant_id: it.vid } : {}), ...o },
    user,
  );

/** A product (optionally with one size) whose own room is `room`, stocked through the REAL rpc with explicit locations. */
async function make(
  room: string | null,
  levels: Record<string, number> = {},
  variant = false,
): Promise<Item> {
  const pid = ID(pc++);
  await db.asAdmin();
  await db.query(
    "INSERT INTO public.products (id,shop_id,room_id,name,sku,category,quantity) VALUES ($1::uuid,$2::uuid,$3::uuid,'P','SKU-'||$1::text,'Tyres',0)",
    [pid, A, room],
  );
  let vid: string | null = null;
  if (variant) {
    vid = ID(pc++);
    await db.query(
      "INSERT INTO public.product_variants (id,product_id,size,quantity) VALUES ($1,$2,'70Ah',0)",
      [vid, pid],
    );
  }
  for (const [r, q] of Object.entries(levels)) {
    const x = await move({ pid, vid }, { location_id: r, quantity: q });
    if (x.error) throw new Error("seed failed: " + x.error);
  }
  return { pid, vid };
}

async function inv(it: Item) {
  await db.asAdmin();
  const total = Number(
    (it.vid
      ? await db.query<{ q: number }>(
          "SELECT quantity q FROM public.product_variants WHERE id=$1",
          [it.vid],
        )
      : await db.query<{ q: number }>(
          "SELECT quantity q FROM public.products WHERE id=$1",
          [it.pid],
        ))[0].q,
  );
  const rows = await db.query<{ room_id: string; quantity: number }>(
    "SELECT room_id, quantity FROM public.inventory_levels WHERE product_id=$1 AND variant_id IS NOT DISTINCT FROM $2::uuid ORDER BY room_id",
    [it.pid, it.vid],
  );
  const levels = rows.reduce((a, r) => a + Number(r.quantity), 0);
  return {
    total,
    levels,
    rows: rows.length,
    byRoom: Object.fromEntries(
      rows.map((r) => [r.room_id, Number(r.quantity)]),
    ),
    consistent: total === levels,
  };
}
const ledger = async (it: Item) => (
  await db.asAdmin(),
  db.query<{
    movement_type: string;
    quantity: number;
    from_location_id: string | null;
    to_location_id: string | null;
    metadata: Record<string, unknown>;
  }>(
    "SELECT movement_type, quantity, from_location_id, to_location_id, metadata FROM public.inventory_movements WHERE product_id=$1 AND variant_id IS NOT DISTINCT FROM $2::uuid AND movement_type <> 'INITIAL_STOCK' ORDER BY created_at, id",
    [it.pid, it.vid],
  )
);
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
       FROM pg_proc p WHERE p.oid = 'public.record_inventory_movement(jsonb)'::regprocedure`,
    )
  )[0];
};

const NO_LEVELS =
  "Choose a location for this movement: this item has no default location and no stock location yet";
const MANY_LEVELS =
  "Choose a location for this movement: this item has stock in more than one location";

const beforeRes: Record<
  string,
  { error?: string; consistent: boolean; total: number; levels: number }
> = {};
let beforeFn: Fn;
let afterFn: Fn;
let appliedBeforeRule: { item: Item; id: string };

beforeAll(async () => {
  db = await fullChainDb({ before: MIGRATION });
  await seedUsers(db, [
    [S, "s@t.test"],
    [X, "x@t.test"],
    [OB, "ob@t.test"],
  ]);
  await db.exec(`
    INSERT INTO public.shops (id,name) VALUES ('${A}','A'),('${B}','B');
    INSERT INTO public.shop_members (shop_id,user_id,role) VALUES ('${A}','${S}','staff'),('${A}','${X}','staff'),('${B}','${X}','owner'),('${B}','${OB}','owner');
    INSERT INTO public.rooms (id,shop_id,name) VALUES ('${A_F}','${A}','Front'),('${A_K}','${A}','Back'),('${B_R}','${B}','B room');`);

  // ── BEFORE the migration: the drift, on the real chain ──
  const probe = async (k: string, it: Item, o: Record<string, unknown>) => {
    const r = await move(it, o);
    const s = await inv(it);
    beforeRes[k] = {
      error: r.error,
      consistent: s.consistent,
      total: s.total,
      levels: s.levels,
    };
  };
  await probe("no room, no levels", await make(null), {
    movement_type: "RECEIVE",
  });
  await probe("no room, one level", await make(null, { [A_F]: 10 }), {
    movement_type: "RECEIVE",
  });
  await probe("no room, two levels", await make(null, { [A_F]: 6, [A_K]: 4 }), {
    movement_type: "LOSS",
    quantity: 3,
  });
  await probe(
    "size, no room, one level",
    await make(null, { [A_F]: 10 }, true),
    { movement_type: "RECEIVE" },
  );
  await probe("control (own room)", await make(A_F, { [A_F]: 10 }), {
    movement_type: "RECEIVE",
  });
  // a drift movement applied BEFORE the fix (used to prove replay still works afterwards)
  const it = await make(null, { [A_F]: 10 });
  const id = nid();
  await move(it, { id, idempotency_key: "adj_pre_" + id });
  appliedBeforeRule = { item: it, id };
  beforeFn = await fnState();

  await db.exec(readMigration(MIGRATION).sql);
  afterFn = await fnState();
}, 240_000);
afterAll(async () => db?.close());

// ─── the defect, on the unfixed chain ─────────────────────────────────────────
describe("before the migration (the tests exercise the real defect)", () => {
  it("a movement with no location on a product with no room changed the total and NO room-level stock", () => {
    expect(beforeRes["no room, no levels"]).toMatchObject({
      consistent: false,
      total: 5,
      levels: 0,
    });
    expect(beforeRes["no room, one level"]).toMatchObject({
      consistent: false,
      total: 15,
      levels: 10,
    });
    expect(beforeRes["no room, two levels"]).toMatchObject({
      consistent: false,
      total: 7,
      levels: 10,
    });
    expect(beforeRes["size, no room, one level"]).toMatchObject({
      consistent: false,
      total: 15,
      levels: 10,
    });
  });
  it("the control product (it has a room) was consistent, so the test can tell the difference", () => {
    expect(beforeRes["control (own room)"]).toMatchObject({
      consistent: true,
      total: 15,
      levels: 15,
    });
  });
});

// ─── resolution ───────────────────────────────────────────────────────────────
describe("after: a movement with no location resolves to a real room or is refused", () => {
  it("no room and NO level yet: refused (permanent 'Choose a location'), state unchanged", async () => {
    const it = await make(null);
    const s0 = await snap();
    const r = await move(it, { movement_type: "RECEIVE" });
    expect(r.error, JSON.stringify(r)).toBe(NO_LEVELS);
    expect(await snap()).toEqual(s0);
  });

  it("no room and stock in TWO locations: refused (ambiguous), state unchanged", async () => {
    const it = await make(null, { [A_F]: 6, [A_K]: 4 });
    const s0 = await snap();
    for (const type of ["RECEIVE", "LOSS"]) {
      expect((await move(it, { movement_type: type })).error).toBe(MANY_LEVELS);
    }
    expect(await snap()).toEqual(s0);
  });

  it("no room and exactly ONE level: applied to that level, total and room stay equal, ledger names the room", async () => {
    const it = await make(null, { [A_F]: 10 });
    expect(
      (await move(it, { movement_type: "RECEIVE", quantity: 5 })).error,
    ).toBeUndefined();
    expect(
      (await move(it, { movement_type: "LOSS", quantity: 3 })).error,
    ).toBeUndefined();
    expect(await inv(it)).toMatchObject({
      total: 12,
      levels: 12,
      rows: 1,
      consistent: true,
      byRoom: { [A_F]: 12 },
    });
    const rows = await ledger(it);
    const rcv = rows.find(
      (r) => r.movement_type === "RECEIVE" && r.quantity === 5,
    )!;
    const loss = rows.find((r) => r.movement_type === "LOSS")!;
    expect(rcv).toMatchObject({ from_location_id: null, to_location_id: A_F });
    expect(loss).toMatchObject({ from_location_id: A_F, to_location_id: null });
  });

  it("the same for a SIZE with no product room", async () => {
    const it = await make(null, { [A_F]: 10 }, true);
    expect(
      (await move(it, { movement_type: "FOUND", quantity: 2 })).error,
    ).toBeUndefined();
    expect(
      (await move(it, { movement_type: "DAMAGE", quantity: 4 })).error,
    ).toBeUndefined();
    expect(await inv(it)).toMatchObject({
      total: 8,
      levels: 8,
      consistent: true,
    });
    const none = await make(null, {}, true);
    expect((await move(none, {})).error).toBe(NO_LEVELS);
  });

  it("an OUT on a derived location is validated under the lock: friendly error, never the raw CHECK violation", async () => {
    const it = await make(null, { [A_F]: 3 });
    const s0 = await snap();
    const r = await move(it, { movement_type: "ADJUSTMENT_OUT", quantity: 9 });
    // the item's total (3) and its only room (3) are both short: the TOTAL message comes first, as it always did
    expect(r.error).toBe("Insufficient stock (available: 3, requested: 9)");
    expect(r.code).not.toBe("23514");
    expect(await snap()).toEqual(s0);
  });

  it("an OUT that fits the total but not the DERIVED room gets the 'in chosen location' message (pre-existing drift: total above the room)", async () => {
    const it = await make(null, { [A_F]: 3 });
    await db.asAdmin();
    // Data that ALREADY drifted before this fix. The totals -> levels trigger would heal a plain UPDATE, so suspend it
    // exactly as the RPC does; otherwise this fixture would not be drifted at all.
    await db.exec(`SELECT set_config('app.skip_level_sync', 'on', false);
                   UPDATE public.products SET quantity = 20 WHERE id = '${it.pid}';
                   SELECT set_config('app.skip_level_sync', 'off', false);`);
    expect(await inv(it)).toMatchObject({
      total: 20,
      levels: 3,
      consistent: false,
    });
    const s0 = await snap();
    const r = await move(it, { movement_type: "LOSS", quantity: 9 });
    expect(r.error).toBe(
      "Insufficient stock in chosen location (available: 3, requested: 9)",
    );
    expect(r.code).not.toBe("23514");
    expect(await snap()).toEqual(s0);
  });

  it("a product WITH a room, and an explicit location, behave exactly as before", async () => {
    const it = await make(A_F, { [A_F]: 10 });
    expect(
      (await move(it, { movement_type: "RECEIVE", quantity: 2 })).error,
    ).toBeUndefined(); // no location -> own room
    expect(
      (
        await move(it, {
          movement_type: "RECEIVE",
          quantity: 3,
          location_id: A_K,
        })
      ).error,
    ).toBeUndefined(); // explicit, a second room
    expect(await inv(it)).toMatchObject({
      total: 15,
      levels: 15,
      consistent: true,
      byRoom: { [A_F]: 12, [A_K]: 3 },
    });
    // an explicit room also resolves a no-room, two-location product
    const multi = await make(null, { [A_F]: 6, [A_K]: 4 });
    expect(
      (
        await move(multi, {
          movement_type: "LOSS",
          quantity: 2,
          location_id: A_K,
        })
      ).error,
    ).toBeUndefined();
    expect(await inv(multi)).toMatchObject({
      total: 8,
      levels: 8,
      consistent: true,
    });
  });
});

// ─── room ownership ───────────────────────────────────────────────────────────
describe("after: the room must belong to the shop (explicit, default and derived)", () => {
  it("an explicit room of another shop is refused, as before", async () => {
    const it = await make(A_F, { [A_F]: 10 });
    const s0 = await snap();
    const r = await move(it, { location_id: B_R });
    expect(r.error).toBe("Location does not belong to this shop");
    expect(r.code).toBe("42501");
    expect(await snap()).toEqual(s0);
  });
  it("a product whose OWN default room points into another shop is refused, plain and size", async () => {
    const it = await make(A_F, { [A_F]: 10 });
    const sized = await make(A_F, { [A_F]: 10 }, true);
    await db.asAdmin();
    await db.query(
      "UPDATE public.products SET room_id = $1 WHERE id = ANY($2)",
      [B_R, [it.pid, sized.pid]],
    ); // legacy corruption (the FK only checks the room exists)
    const s0 = await snap();
    expect((await move(it, {})).error).toBe(
      "Location does not belong to this shop",
    );
    expect((await move(sized, {})).error).toBe(
      "Location does not belong to this shop",
    );
    expect(await snap()).toEqual(s0);
    // choosing a room of THIS shop explicitly still works
    expect((await move(it, { location_id: A_F })).error).toBeUndefined();
  });
});

// ─── paths that reach the same function ──────────────────────────────────────
describe("after: the legacy wrapper and the real client payloads", () => {
  const wrap = (o: Record<string, unknown>) =>
    runAs(db, "authenticated", S, WRAP, [
      JSON.stringify({ shop_id: A, idempotency_key: "adj_" + nid(), ...o }),
    ]);

  it("the product form's quantity edit (no location, extra legacy fields) works for a one-level product and is refused, cleanly, for ambiguous ones", async () => {
    const one = await make(null, { [A_F]: 10 });
    const payload = (it: Item, type: string, delta: number) => ({
      id: nid(),
      product_id: it.pid,
      type,
      delta,
      snapshot_qty: 0,
      seq: Date.now(),
      device_id: "dev-1",
      reason: "adjustment",
      user_id: S,
      synced: false,
      conflict_flag: false,
      created_at: new Date().toISOString(),
    });
    expect((await wrap(payload(one, "IN", 4))).error).toBeUndefined();
    expect((await wrap(payload(one, "OUT", 1))).error).toBeUndefined();
    expect(await inv(one)).toMatchObject({
      total: 13,
      levels: 13,
      consistent: true,
    });
    const many = await make(null, { [A_F]: 6, [A_K]: 4 });
    const none = await make(null);
    const s0 = await snap(); // taken AFTER every product exists, so only the refused calls can change it
    expect((await wrap(payload(many, "OUT", 2))).error).toBe(MANY_LEVELS);
    expect((await wrap(payload(none, "IN", 2))).error).toBe(NO_LEVELS);
    expect(await snap()).toEqual(s0);
  });

  it("the restock mapping (record_stock_movement with reason 'restock', with and without a location) works", async () => {
    const it = await make(A_F, { [A_F]: 10 });
    expect(
      (
        await wrap({
          product_id: it.pid,
          location_id: A_K,
          type: "IN",
          delta: 3,
          reason: "restock",
        })
      ).error,
    ).toBeUndefined();
    expect(
      (
        await wrap({
          product_id: it.pid,
          type: "OUT",
          delta: 2,
          reason: "damage",
        })
      ).error,
    ).toBeUndefined();
    expect(await inv(it)).toMatchObject({
      total: 11,
      levels: 11,
      consistent: true,
    });
  });

  it("the size card's payload (no location on a shop without rooms' product, previous/new quantity metadata) is stored", async () => {
    const it = await make(null, { [A_F]: 10 }, true);
    const r = await move(it, {
      movement_type: "ADJUSTMENT_IN",
      quantity: 2,
      reference_type: "variant_edit",
      reason: "Manual edit from the size card",
      metadata: { previous_quantity: 10, new_quantity: 12 },
    });
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    const row = (await ledger(it)).find(
      (x) => x.movement_type === "ADJUSTMENT_IN" && x.quantity === 2,
    )!;
    expect(row.metadata).toEqual({ previous_quantity: 10, new_quantity: 12 });
    expect(await inv(it)).toMatchObject({
      total: 12,
      levels: 12,
      consistent: true,
    });
  });
});

describe("after: metadata keeps what the app sends, and only that (corrects 20261130140000)", () => {
  it("reference_note (text), previous_quantity and new_quantity (numbers) are kept; numbers as text, objects and system keys are dropped", async () => {
    const it = await make(A_F, { [A_F]: 10 });
    const metaOf = async (id: string) => (
      await db.asAdmin(),
      (
        await db.query<{ metadata: Record<string, unknown> }>(
          "SELECT metadata FROM public.inventory_movements WHERE id=$1",
          [id],
        )
      )[0].metadata
    );
    const id1 = nid();
    const r = await move(it, {
      id: id1,
      metadata: {
        reference_note: "ticket 7",
        previous_quantity: "10",
        new_quantity: { n: 1 },
        transfer_id: nid(),
        dest_shop_name: "Evil",
        same_shop: false,
        client_created_at: "1999-01-01",
      },
    });
    expect(r.error).toBeUndefined();
    expect(await metaOf(id1)).toEqual({ reference_note: "ticket 7" });
    const id2 = nid();
    const r2 = await move(it, {
      id: id2,
      metadata: { previous_quantity: 3.5, new_quantity: 9 },
    });
    expect(r2.error).toBeUndefined();
    expect(await metaOf(id2)).toEqual({
      previous_quantity: 3.5,
      new_quantity: 9,
    });
  });
});

// ─── idempotency, rules carried over from 20261130140000 ─────────────────────
describe("after: replay and the earlier hardening rules are intact", () => {
  it("a no-location movement applied BEFORE the fix (which drifted) still replays as an idempotent success", async () => {
    const s0 = await snap();
    const r = await move(appliedBeforeRule.item, {
      id: appliedBeforeRule.id,
      idempotency_key: "adj_pre_" + appliedBeforeRule.id,
    });
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    expect(r.rows![0].id).toBe(appliedBeforeRule.id);
    expect(await snap()).toEqual(s0);
  });
  it("replay by id/key, and the Sync conflict messages, are unchanged", async () => {
    const it = await make(null, { [A_F]: 10 });
    const id = nid();
    const key = "adj_" + id;
    expect(
      (await move(it, { id, idempotency_key: key, quantity: 4 })).rows![0].id,
    ).toBe(id);
    const s0 = await snap();
    expect(
      (await move(it, { id, idempotency_key: key, quantity: 4 })).rows![0].id,
    ).toBe(id);
    expect(
      (await move(it, { id: nid(), idempotency_key: key, quantity: 4 }))
        .rows![0].id,
    ).toBe(id);
    expect(
      (await move(it, { id, idempotency_key: "adj_" + nid() }, X)).error,
    ).toBe(
      "Sync conflict: this stock movement id is already used by another shop or user. The movement was not recorded.",
    );
    expect((await move(it, { id: nid(), idempotency_key: key }, X)).error).toBe(
      "Sync conflict: this stock movement idempotency key is already used by another user. The movement was not recorded.",
    );
    expect(await snap()).toEqual(s0);
  });
  it("system-owned types, foreign products/references, created_at clamping and stock errors still behave as in 20261130140000", async () => {
    const it = await make(A_F, { [A_F]: 10 });
    for (const t of [
      "SALE",
      "SALE_VOID",
      "TRANSFER_OUT",
      "TRANSFER_IN",
      "INITIAL_STOCK",
    ]) {
      expect((await move(it, { movement_type: t })).error).toBe(
        `Invalid movement_type: ${t} is recorded by the system and cannot be created here`,
      );
    }
    const other = await make(A_F, { [A_F]: 1 });
    await db.asAdmin();
    await db.query(
      "UPDATE public.products SET shop_id = $1, room_id = $2 WHERE id = $3",
      [B, B_R, other.pid],
    );
    expect((await move(other, {})).error).toBe("Product not found");
    expect(
      (await move(it, { reference_id: nid(), reference_type: "sale" })).error,
    ).toBe("Reference not found");
    const t = await move(it, { created_at: "2001-01-01T00:00:00Z" });
    expect(t.error).toBeUndefined();
    const meta = (await ledger(it)).pop()!.metadata;
    expect(meta.created_at_adjusted).toBe("older_than_14_days");
    expect(
      (
        await move(it, {
          movement_type: "LOSS",
          quantity: 99999,
          location_id: A_F,
        })
      ).error,
    ).toMatch(/^Insufficient stock in chosen location/);
  });
});

// ─── the invariant, as a property ─────────────────────────────────────────────
describe("after: the invariant is preserved by every successful movement (seeded random)", () => {
  function rng(seed: number) {
    return () => {
      seed |= 0;
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  it("300 random movements (with and without a location, every recordable type, plain and sized, with and without a room) never turn a consistent item inconsistent, and a refused one changes nothing", async () => {
    const r = rng(20261130);
    const ri = (lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
    const items: Item[] = [
      await make(null),
      await make(null, { [A_F]: 10 }),
      await make(null, { [A_F]: 6, [A_K]: 4 }),
      await make(A_F, { [A_F]: 10 }),
      await make(null, {}, true),
      await make(null, { [A_F]: 10 }, true),
      await make(null, { [A_F]: 6, [A_K]: 4 }, true),
      await make(A_F, { [A_F]: 10 }, true),
    ];
    const types = [
      "RECEIVE",
      "RESTOCK",
      "ADJUSTMENT_IN",
      "RETURN",
      "FOUND",
      "ADJUSTMENT_OUT",
      "DAMAGE",
      "LOSS",
    ];
    let ok = 0,
      refused = 0;
    const reasons: Record<string, number> = {};
    for (let i = 0; i < 300; i++) {
      const it = items[ri(0, items.length - 1)];
      const before = await inv(it);
      expect(before.consistent, `item ${i} was already inconsistent`).toBe(
        true,
      );
      const sBefore = await snap();
      const loc = r() < 0.5 ? undefined : [A_F, A_K][ri(0, 1)];
      const res = await move(it, {
        movement_type: types[ri(0, types.length - 1)],
        quantity: ri(1, 8),
        ...(loc ? { location_id: loc } : {}),
      });
      const after = await inv(it);
      expect(
        after.consistent,
        `item ${i}: ${JSON.stringify({ res, before, after })}`,
      ).toBe(true);
      if (res.error) {
        refused++;
        reasons[res.error.split(":")[0].slice(0, 40)] =
          (reasons[res.error.split(":")[0].slice(0, 40)] ?? 0) + 1;
        expect(await snap()).toEqual(sBefore);
      } else ok++;
    }
    expect(ok).toBeGreaterThan(80);
    expect(refused).toBeGreaterThan(20); // the ambiguous / insufficient cases were really exercised
    expect(
      Object.keys(reasons).some((k) => k.startsWith("Choose a location")),
    ).toBe(true);
    expect(
      Object.keys(reasons).some((k) => k.startsWith("Insufficient stock")),
    ).toBe(true);
    for (const it of items) expect((await inv(it)).consistent).toBe(true);
  });
});

// ─── the migration itself ─────────────────────────────────────────────────────
describe("the migration", () => {
  it("keeps the signature, privileges, owner, SECURITY mode and search_path 'public, pg_temp' exactly as 20261130140000 left them", () => {
    expect(afterFn).toEqual(beforeFn);
    expect(afterFn.acl).toBe("authenticated,postgres,service_role");
    expect(afterFn.secdef).toBe(true);
    expect(afterFn.cfg).toBe('{"search_path=public, pg_temp"}');
    expect(afterFn.args).toBe("p_movement jsonb");
    expect(afterFn.ret).toBe("uuid");
  });

  it("still locks product -> variant -> level, and adjusts the level unconditionally (no IF v_location_id IS NOT NULL around it)", async () => {
    await db.asAdmin();
    const { src } = (
      await db.query<{ src: string }>(
        "SELECT prosrc src FROM pg_proc WHERE oid='public.record_inventory_movement(jsonb)'::regprocedure",
      )
    )[0];
    const at = (re: RegExp) => {
      const m = re.exec(src);
      expect(m, String(re)).not.toBeNull();
      return m!.index;
    };
    const p = at(/FROM public\.products p\s+WHERE[\s\S]*?FOR UPDATE/);
    const v = at(/FROM public\.product_variants v\s+WHERE[\s\S]*?FOR UPDATE/);
    const l = at(/FROM public\.inventory_levels l\s+WHERE[\s\S]*?FOR UPDATE/);
    expect(p).toBeLessThan(v);
    expect(v).toBeLessThan(l);
    expect(src).not.toMatch(
      /IF v_location_id IS NOT NULL THEN\s+PERFORM public\.adjust_inventory_level/,
    );
    expect(src).toMatch(
      /PERFORM public\.adjust_inventory_level\(v_shop_id, v_location_id/,
    );
  });

  it("is atomic: a forced failure before COMMIT leaves the previous function in place", async () => {
    const fresh = await fullChainDb({ before: MIGRATION });
    try {
      const md5 = async () =>
        (
          await fresh.one<{ s: string }>(
            "SELECT md5(prosrc) s FROM pg_proc WHERE oid='public.record_inventory_movement(jsonb)'::regprocedure",
          )
        ).s;
      const old = await md5();
      expect(
        await fresh.tryExec(
          withInjectedFailureBeforeCommit(readMigration(MIGRATION).sql),
        ),
      ).toMatch(/division by zero/i);
      expect(await md5()).toBe(old);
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

  it("applies ALONE onto a production-like chain (through 20261028181500): it supersedes the earlier function and works there", async () => {
    const prod = await fullChainDb({ through: PROD_LATEST });
    try {
      await seedUsers(prod, [[S, "s@t.test"]]);
      const P = ID(9990);
      await prod.exec(`
        INSERT INTO public.shops (id,name) VALUES ('${A}','A');
        INSERT INTO public.shop_members (shop_id,user_id,role) VALUES ('${A}','${S}','staff');
        INSERT INTO public.rooms (id,shop_id,name) VALUES ('${A_F}','${A}','Front');
        INSERT INTO public.products (id,shop_id,room_id,name,sku,category,quantity) VALUES ('${P}','${A}',NULL,'P','SKU-X','Tyres',0);`);
      const call = (o: Record<string, unknown>) =>
        runAs<{ id: string }>(prod, "authenticated", S, MV, [
          JSON.stringify({
            shop_id: A,
            product_id: P,
            quantity: 3,
            movement_type: "RECEIVE",
            ...o,
          }),
        ]);
      const state = async () =>
        await prod.one<{ q: number; l: number }>(
          "SELECT (SELECT quantity FROM public.products WHERE id=$1) q, COALESCE((SELECT sum(quantity) FROM public.inventory_levels WHERE product_id=$1),0) l",
          [P],
        );
      // the old function on that chain: the drift
      expect((await call({ idempotency_key: "adj_1" })).error).toBeUndefined();
      expect(await state()).toMatchObject({ q: 3, l: 0 });
      expect(await prod.tryExec(readMigration(MIGRATION).sql)).toBeNull();
      // new rules on top of the same data: that item has a total but no level and no room -> refused
      expect((await call({ idempotency_key: "adj_2" })).error).toBe(NO_LEVELS);
      expect(
        (await call({ idempotency_key: "adj_3", location_id: A_F })).error,
      ).toBeUndefined(); // an explicit room works
      expect(
        (await call({ idempotency_key: "adj_4", movement_type: "SALE" })).error,
      ).toMatch(/^Invalid movement_type: SALE is recorded by the system/);
    } finally {
      await prod.close();
    }
  });
});
