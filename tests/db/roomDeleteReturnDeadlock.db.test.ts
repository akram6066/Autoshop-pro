/**
 * 20261201140000_room_delete_guard_prelock_return_rows.sql
 *
 * guard_room_delete_with_stock now also takes, WITHOUT waiting, the sale_items and
 * products rows its delete's own foreign-key actions would otherwise wait for, so a
 * room delete can no longer deadlock with process_customer_return.
 *
 * Runs on the FULL chain (PGlite). LIMIT: PGlite has ONE connection, so this file
 * proves the definition and that nothing changes when nobody else is working
 * (outcomes, messages, SQLSTATEs, stock and ledger consistency, idempotent return
 * replay). The deadlock itself and its removal were reproduced and measured on a
 * real PostgreSQL 17.6 server with one session per actor, by a throwaway script
 * kept outside the repo (it needs `pg` / `embedded-postgres`, which this project
 * does not depend on): both deadlock shapes, the controls, delete-first ordering,
 * the lock-mode matrix, and the replay of a return after a refused delete.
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

const MIG = "20261201140000_room_delete_guard_prelock_return_rows.sql";

const OWNER = ID(9801);
const SHOP = ID(9810);
const HOME = ID(9820);
const BUSY_MSG =
  /^This location is busy with another stock update\. Wait a moment and try again\.$/;
const STOCK_MSG =
  /^Cannot delete this location: it still holds (\d+) unit\(s\) of stock\./;

let db: TestDb;
let uc = 98000;
const nid = () => ID(uc++);

async function admin<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  await db.asAdmin();
  return db.query<T>(sql, params);
}
const mkRoom = async () => {
  const id = nid();
  await admin(
    "INSERT INTO public.rooms (id, shop_id, name) VALUES ($1,$2,$3)",
    [id, SHOP, "R-" + id.slice(-6)],
  );
  return id;
};
const mkProduct = async (room: string, qty = 0) => {
  const id = nid();
  await admin(
    "INSERT INTO public.products (id, shop_id, room_id, name, sku, category, quantity) VALUES ($1,$2,$3,'P','SKU-'||$4,'Tyres',$5)",
    [id, SHOP, room, id.slice(-8), qty],
  );
  return id;
};
/** a sale with one line of `product`, sold FROM `room` (sale_items.room_id) */
const mkSale = async (product: string, room: string | null, qty = 5) => {
  const sale = nid(),
    item = nid();
  await admin(
    "INSERT INTO public.sales (id, shop_id, total_amount, payment_method) VALUES ($1,$2,10,'cash')",
    [sale, SHOP],
  );
  await admin(
    "INSERT INTO public.sale_items (id, sale_id, product_id, quantity, unit_price, room_id) VALUES ($1,$2,$3,$4,2,$5)",
    [item, sale, product, qty, room],
  );
  return { sale, item };
};
const ownerDelete = (room: string) =>
  runAs<{ id: string }>(
    db,
    "authenticated",
    OWNER,
    "DELETE FROM public.rooms WHERE id = $1 RETURNING id",
    [room],
  );
const roomExists = async (room: string) =>
  (await admin("SELECT 1 FROM public.rooms WHERE id=$1", [room])).length === 1;
const stock = async (product: string) =>
  (
    await admin<{ t: number; l: number }>(
      `SELECT (SELECT quantity FROM public.products WHERE id=$1)::int t,
          (SELECT COALESCE(sum(quantity),0) FROM public.inventory_levels WHERE product_id=$1 AND variant_id IS NULL)::int l`,
      [product],
    )
  )[0];

beforeAll(async () => {
  db = await fullChainDb({ before: MIG });
  await seedUsers(db, [[OWNER, "o@t.test"]]);
  await db.exec(`
    INSERT INTO public.shops (id,name) VALUES ('${SHOP}','S');
    INSERT INTO public.shop_members (shop_id,user_id,role) VALUES ('${SHOP}','${OWNER}','owner');
    INSERT INTO public.rooms (id,shop_id,name) VALUES ('${HOME}','${SHOP}','Home');`);
  await db.exec(
    "ALTER TABLE public.rooms DISABLE TRIGGER trg_check_room_limit",
  );
  await db.exec(readMigration(MIG).sql);
}, 300_000);
afterAll(async () => db?.close());

describe("definition", () => {
  it("carries both pre-locks, NOWAIT, with the measured lock modes, AFTER the stock check", async () => {
    const src = (
      await admin<{ s: string }>(
        "SELECT prosrc s FROM pg_proc WHERE proname='guard_room_delete_with_stock'",
      )
    )[0].s;
    expect(src).toContain(
      "FROM public.sale_items si WHERE si.room_id = OLD.id ORDER BY si.id FOR NO KEY UPDATE NOWAIT",
    );
    expect(src).toContain(
      "FROM public.products   pr WHERE pr.room_id = OLD.id ORDER BY pr.id FOR KEY SHARE     NOWAIT",
    );
    expect(src).toContain("FOR UPDATE NOWAIT"); // the level-row lock is still there
    expect(src.indexOf("v_units > 0")).toBeGreaterThan(0);
    expect(src.indexOf("FOR NO KEY UPDATE NOWAIT")).toBeGreaterThan(
      src.indexOf("IF v_units > 0"),
    );
    expect(src.indexOf("NOT EXISTS (SELECT 1 FROM public.shops")).toBeLessThan(
      src.indexOf("FOR UPDATE NOWAIT"),
    ); // shop-cascade step-aside is still first
    expect(src).not.toMatch(/FOR UPDATE\s*;/); // never a waiting lock
  });

  it("is still SECURITY DEFINER with a pinned search_path, not executable by any API role, one trigger", async () => {
    const f = (
      await admin<{ prosecdef: boolean; proconfig: string[] }>(
        "SELECT prosecdef, proconfig FROM pg_proc WHERE proname='guard_room_delete_with_stock'",
      )
    )[0];
    expect(f.prosecdef).toBe(true);
    expect(f.proconfig).toContain("search_path=public, pg_temp");
    for (const role of ["anon", "authenticated", "service_role"]) {
      const r = await admin<{ ok: boolean }>(
        "SELECT has_function_privilege($1, 'public.guard_room_delete_with_stock()', 'EXECUTE') ok",
        [role],
      );
      expect(r[0].ok).toBe(false);
    }
    expect(
      Number(
        (
          await admin<{ n: number }>(
            "SELECT count(*)::int n FROM pg_trigger WHERE tgname='trg_guard_room_delete_with_stock' AND tgrelid='public.rooms'::regclass",
          )
        )[0].n,
      ),
    ).toBe(1);
  });

  it("the migration is atomic (a failure before COMMIT keeps the previous guard)", async () => {
    const fresh = await fullChainDb({ before: MIG });
    try {
      await expect(
        fresh.exec(withInjectedFailureBeforeCommit(readMigration(MIG).sql)),
      ).rejects.toThrow();
      const src = (
        await fresh.query<{ s: string }>(
          "SELECT prosrc s FROM pg_proc WHERE proname='guard_room_delete_with_stock'",
        )
      )[0].s;
      expect(src).not.toContain("FOR NO KEY UPDATE NOWAIT");
      expect(src).toContain("FOR UPDATE NOWAIT");
    } finally {
      await fresh.close();
    }
  });
});

describe("with nobody else working, behaviour is unchanged", () => {
  it("(scenario A shape) an empty room that sale lines were sold from deletes; the lines keep their data, room_id becomes NULL", async () => {
    const room = await mkRoom();
    const p = await mkProduct(HOME, 10);
    const { item } = await mkSale(p, room);
    const r = await ownerDelete(room);
    expect(r.error).toBeUndefined();
    expect(await roomExists(room)).toBe(false);
    const si = (
      await admin<{
        room_id: string | null;
        quantity: number;
        unit_price: string;
      }>(
        "SELECT room_id, quantity, unit_price FROM public.sale_items WHERE id=$1",
        [item],
      )
    )[0];
    expect(si).toMatchObject({ room_id: null, quantity: 5 });
    expect(await stock(p)).toEqual({ t: 10, l: 10 });
  });

  it("(scenario B shape) a product's home room is still refused by the foreign key (RESTRICT), nothing changes", async () => {
    const room = await mkRoom();
    const p = await mkProduct(room, 0);
    const r = await ownerDelete(room);
    expect(r.code).toBe("23503"); // foreign_key_violation, as before the migration
    expect(r.error).toMatch(/products_room_id_fkey/);
    expect(await roomExists(room)).toBe(true);
    expect(
      (
        await admin<{ room_id: string }>(
          "SELECT room_id FROM public.products WHERE id=$1",
          [p],
        )
      )[0].room_id,
    ).toBe(room);
  });

  it("a room that still holds stock keeps the clear stock refusal (not 'busy'), even with sale lines pointing at it", async () => {
    const room = await mkRoom();
    const p = await mkProduct(HOME, 4);
    await mkSale(p, room);
    await db.asAdmin();
    await db.exec("BEGIN");
    await db.query("SELECT set_config('app.skip_level_sync','on',true)");
    await db.query(
      "INSERT INTO public.inventory_levels (shop_id, room_id, product_id, quantity) VALUES ($1,$2,$3,3)",
      [SHOP, room, p],
    );
    await db.query(
      "UPDATE public.products SET quantity = quantity + 3 WHERE id = $1",
      [p],
    );
    await db.exec("COMMIT");
    const r = await ownerDelete(room);
    expect(r.code).toBe("23001");
    expect(r.error).toMatch(STOCK_MSG);
    expect(r.error).not.toMatch(BUSY_MSG);
    expect(await roomExists(room)).toBe(true);
    expect(await stock(p)).toEqual({ t: 7, l: 7 });
  });

  it("an unrelated empty room deletes (control)", async () => {
    const room = await mkRoom();
    expect((await ownerDelete(room)).error).toBeUndefined();
    expect(await roomExists(room)).toBe(false);
  });

  it("the shop's own cascade still steps aside (a shop with sale lines in its rooms is still deletable)", async () => {
    const shop = nid(),
      room = nid(),
      p = nid(),
      sale = nid();
    await admin("INSERT INTO public.shops (id,name) VALUES ($1,'Gone')", [
      shop,
    ]);
    await admin(
      "INSERT INTO public.rooms (id,shop_id,name) VALUES ($1,$2,'x')",
      [room, shop],
    );
    await admin(
      "INSERT INTO public.products (id,shop_id,room_id,name,sku,category,quantity) VALUES ($1,$2,$3,'P','G1','T',0)",
      [p, shop, room],
    );
    await admin(
      "INSERT INTO public.sales (id,shop_id,total_amount,payment_method) VALUES ($1,$2,1,'cash')",
      [sale, shop],
    );
    await admin(
      "INSERT INTO public.sale_items (sale_id,product_id,quantity,unit_price,room_id) VALUES ($1,$2,1,1,$3)",
      [sale, p, room],
    );
    await db.asAdmin();
    await db.exec(
      `DELETE FROM public.sales WHERE shop_id='${shop}'; DELETE FROM public.products WHERE shop_id='${shop}'`,
    );
    await db.exec(`DELETE FROM public.shops WHERE id='${shop}'`);
    expect(
      (await admin("SELECT 1 FROM public.rooms WHERE id=$1", [room])).length,
    ).toBe(0);
  });
});

describe("returns: stock, ledger and idempotency are untouched", () => {
  const payload = (o: Record<string, unknown>) => JSON.stringify(o);

  it("a return is applied exactly once; replaying it returns the same id and changes nothing; the ledger stays immutable", async () => {
    const room = await mkRoom();
    const p = await mkProduct(HOME, 10);
    const { sale, item } = await mkSale(p, room, 5);
    const rid = nid();
    const body = payload({
      id: rid,
      shop_id: SHOP,
      sale_id: sale,
      sale_item_id: item,
      product_id: p,
      quantity: 2,
      room_id: HOME,
    });
    const call = () =>
      runAs<{ id: string }>(
        db,
        "authenticated",
        OWNER,
        "SELECT public.process_customer_return($1::jsonb) AS id",
        [body],
      );

    const first = await call();
    expect(first.error).toBeUndefined();
    expect(first.rows![0].id).toBe(rid);
    const after1 = {
      stock: await stock(p),
      rq: (
        await admin<{ r: number }>(
          "SELECT returned_quantity r FROM public.sale_items WHERE id=$1",
          [item],
        )
      )[0].r,
    };
    expect(after1.stock).toEqual({ t: 12, l: 12 });
    expect(after1.rq).toBe(2);

    const replay = await call(); // exactly what an aborted-and-retried return does
    expect(replay.error).toBeUndefined();
    expect(replay.rows![0].id).toBe(rid);
    expect(await stock(p)).toEqual({ t: 12, l: 12 });
    expect(
      (
        await admin<{ r: number }>(
          "SELECT returned_quantity r FROM public.sale_items WHERE id=$1",
          [item],
        )
      )[0].r,
    ).toBe(2);
    expect(
      Number(
        (
          await admin<{ n: number }>(
            "SELECT count(*)::int n FROM public.customer_returns WHERE id=$1",
            [rid],
          )
        )[0].n,
      ),
    ).toBe(1);
    expect(
      Number(
        (
          await admin<{ n: number }>(
            "SELECT count(*)::int n FROM public.inventory_movements WHERE reference_id=$1 AND movement_type='RETURN'",
            [rid],
          )
        )[0].n,
      ),
    ).toBe(1);

    await db.asAdmin();
    expect(
      await db.tryExec(
        `DELETE FROM public.inventory_movements WHERE reference_id='${rid}'`,
      ),
    ).toMatch(/immutable/);
  });

  it("a return into the room, then the room delete: refused by the stock rule, nothing lost (the 'busy' retry ends here)", async () => {
    const room = await mkRoom();
    const p = await mkProduct(HOME, 10);
    const { sale, item } = await mkSale(p, room, 5);
    const rid = nid();
    const ret = await runAs<{ id: string }>(
      db,
      "authenticated",
      OWNER,
      "SELECT public.process_customer_return($1::jsonb) AS id",
      [
        payload({
          id: rid,
          shop_id: SHOP,
          sale_id: sale,
          sale_item_id: item,
          product_id: p,
          quantity: 1,
          room_id: room,
        }),
      ],
    );
    expect(ret.error).toBeUndefined();
    const del = await ownerDelete(room);
    expect(del.code).toBe("23001");
    expect(del.error).toMatch(/still holds 1 unit\(s\)/);
    expect(await roomExists(room)).toBe(true);
    expect(await stock(p)).toEqual({ t: 11, l: 11 });
  });
});
