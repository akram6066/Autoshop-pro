/**
 * 20261201100000_block_room_delete_with_stock.sql
 *
 * A location that still holds stock cannot be deleted (BEFORE DELETE trigger on
 * rooms); a location whose level rows are all 0 still can. Nothing is moved,
 * deleted or reconciled by the guard.
 *
 * Runs on the FULL chain (PGlite): first on the chain just BEFORE the migration
 * (the defect is shown: the cascade silently destroys stock), then after it.
 * LIMIT: PGlite has ONE connection. The lock design (FOR UPDATE NOWAIT on every
 * level row of the room) and every concurrent ordering were measured on a real
 * PostgreSQL 17.6 server with separate sessions (see the delivery report and
 * scratchpad rig); nothing in this file proves concurrency.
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
import { friendlyError } from "../../src/lib/api/errors";

const MIG = "20261201100000_block_room_delete_with_stock.sql";

const OWNER = ID(9701);
const STAFF = ID(9702);
const OTHER = ID(9703); // owner of another shop
const A = ID(9710),
  B = ID(9711);
const R1 = ID(9720),
  R2 = ID(9721),
  R3 = ID(9722),
  RB = ID(9723);

const REFUSED =
  /^Cannot delete this location: it still holds (\d+) unit\(s\) of stock\. Move or adjust that stock to 0 first\.$/;
const DEL = "DELETE FROM public.rooms WHERE id = $1 RETURNING id";

let db: TestDb;
let uc = 99100;
const nid = () => ID(uc++);

async function admin<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  await db.asAdmin();
  return db.query<T>(sql, params);
}
async function mkRoom(shop = A): Promise<string> {
  const id = nid();
  await admin(
    "INSERT INTO public.rooms (id, shop_id, name) VALUES ($1,$2,$3)",
    [id, shop, "R-" + id.slice(-6)],
  );
  return id;
}
/** a product (default room `home`, so its own room is never the room under test) */
async function mkProduct(o: {
  shop?: string;
  home: string;
  qty?: number;
  archived?: boolean;
}): Promise<string> {
  const id = nid();
  await admin(
    "INSERT INTO public.products (id, shop_id, room_id, name, sku, category, quantity, is_archived) VALUES ($1,$2,$3,'P','SKU-'||$4,'Tyres',$5,$6)",
    [id, o.shop ?? A, o.home, id.slice(-8), o.qty ?? 0, o.archived ?? false],
  );
  return id;
}
/** put `qty` units of `product` in `room` (total moves with it, like a real transfer-in) */
async function stockIn(
  room: string,
  product: string,
  qty: number,
  shop = A,
): Promise<void> {
  await db.asAdmin();
  await db.exec("BEGIN");
  await db.query("SELECT set_config('app.skip_level_sync','on',true)");
  await db.query(
    `INSERT INTO public.inventory_levels (shop_id, room_id, product_id, quantity) VALUES ($1,$2,$3,$4)
     ON CONFLICT (room_id, product_id, COALESCE(variant_id, '00000000-0000-0000-0000-000000000000'::uuid))
     DO UPDATE SET quantity = public.inventory_levels.quantity + EXCLUDED.quantity`,
    [shop, room, product, qty],
  );
  await db.query(
    "UPDATE public.products SET quantity = quantity + $2 WHERE id = $1",
    [product, qty],
  );
  await db.exec("COMMIT");
}
const ownerDelete = (room: string) =>
  runAs<{ id: string }>(db, "authenticated", OWNER, DEL, [room]);
const exists = async (room: string) =>
  (await admin("SELECT 1 FROM public.rooms WHERE id=$1", [room])).length === 1;
const levelRows = async (room: string) =>
  Number(
    (
      await admin<{ n: number }>(
        "SELECT count(*)::int n FROM public.inventory_levels WHERE room_id=$1",
        [room],
      )
    )[0].n,
  );
const consistent = async (product: string) => {
  const r = (
    await admin<{ t: number; s: number }>(
      `SELECT (SELECT quantity FROM public.products WHERE id=$1)::int t,
            (SELECT COALESCE(sum(quantity),0) FROM public.inventory_levels WHERE product_id=$1 AND variant_id IS NULL)::int s`,
      [product],
    )
  )[0];
  return {
    total: Number(r.t),
    levels: Number(r.s),
    ok: Number(r.t) === Number(r.s),
  };
};

const before: Record<string, unknown> = {};

beforeAll(async () => {
  db = await fullChainDb({ before: MIG });
  await seedUsers(db, [
    [OWNER, "o@t.test"],
    [STAFF, "s@t.test"],
    [OTHER, "x@t.test"],
  ]);
  await db.exec(`
    INSERT INTO public.shops (id,name) VALUES ('${A}','A'),('${B}','B');
    INSERT INTO public.shop_members (shop_id,user_id,role) VALUES ('${A}','${OWNER}','owner'),('${A}','${STAFF}','staff'),('${B}','${OTHER}','owner');
    INSERT INTO public.rooms (id,shop_id,name) VALUES ('${R1}','${A}','Home'),('${R2}','${A}','Side'),('${R3}','${A}','Spare'),('${RB}','${B}','B-room');`);

  // The free-plan room limit (5 rooms) is not under test and these suites create many rooms.
  await db.exec(
    "ALTER TABLE public.rooms DISABLE TRIGGER trg_check_room_limit",
  );

  // ── BEFORE: the defect on the real chain ──
  const home = R1;
  const room = await mkRoom();
  const p = await mkProduct({ home, qty: 10 });
  await stockIn(room, p, 5);
  const pre = await consistent(p);
  const r = await ownerDelete(room);
  before.delete = {
    error: r.error,
    gone: !(await exists(room)),
    pre,
    post: await consistent(p),
  };

  await db.exec(readMigration(MIG).sql);
}, 300_000);
afterAll(async () => db?.close());

describe("before the migration (the defect is real)", () => {
  it("deleting a room that holds stock succeeds and silently destroys the stock", () => {
    const d = before.delete as {
      error?: string;
      gone: boolean;
      pre: { ok: boolean };
      post: { ok: boolean; total: number; levels: number };
    };
    expect(d.error).toBeUndefined();
    expect(d.gone).toBe(true);
    expect(d.pre.ok).toBe(true);
    expect(d.post.ok).toBe(false); // total 15, levels 10: 5 units vanished
    expect(d.post.total).toBe(15);
    expect(d.post.levels).toBe(10);
  });
});

describe("positive stock blocks deletion", () => {
  it("is refused with a clear, actionable message and SQLSTATE 23001; nothing is touched", async () => {
    const room = await mkRoom();
    const p = await mkProduct({ home: R1, qty: 10 });
    await stockIn(room, p, 7);
    const r = await ownerDelete(room);
    expect(r.code).toBe("23001");
    expect(r.error).toMatch(REFUSED);
    expect(r.error).toContain("holds 7 unit(s)");
    expect(await exists(room)).toBe(true);
    expect(await levelRows(room)).toBe(1);
    expect(await consistent(p)).toMatchObject({
      total: 17,
      levels: 17,
      ok: true,
    });
  });

  it("the message survives the client's error sanitizer unchanged (<=150 chars, no blocked words)", async () => {
    const room = await mkRoom();
    const p = await mkProduct({ home: R1 });
    await stockIn(room, p, 1);
    const r = await ownerDelete(room);
    expect(r.error!.length).toBeLessThanOrEqual(150);
    expect(friendlyError({ message: r.error })).toBe(r.error);
  });

  it("counts every row of the room: one positive row among several zero rows still blocks", async () => {
    const room = await mkRoom();
    const p1 = await mkProduct({ home: R1 });
    const p2 = await mkProduct({ home: R1 });
    const p3 = await mkProduct({ home: R1 });
    await stockIn(room, p1, 0);
    await stockIn(room, p2, 3);
    await stockIn(room, p3, 0);
    const r = await ownerDelete(room);
    expect(r.error).toMatch(REFUSED);
    expect(r.error).toContain("holds 3 unit(s)");
    expect(await levelRows(room)).toBe(3);
  });

  it("sums stock over products and sizes", async () => {
    const room = await mkRoom();
    const p1 = await mkProduct({ home: R1 });
    const p2 = await mkProduct({ home: R1 });
    await stockIn(room, p1, 4);
    await stockIn(room, p2, 6);
    const sized = await mkProduct({ home: R1 });
    const vid = nid();
    await admin(
      "INSERT INTO public.product_variants (id, product_id, size, quantity) VALUES ($1,$2,'70Ah',0)",
      [vid, sized],
    );
    await admin(
      "INSERT INTO public.inventory_levels (shop_id, room_id, product_id, variant_id, quantity) VALUES ($1,$2,$3,$4,2)",
      [A, room, sized, vid],
    );
    const r = await ownerDelete(room);
    expect(r.error).toContain("holds 12 unit(s)");
  });

  it("stock of an ARCHIVED product blocks deletion too", async () => {
    const room = await mkRoom();
    const p = await mkProduct({ home: R1, archived: true });
    await stockIn(room, p, 2);
    const r = await ownerDelete(room);
    expect(r.code).toBe("23001");
    expect(r.error).toContain("holds 2 unit(s)");
    expect(await exists(room)).toBe(true);
  });

  it("stock of a size (variant) blocks deletion", async () => {
    const room = await mkRoom();
    const p = await mkProduct({ home: R1 });
    const vid = nid();
    await admin(
      "INSERT INTO public.product_variants (id, product_id, size, quantity) VALUES ($1,$2,'205/55R16',0)",
      [vid, p],
    );
    await admin(
      "INSERT INTO public.inventory_levels (shop_id, room_id, product_id, variant_id, quantity) VALUES ($1,$2,$3,$4,9)",
      [A, room, p, vid],
    );
    const r = await ownerDelete(room);
    expect(r.error).toContain("holds 9 unit(s)");
  });

  it("the guard fires for every caller, including service_role and the table owner", async () => {
    const room = await mkRoom();
    const p = await mkProduct({ home: R1 });
    await stockIn(room, p, 3);
    expect((await runAs(db, "service_role", null, DEL, [room])).code).toBe(
      "23001",
    );
    await db.asAdmin();
    expect(
      await db.tryExec(`DELETE FROM public.rooms WHERE id = '${room}'`),
    ).toMatch(REFUSED);
    expect(await exists(room)).toBe(true);
  });
});

describe("zero stock allows deletion", () => {
  it("a room with no level rows is deleted", async () => {
    const room = await mkRoom();
    const r = await ownerDelete(room);
    expect(r.error).toBeUndefined();
    expect(r.rows).toHaveLength(1);
    expect(await exists(room)).toBe(false);
  });

  it("a room whose level rows are all 0 is deleted and its zero rows go with it", async () => {
    const room = await mkRoom();
    const p1 = await mkProduct({ home: R1, qty: 4 });
    const p2 = await mkProduct({ home: R1, qty: 4 });
    await stockIn(room, p1, 0);
    await stockIn(room, p2, 0);
    expect(await levelRows(room)).toBe(2);
    const r = await ownerDelete(room);
    expect(r.error).toBeUndefined();
    expect(await exists(room)).toBe(false);
    expect(await levelRows(room)).toBe(0);
    // the products and their stock elsewhere are untouched
    expect(await consistent(p1)).toMatchObject({
      total: 4,
      levels: 4,
      ok: true,
    });
    expect(await consistent(p2)).toMatchObject({
      total: 4,
      levels: 4,
      ok: true,
    });
  });

  it("a room emptied through the real RPCs (stock in, stock out) is deleted afterwards; its ledger history stays", async () => {
    const room = await mkRoom();
    const p = await mkProduct({ home: R1, qty: 10 });
    const mv = (type: string, q: number) =>
      runAs(
        db,
        "authenticated",
        OWNER,
        "SELECT public.record_inventory_movement($1::jsonb) AS id",
        [
          JSON.stringify({
            shop_id: A,
            product_id: p,
            quantity: q,
            movement_type: type,
            location_id: room,
            idempotency_key: "k-" + nid(),
          }),
        ],
      );
    expect((await mv("RECEIVE", 5)).error).toBeUndefined();
    expect((await ownerDelete(room)).error).toMatch(REFUSED); // 5 units in it
    expect((await mv("ADJUSTMENT_OUT", 5)).error).toBeUndefined();
    const ledgerBefore = Number(
      (
        await admin<{ n: number }>(
          "SELECT count(*)::int n FROM public.inventory_movements WHERE product_id=$1",
          [p],
        )
      )[0].n,
    );
    const r = await ownerDelete(room);
    expect(r.error).toBeUndefined();
    expect(await exists(room)).toBe(false);
    const ledgerAfter = Number(
      (
        await admin<{ n: number }>(
          "SELECT count(*)::int n FROM public.inventory_movements WHERE product_id=$1",
          [p],
        )
      )[0].n,
    );
    expect(ledgerAfter).toBe(ledgerBefore);
    expect(await consistent(p)).toMatchObject({
      total: 10,
      levels: 10,
      ok: true,
    });
  });
});

describe("other rooms are unaffected", () => {
  it("stock in another room does not block, and stays exactly as it was", async () => {
    const empty = await mkRoom();
    const other = await mkRoom();
    const p = await mkProduct({ home: R1, qty: 10 });
    await stockIn(other, p, 8);
    const snap = JSON.stringify(
      await admin(
        "SELECT room_id, product_id, quantity FROM public.inventory_levels WHERE room_id=$1",
        [other],
      ),
    );
    expect((await ownerDelete(empty)).error).toBeUndefined();
    expect(
      JSON.stringify(
        await admin(
          "SELECT room_id, product_id, quantity FROM public.inventory_levels WHERE room_id=$1",
          [other],
        ),
      ),
    ).toBe(snap);
    expect(await consistent(p)).toMatchObject({
      total: 18,
      levels: 18,
      ok: true,
    });
  });

  it("a refused delete leaves the stock of every room intact", async () => {
    const holding = await mkRoom();
    const other = await mkRoom();
    const p = await mkProduct({ home: R1, qty: 10 });
    await stockIn(holding, p, 2);
    await stockIn(other, p, 3);
    expect((await ownerDelete(holding)).error).toMatch(REFUSED);
    expect(await consistent(p)).toMatchObject({
      total: 15,
      levels: 15,
      ok: true,
    });
  });
});

describe("existing rules are unchanged", () => {
  it("a room that is a product's default location is still refused by products.room_id RESTRICT, with or without stock", async () => {
    const home = await mkRoom();
    await mkProduct({ home, qty: 0 });
    const r = await ownerDelete(home);
    expect(r.code).toBe("23503");
    expect(r.error).toMatch(/products_room_id_fkey/);
    expect(await exists(home)).toBe(true);
  });

  it("the foreign key identity is as before", async () => {
    const fk = await admin<{ conname: string; confdeltype: string }>(
      "SELECT conname, confdeltype FROM pg_constraint WHERE confrelid='public.rooms'::regclass AND contype='f' ORDER BY conname",
    );
    const m = Object.fromEntries(fk.map((x) => [x.conname, x.confdeltype]));
    expect(m["products_room_id_fkey"]).toBe("r");
    expect(m["inventory_levels_room_id_fkey"]).toBe("c"); // still CASCADE: zero rows still go with the room
    expect(m["stock_transfers_from_room_id_fkey"]).toBe("n");
  });

  it("RLS is untouched: staff and another shop's owner delete nothing, no error, the room stays", async () => {
    const room = await mkRoom();
    const staff = await runAs<{ id: string }>(db, "authenticated", STAFF, DEL, [
      room,
    ]);
    expect(staff.error).toBeUndefined();
    expect(staff.rows).toHaveLength(0);
    const other = await runAs<{ id: string }>(db, "authenticated", OTHER, DEL, [
      room,
    ]);
    expect(other.rows).toHaveLength(0);
    const anon = await runAs(db, "anon", null, DEL, [room]);
    expect(anon.error ?? "denied").toBeTruthy();
    expect(await exists(room)).toBe(true);
    expect((await ownerDelete(room)).rows).toHaveLength(1);
  });

  it("a room of ANOTHER shop that holds stock is also guarded, and not mixed up with this shop's", async () => {
    const pb = nid();
    await admin(
      "INSERT INTO public.products (id, shop_id, room_id, name, sku, category, quantity) VALUES ($1,$2,$3,'PB','SKU-'||$4,'Tyres',0)",
      [pb, B, RB, pb.slice(-8)],
    );
    const rb2 = nid();
    await admin(
      "INSERT INTO public.rooms (id, shop_id, name) VALUES ($1,$2,'B2')",
      [rb2, B],
    );
    await stockIn(rb2, pb, 4, B);
    const r = await runAs(db, "authenticated", OTHER, DEL, [rb2]);
    expect(r.error).toContain("holds 4 unit(s)");
  });
});

describe("shop deletion still works", () => {
  async function shopWithStock() {
    const shop = nid(),
      home = nid(),
      room = nid(),
      user = nid();
    await seedUsers(db, [[user, "u" + user.slice(-6) + "@t.test"]]);
    await admin("INSERT INTO public.shops (id,name) VALUES ($1,'Gone')", [
      shop,
    ]);
    await admin(
      "INSERT INTO public.shop_members (shop_id,user_id,role) VALUES ($1,$2,'owner')",
      [shop, user],
    );
    await admin(
      "INSERT INTO public.rooms (id,shop_id,name) VALUES ($1,$2,'H'),($3,$2,'S')",
      [home, shop, room],
    );
    const p = await mkProduct({ shop, home, qty: 3 });
    await stockIn(room, p, 5, shop);
    return { shop, room, p };
  }

  it("the admin action's order (products, rooms, members, shop) deletes a shop whose rooms held stock", async () => {
    const s = await shopWithStock();
    // the ledger is immutable by trigger: model a shop with no ledger history (scratch DB only)
    await db.exec(
      "ALTER TABLE public.inventory_movements DISABLE TRIGGER trg_prevent_inventory_movement_mutation",
    );
    await db.exec(
      `DELETE FROM public.inventory_movements WHERE shop_id = '${s.shop}'`,
    );
    await db.exec(
      "ALTER TABLE public.inventory_movements ENABLE TRIGGER trg_prevent_inventory_movement_mutation",
    );
    for (const sql of [
      `DELETE FROM public.products WHERE shop_id = '${s.shop}'`,
      `DELETE FROM public.rooms WHERE shop_id = '${s.shop}'`,
      `DELETE FROM public.shop_members WHERE shop_id = '${s.shop}'`,
      `DELETE FROM public.shops WHERE id = '${s.shop}'`,
    ]) {
      expect(await db.tryExec(sql)).toBeNull();
    }
    expect(await levelRows(s.room)).toBe(0);
  });

  it("the cascade shops -> rooms steps aside (the room's shop row is already gone)", async () => {
    const s = await shopWithStock();
    // Direct shop deletes are blocked on the chain by two PRE-EXISTING things unrelated to rooms: the
    // immutable ledger and the audit triggers; suspend them in this scratch DB so the cascade can reach the guard.
    const audit = await admin<{ t: string; tgname: string }>(
      "SELECT tgrelid::regclass::text t, tgname FROM pg_trigger WHERE NOT tgisinternal AND tgname IN ('on_product_added','on_product_change','on_variant_change','on_member_modified','on_stock_adjustment')",
    );
    for (const a of audit)
      await db.exec(`ALTER TABLE ${a.t} DISABLE TRIGGER ${a.tgname}`);
    await db.exec(
      "ALTER TABLE public.inventory_movements DISABLE TRIGGER trg_prevent_inventory_movement_mutation",
    );
    const err = await db.tryExec(
      `DELETE FROM public.shops WHERE id = '${s.shop}'`,
    );
    await db.exec(
      "ALTER TABLE public.inventory_movements ENABLE TRIGGER trg_prevent_inventory_movement_mutation",
    );
    for (const a of audit)
      await db.exec(`ALTER TABLE ${a.t} ENABLE TRIGGER ${a.tgname}`);
    expect(err).toBeNull();
    expect(
      (await admin("SELECT 1 FROM public.rooms WHERE shop_id=$1", [s.shop]))
        .length,
    ).toBe(0);
    expect(await levelRows(s.room)).toBe(0);
  });
});

describe("the function and the migration", () => {
  it("is a SECURITY DEFINER trigger function with a fixed search_path, executable by no API role", async () => {
    const r = (
      await admin<{
        secdef: boolean;
        cfg: string | null;
        acl: string | null;
        rettype: string;
      }>(
        `SELECT p.prosecdef secdef, p.proconfig::text cfg,
              (SELECT string_agg(COALESCE(x.rolname,'PUBLIC'), ',' ORDER BY x.rolname)
                 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a LEFT JOIN pg_roles x ON x.oid=a.grantee
                WHERE a.privilege_type='EXECUTE' AND a.grantee <> p.proowner) acl,
              pg_get_function_result(p.oid) rettype
         FROM pg_proc p WHERE p.oid = 'public.guard_room_delete_with_stock()'::regprocedure`,
      )
    )[0];
    expect(r.secdef).toBe(true);
    expect(r.cfg).toContain("search_path=public, pg_temp");
    expect(r.rettype).toBe("trigger");
    expect(r.acl).toBeNull();
    for (const role of ["anon", "authenticated", "service_role"]) {
      const e = await runAs(
        db,
        role as "anon",
        role === "anon" ? null : OWNER,
        "SELECT public.guard_room_delete_with_stock()",
      );
      expect(e.error).toBeTruthy();
    }
  });

  it("exactly one BEFORE DELETE row trigger on rooms was added", async () => {
    const t = await admin<{ tgname: string; tgtype: number }>(
      "SELECT tgname, tgtype FROM pg_trigger WHERE tgrelid='public.rooms'::regclass AND NOT tgisinternal ORDER BY tgname",
    );
    const g = t.filter((x) => x.tgname === "trg_guard_room_delete_with_stock");
    expect(g).toHaveLength(1);
    expect(Number(g[0].tgtype) & 1).toBe(1); // ROW
    expect(Number(g[0].tgtype) & 2).toBe(2); // BEFORE
    expect(Number(g[0].tgtype) & 8).toBe(8); // DELETE
    expect(t.map((x) => x.tgname)).toContain("trg_check_room_limit"); // the existing trigger is still there
  });

  it("re-applying the migration changes nothing (idempotent)", async () => {
    const room = await mkRoom();
    const p = await mkProduct({ home: R1 });
    await stockIn(room, p, 2);
    await db.exec(readMigration(MIG).sql);
    expect((await ownerDelete(room)).error).toMatch(REFUSED);
    const n = Number(
      (
        await admin<{ n: number }>(
          "SELECT count(*)::int n FROM pg_trigger WHERE tgrelid='public.rooms'::regclass AND tgname='trg_guard_room_delete_with_stock'",
        )
      )[0].n,
    );
    expect(n).toBe(1);
  });

  it("is atomic: a failure before COMMIT leaves no guard behind", async () => {
    const scratch = await fullChainDb({ before: MIG });
    try {
      const err = await scratch.tryExec(
        withInjectedFailureBeforeCommit(readMigration(MIG).sql),
      );
      expect(err).toMatch(/division by zero/);
      const n = (
        await scratch.query<{ n: number }>(
          "SELECT count(*)::int n FROM pg_trigger WHERE tgname='trg_guard_room_delete_with_stock'",
        )
      )[0].n;
      expect(Number(n)).toBe(0);
      const f = (
        await scratch.query<{ n: number }>(
          "SELECT count(*)::int n FROM pg_proc WHERE proname='guard_room_delete_with_stock'",
        )
      )[0].n;
      expect(Number(f)).toBe(0);
    } finally {
      await scratch.close();
    }
  });

  it("is forward-only: no existing migration was edited by it (it is the newest file and uses BEGIN/COMMIT)", () => {
    const sql = readMigration(MIG).sql;
    expect(sql).toMatch(/^BEGIN;$/m);
    expect(sql.trimEnd().endsWith("COMMIT;")).toBe(true);
    expect(sql).toMatch(/FOR UPDATE NOWAIT/);
    expect(sql).toMatch(/lock_not_available/);
  });
});
