/**
 * 20261201120000_atomic_admin_shop_delete.sql
 *
 * public.admin_permanently_delete_shop(shop, admin): one atomic, service_role-only
 * RPC replacing the admin console's 13 separate DELETE calls.
 *
 * Runs on the FULL migration chain (PGlite). First it reproduces the defect with
 * the OLD 13-call sequence on the chain just BEFORE the migration (half-deleted
 * shop), then exercises the RPC after it.
 *
 * LIMIT: PGlite has ONE connection. Nothing here proves concurrency. The
 * concurrent cases (two deletes, restore vs delete in both orders, insert vs
 * delete in both orders, a real record_sale vs delete in both orders, six
 * parallel deletes, a backend killed before COMMIT) were run on a real
 * PostgreSQL 17.6 server with one session per actor, by a throwaway script kept
 * outside the repo (it needs the `pg` and `embedded-postgres` packages, which
 * this project does not depend on). They are NOT part of `npm run test:db`.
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

const MIG = "20261201120000_atomic_admin_shop_delete.sql";
const MIG2 = "20261201130000_cross_shop_probe_sale_item_and_room_products.sql";

const ADMIN = ID(9901);
const OWNER = ID(9902); // owner of A and B, NOT a platform admin
const STAFF = ID(9903); // staff of A only
const OTHER = ID(9904); // owner of B only

let db: TestDb;
let sn = 100;
const nid = () => ID(9000000 + sn++);

async function admin<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  await db.asAdmin();
  return db.query<T>(sql, params);
}
const rpc = (
  shop: string,
  who: string | null = ADMIN,
  role: "service_role" | "authenticated" | "anon" = "service_role",
) =>
  runAs<{ r: Record<string, unknown> }>(
    db,
    role,
    null,
    "SELECT public.admin_permanently_delete_shop($1, $2) AS r",
    [shop, who],
  );

interface Fx {
  shop: string;
  owner: string;
  staff: string | null;
  rooms: string[];
  products: string[];
  variant: string;
  customer: string;
  sale: string;
  saleItem: string;
  po: string;
  transfer: string;
  legacyTransfer: string;
  ids: string[];
}

/** a shop with the full spread of history: ledger, stock, sales, returns, transfers, POs ... */
async function mkShop(opts: {
  history: boolean;
  staff?: boolean;
  members?: Array<[string, string]>;
}): Promise<Fx> {
  const shop = nid();
  const r1 = nid(),
    r2 = nid();
  await db.asAdmin();
  await db.exec(
    "ALTER TABLE public.rooms DISABLE TRIGGER trg_check_room_limit",
  );
  await db.query("INSERT INTO public.shops (id, name) VALUES ($1, $2)", [
    shop,
    "S-" + shop.slice(-6),
  ]);
  const members = opts.members ?? [
    [OWNER, "owner"],
    ...(opts.staff ? [[STAFF, "staff"] as [string, string]] : []),
  ];
  for (const [u, role] of members) {
    await db.query(
      "INSERT INTO public.shop_members (shop_id, user_id, role) VALUES ($1,$2,$3)",
      [shop, u, role],
    );
  }
  await db.query(
    "INSERT INTO public.rooms (id, shop_id, name) VALUES ($1,$3,'Main'),($2,$3,'Back')",
    [r1, r2, shop],
  );
  const fx: Fx = {
    shop,
    owner: OWNER,
    staff: opts.staff ? STAFF : null,
    rooms: [r1, r2],
    products: [],
    variant: "",
    customer: "",
    sale: "",
    saleItem: "",
    po: "",
    transfer: "",
    legacyTransfer: "",
    ids: [shop, r1, r2],
  };
  if (!opts.history) return fx;

  const p1 = nid(),
    p2 = nid(),
    v = nid(),
    c = nid(),
    s = nid(),
    si = nid(),
    po = nid(),
    t = nid(),
    lt = nid();
  await db.query(
    `INSERT INTO public.products (id, shop_id, room_id, name, sku, category, quantity) VALUES
       ($1,$3,$4,'Tyre','T-'||$5,'Tyres',10),($2,$3,$4,'Rim','R-'||$5,'Rims',0)`,
    [p1, p2, shop, r1, shop.slice(-6)],
  );
  await db.query(
    "INSERT INTO public.product_variants (id, product_id, size, quantity) VALUES ($1,$2,'205/55',0)",
    [v, p2],
  );
  await db.query(
    `INSERT INTO public.inventory_movements (shop_id, product_id, variant_id, movement_type, quantity, quantity_before, quantity_after, to_location_id, reason)
       VALUES ($1,$2,NULL,'RESTOCK',5,5,10,$3,'restock'),($1,$4,$5,'RESTOCK',3,0,3,$6,'restock'),($1,$2,NULL,'TRANSFER_OUT',-2,10,8,$3,'move')`,
    [shop, p1, r1, p2, v, r2],
  );
  await db.query(
    "INSERT INTO public.stock_movements (shop_id, product_id, type, delta, snapshot_qty, device_id, reason) VALUES ($1,$2,'IN',5,10,'d','restock')",
    [shop, p1],
  );
  await db.query(
    "INSERT INTO public.customers (id, shop_id, name) VALUES ($1,$2,'Cu')",
    [c, shop],
  );
  await db.query(
    "INSERT INTO public.sales (id, shop_id, total_amount, payment_method, customer_id) VALUES ($1,$2,100,'cash',$3)",
    [s, shop, c],
  );
  await db.query(
    "INSERT INTO public.sale_items (id, sale_id, product_id, quantity, unit_price) VALUES ($1,$2,$3,1,100)",
    [si, s, p1],
  );
  await db.query(
    "INSERT INTO public.customer_payments (shop_id, customer_id, amount) VALUES ($1,$2,5)",
    [shop, c],
  );
  await db.query(
    "INSERT INTO public.customer_returns (shop_id, customer_id, sale_id, sale_item_id, product_id, quantity) VALUES ($1,$2,$3,$4,$5,1)",
    [shop, c, s, si, p1],
  );
  await db.query(
    "INSERT INTO public.purchase_orders (id, shop_id, supplier_name) VALUES ($1,$2,'Sup')",
    [po, shop],
  );
  await db.query(
    "INSERT INTO public.po_items (po_id, product_id, qty_expected) VALUES ($1,$2,4)",
    [po, p1],
  );
  // same-shop (room to room) transfer record + legacy transfers row (both sides this shop)
  await db.query(
    "INSERT INTO public.stock_transfers (id, from_shop_id, to_shop_id, from_room_id, to_room_id, user_id, reason) VALUES ($1,$2,$2,$3,$4,$5,'x')",
    [t, shop, r1, r2, OWNER],
  );
  await db.query(
    "INSERT INTO public.stock_transfer_items (transfer_id, product_id, dest_product_id, quantity) VALUES ($1,$2,$2,1)",
    [t, p1],
  );
  await db.query(
    "INSERT INTO public.transfers (id, source_shop_id, dest_shop_id, created_by) VALUES ($1,$2,$2,$3)",
    [lt, shop, OWNER],
  );
  await db.query(
    "INSERT INTO public.transfer_items (transfer_id, product_id, quantity) VALUES ($1,$2,1)",
    [lt, p1],
  );
  await db.query(
    "INSERT INTO public.shop_invites (shop_id, email) VALUES ($1,'inv@t.test')",
    [shop],
  );
  await db.query(
    "INSERT INTO public.shop_notifications (shop_id, title, message) VALUES ($1,'n','m')",
    [shop],
  );
  await db.query(
    "INSERT INTO public.sync_queue (shop_id, table_name, operation, payload) VALUES ($1,'products','INSERT','{}')",
    [shop],
  );
  Object.assign(fx, {
    products: [p1, p2],
    variant: v,
    customer: c,
    sale: s,
    saleItem: si,
    po,
    transfer: t,
    legacyTransfer: lt,
  });
  fx.ids.push(p1, p2, v, c, s, si, po, t, lt);
  return fx;
}
const trash = (shop: string) =>
  admin("UPDATE public.shops SET deleted_at = now() WHERE id = $1", [shop]);

/** per-table md5 of everything one shop owns (profiles excluded: rerouted on purpose) */
const OWNED: Array<[string, string]> = [
  ["shops", "id = $1"],
  ["rooms", "shop_id = $1"],
  ["products", "shop_id = $1"],
  ["customers", "shop_id = $1"],
  ["sales", "shop_id = $1"],
  ["purchase_orders", "shop_id = $1"],
  ["inventory_levels", "shop_id = $1"],
  ["inventory_movements", "shop_id = $1"],
  ["stock_movements", "shop_id = $1"],
  ["customer_payments", "shop_id = $1"],
  ["customer_returns", "shop_id = $1"],
  ["shop_members", "shop_id = $1"],
  ["shop_invites", "shop_id = $1"],
  ["shop_notifications", "shop_id = $1"],
  ["sync_queue", "shop_id = $1"],
  ["audit_logs", "shop_id = $1"],
  [
    "product_variants",
    "product_id IN (SELECT id FROM public.products WHERE shop_id = $1)",
  ],
  ["sale_items", "sale_id IN (SELECT id FROM public.sales WHERE shop_id = $1)"],
  [
    "po_items",
    "po_id IN (SELECT id FROM public.purchase_orders WHERE shop_id = $1)",
  ],
  ["stock_transfers", "from_shop_id = $1 OR to_shop_id = $1"],
  [
    "stock_transfer_items",
    "transfer_id IN (SELECT id FROM public.stock_transfers WHERE from_shop_id = $1 OR to_shop_id = $1)",
  ],
  ["transfers", "source_shop_id = $1 OR dest_shop_id = $1"],
  [
    "transfer_items",
    "transfer_id IN (SELECT id FROM public.transfers WHERE source_shop_id = $1 OR dest_shop_id = $1)",
  ],
];
async function snap(shop: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [t, pred] of OWNED) {
    const r = await admin<{ h: string; n: number }>(
      `SELECT md5(COALESCE(jsonb_agg(to_jsonb(x) ORDER BY to_jsonb(x)::text)::text, '')) h, count(*)::int n FROM public.${t} x WHERE ${pred}`,
      [shop],
    );
    out[t] = `${r[0].n}:${r[0].h}`;
  }
  return out;
}
const rowsOwned = async (shop: string) => {
  const s = await snap(shop);
  return Object.entries(s)
    .filter(([, v]) => !v.startsWith("0:"))
    .map(([k]) => k);
};
/** catalog-driven: how many public rows hold any of these ids in ANY uuid column */
async function sweep(
  ids: string[],
): Promise<Array<{ t: string; c: string; n: number }>> {
  const cols = await admin<{ t: string; c: string }>(
    `SELECT c.relname t, a.attname c FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
        AND a.atttypid = 'uuid'::regtype`,
  );
  const hits: Array<{ t: string; c: string; n: number }> = [];
  for (const { t, c } of cols) {
    const n = Number(
      (
        await admin<{ n: number }>(
          `SELECT count(*)::int n FROM public.${t} WHERE ${c} = ANY($1::uuid[])`,
          [ids],
        )
      )[0].n,
    );
    if (n > 0) hits.push({ t, c, n });
  }
  return hits;
}
const exists = async (shop: string) =>
  (await admin("SELECT 1 FROM public.shops WHERE id = $1", [shop])).length ===
  1;

let B: Fx; // bystander shop, with history, never touched
let B_before: Record<string, string>;
const before: Record<string, unknown> = {};

beforeAll(async () => {
  db = await fullChainDb({ before: MIG });
  await seedUsers(db, [
    [ADMIN, "admin@t.test"],
    [OWNER, "o@t.test"],
    [STAFF, "s@t.test"],
    [OTHER, "x@t.test"],
  ]);
  await admin("UPDATE public.profiles SET is_admin = true WHERE id = $1", [
    ADMIN,
  ]);

  // ── BEFORE: the defect on the real chain, using the OLD 13-call sequence ──
  const runOld = async (old: Fx) => {
    await admin("UPDATE public.profiles SET shop_id = $1 WHERE id IN ($2,$3)", [
      old.shop,
      OWNER,
      STAFF,
    ]);
    await trash(old.shop);
    const results: Record<string, string> = {};
    for (const t of [
      "audit_logs",
      "shop_invites",
      "customer_payments",
      "customers",
      "sales",
      "stock_movements",
      "products",
      "purchase_orders",
      "sync_queue",
      "rooms",
      "categories",
      "shop_members",
    ]) {
      try {
        await db.exec(`DELETE FROM public.${t} WHERE shop_id = '${old.shop}'`);
        results[t] = "ok";
      } catch (e) {
        results[t] = (e as Error).message;
      }
    }
    try {
      await db.exec(`DELETE FROM public.shops WHERE id = '${old.shop}'`);
      results.shops = "ok";
    } catch (e) {
      results.shops = (e as Error).message;
    }
    return {
      results,
      shopLeft: await exists(old.shop),
      owned: await rowsOwned(old.shop),
      fx: old,
    };
  };
  // (1) with a legacy transfers row: products cannot even be deleted (transfer_items -> products RESTRICT)
  before.withLegacy = await runOld(
    await mkShop({ history: true, staff: true }),
  );
  // (2) without it: every child delete passes, then the ledger trigger refuses the shop delete
  const plain = await mkShop({ history: true, staff: true });
  await admin("DELETE FROM public.transfers WHERE id = $1", [
    plain.legacyTransfer,
  ]);
  before.plain = await runOld(plain);

  await db.exec(readMigration(MIG).sql);

  // gap in the FIRST definition: another shop's return that points only at this shop's sale item
  const gA = await mkShop({ history: true });
  const gB = await mkShop({ history: true });
  const gRet = nid();
  await admin(
    "INSERT INTO public.customer_returns (id, shop_id, sale_item_id, quantity) VALUES ($1,$2,$3,1)",
    [gRet, gB.shop, gA.saleItem],
  );
  await trash(gA.shop);
  const gr = await rpc(gA.shop);
  before.gap = {
    error: gr.error,
    status: (gr.rows?.[0]?.r as { status?: string } | undefined)?.status,
    saleItemAfter: (
      await admin<{ sale_item_id: string | null }>(
        "SELECT sale_item_id FROM public.customer_returns WHERE id=$1",
        [gRet],
      )
    )[0]?.sale_item_id,
  };

  await db.exec(readMigration(MIG2).sql);
}, 300_000);
afterAll(async () => db?.close());

describe("before the migration (the defect is real)", () => {
  type Old = {
    results: Record<string, string>;
    shopLeft: boolean;
    owned: string[];
    fx: Fx;
  };
  it("old sequence, shop with ledger history: ends HALF-DELETED (products, rooms and members gone, ledger + shop left)", () => {
    const o = before.plain as Old;
    expect(o.results.categories).toMatch(/column "shop_id" does not exist/);
    expect(o.results.shops).toMatch(/inventory_movements is immutable/);
    expect(o.shopLeft).toBe(true);
    expect(o.owned).toEqual(
      expect.arrayContaining([
        "shops",
        "inventory_movements",
        "customer_returns",
        "audit_logs",
      ]),
    );
    expect(o.owned).not.toContain("products");
    expect(o.owned).not.toContain("shop_members");
  });
  it("old sequence, shop with a legacy transfers row: products cannot be deleted at all", () => {
    const o = before.withLegacy as Old;
    expect(o.results.products).toMatch(/transfer_items/);
    expect(o.shopLeft).toBe(true);
  });
});

describe("before 20261201130000 (the cross-shop gap was real)", () => {
  it("another shop's return pointing only at this shop's sale item was silently NULLed", () => {
    const g = before.gap as {
      error?: string;
      status?: string;
      saleItemAfter: string | null;
    };
    expect(g.error).toBeUndefined();
    expect(g.status).toBe("deleted");
    expect(g.saleItemAfter).toBeNull(); // the other shop's row was modified
  });
});

describe("authorization and preconditions", () => {
  let T: Fx;
  beforeAll(async () => {
    B = await mkShop({
      history: true,
      staff: true,
      members: [
        [OWNER, "owner"],
        [OTHER, "owner"],
      ],
    });
    B_before = await snap(B.shop);
    T = await mkShop({ history: false });
  });

  it("EXECUTE is service_role only (PUBLIC, anon, authenticated refused)", async () => {
    const p = (
      await admin<Record<string, boolean>>(
        `SELECT has_function_privilege('anon', to_regprocedure(f)::oid, 'EXECUTE') anon, has_function_privilege('authenticated', to_regprocedure(f)::oid, 'EXECUTE') authed,
              has_function_privilege('service_role', to_regprocedure(f)::oid, 'EXECUTE') svc,
              (SELECT bool_or(a.grantee = 0) FROM aclexplode(COALESCE((SELECT proacl FROM pg_proc WHERE oid = to_regprocedure(f)::oid), ARRAY[]::aclitem[])) a) pub
         FROM (SELECT 'public.admin_permanently_delete_shop(uuid, uuid)'::text f) q`,
      )
    )[0];
    expect(p).toMatchObject({ anon: false, authed: false, svc: true });
    expect(p.pub).not.toBe(true);
    for (const role of ["anon", "authenticated"] as const) {
      const r = await rpc(T.shop, ADMIN, role);
      expect(r.error).toMatch(/permission denied for function/i);
    }
  });

  it("is SECURITY DEFINER with a pinned search_path", async () => {
    const f = (
      await admin<{ prosecdef: boolean; proconfig: string[] }>(
        "SELECT prosecdef, proconfig FROM pg_proc WHERE proname = 'admin_permanently_delete_shop'",
      )
    )[0];
    expect(f.prosecdef).toBe(true);
    expect(f.proconfig).toContain("search_path=public, pg_temp");
  });

  it.each([
    ["a shop owner who is not a platform admin", () => OWNER],
    ["staff", () => STAFF],
    ["an unknown user id", () => ID(1)],
    ["no admin id", () => null],
  ])("%s is refused with 42501 and nothing changes", async (_n, who) => {
    await trash(T.shop);
    const r = await rpc(T.shop, who());
    expect(r.code).toBe("42501");
    expect(r.error).toMatch(/Only a platform admin/);
    expect(await exists(T.shop)).toBe(true);
    await admin("UPDATE public.shops SET deleted_at = NULL WHERE id = $1", [
      T.shop,
    ]);
  });

  it("a shop that is not in the trash is refused (55000) with an actionable message", async () => {
    const r = await rpc(T.shop);
    expect(r.code).toBe("55000");
    expect(r.error).toMatch(/not in the trash\. Move it to the trash first/);
    expect(await exists(T.shop)).toBe(true);
  });

  it("a shop id that never existed is P0002 (not a silent success)", async () => {
    const r = await rpc(ID(424242));
    expect(r.code).toBe("P0002");
    expect(r.error).toMatch(/was not found/);
  });
});

describe("shop with no history", () => {
  it("is deleted completely, reports counts, records one admin_logs row, leaves the bystander untouched", async () => {
    const T = await mkShop({ history: false, staff: true });
    await admin("UPDATE public.profiles SET shop_id = $1 WHERE id = $2", [
      T.shop,
      STAFF,
    ]);
    await trash(T.shop);
    const r = await rpc(T.shop);
    expect(r.error).toBeUndefined();
    const j = r.rows![0].r as {
      status: string;
      counts: Record<string, number>;
    };
    expect(j.status).toBe("deleted");
    expect(j.counts).toMatchObject({
      rooms: 2,
      shop_members: 2,
      products: 0,
      inventory_movements: 0,
    });
    expect(await exists(T.shop)).toBe(false);
    expect(await sweep(T.ids)).toEqual([]);
    const log = await admin<{ n: number; uid: string }>(
      "SELECT count(*)::int n, min(user_id::text) uid FROM public.admin_logs WHERE details->>'action'='PERMANENT_DELETE_SHOP' AND details->>'shop_id' = $1",
      [T.shop],
    );
    expect(log[0].n).toBe(1);
    expect(log[0].uid).toBe(ADMIN);
    expect(await snap(B.shop)).toEqual(B_before);
  });
});

describe("shop with inventory, ledger history, sales, returns and transfers", () => {
  let H: Fx;
  it("deletes every row it owns (ledger included), nothing orphaned, bystander byte-identical", async () => {
    H = await mkShop({ history: true, staff: true });
    // the staff member's active shop is H; OWNER's active shop is H too but OWNER also belongs to B
    await admin("UPDATE public.profiles SET shop_id = $1 WHERE id IN ($2,$3)", [
      H.shop,
      OWNER,
      STAFF,
    ]);
    await trash(H.shop);
    const owned = await rowsOwned(H.shop);
    expect(owned).toEqual(
      expect.arrayContaining([
        "inventory_movements",
        "customer_returns",
        "stock_transfers",
        "transfers",
        "transfer_items",
        "audit_logs",
      ]),
    );
    const aud = Number(
      (
        await admin<{ n: number }>(
          "SELECT count(*)::int n FROM public.audit_logs WHERE shop_id=$1",
          [H.shop],
        )
      )[0].n,
    );
    expect(aud).toBeGreaterThan(0);

    const r = await rpc(H.shop);
    expect(r.error).toBeUndefined();
    const j = r.rows![0].r as {
      status: string;
      counts: Record<string, number>;
    };
    expect(j.status).toBe("deleted");
    expect(j.counts).toMatchObject({
      inventory_movements: 4,
      stock_movements: 1,
      products: 2,
      product_variants: 1,
      sales: 1,
      sale_items: 1,
      customer_returns: 1,
      customer_payments: 1,
      stock_transfers: 1,
      stock_transfer_items: 1,
      transfers: 1,
      transfer_items: 1,
      purchase_orders: 1,
      po_items: 1,
      shop_invites: 1,
      shop_notifications: 1,
      sync_queue: 1,
      rooms: 2,
      shop_members: 2,
    });
    expect(await exists(H.shop)).toBe(false);
    expect(await rowsOwned(H.shop)).toEqual([]);
    expect(await sweep(H.ids)).toEqual([]); // no uuid column anywhere still holds this shop's ids
    expect(await snap(B.shop)).toEqual(B_before); // cross-shop: not one byte of B changed
  });

  it("members' active-shop pointer moves to their next live shop, or NULL", async () => {
    const owner = (
      await admin<{ shop_id: string | null }>(
        "SELECT shop_id FROM public.profiles WHERE id=$1",
        [OWNER],
      )
    )[0];
    const staff = (
      await admin<{ shop_id: string | null }>(
        "SELECT shop_id FROM public.profiles WHERE id=$1",
        [STAFF],
      )
    )[0];
    // deterministic rule: the LOWEST-id live shop the user still belongs to (other fixture shops may qualify too)
    const lowest = (
      await admin<{ s: string }>(
        `SELECT min(sm.shop_id::text) s FROM public.shop_members sm JOIN public.shops sh ON sh.id = sm.shop_id
        WHERE sm.user_id = $1 AND sh.deleted_at IS NULL`,
        [OWNER],
      )
    )[0].s;
    expect(owner.shop_id).toBe(lowest);
    expect(owner.shop_id).not.toBe(H.shop);
    expect(lowest <= B.shop).toBe(true);
    expect(staff.shop_id).toBeNull();
  });

  it("the ledger immutability guard is armed again right after the call (flag is transaction-local)", async () => {
    const T = await mkShop({ history: true });
    await trash(T.shop);
    await db.asAdmin();
    await db.exec("BEGIN");
    try {
      await db.query("SELECT public.admin_permanently_delete_shop($1, $2)", [
        T.shop,
        ADMIN,
      ]);
      expect(
        (
          await db.query<{ v: string | null }>(
            "SELECT current_setting('app.allow_movement_mutation', true) v",
          )
        )[0].v,
      ).toBe("off");
      // same transaction: tampering with ANOTHER shop's ledger is still refused
      let err = "";
      await db.exec("SAVEPOINT s");
      try {
        await db.query(
          "DELETE FROM public.inventory_movements WHERE shop_id = $1",
          [B.shop],
        );
      } catch (e) {
        err = (e as Error).message;
        await db.exec("ROLLBACK TO s");
      }
      expect(err).toMatch(/inventory_movements is immutable/);
    } finally {
      await db.exec("ROLLBACK");
    }
    expect(await exists(T.shop)).toBe(true); // rolled back by the test itself
    // and on a fresh session the guard still refuses a plain DELETE
    const e2 = await db.tryExec(
      `DELETE FROM public.inventory_movements WHERE shop_id = '${B.shop}'`,
    );
    expect(e2).toMatch(/immutable/);
    expect(await snap(B.shop)).toEqual(B_before);
  });
});

describe("cross-shop references: refused, nothing changes", () => {
  async function expectRefused(shop: string, otherShop: string) {
    const aBefore = await snap(shop),
      bBefore = await snap(otherShop);
    const r = await rpc(shop);
    expect(r.code).toBe("23503");
    expect(r.error).toMatch(
      /other shop\(s\) still hold records that reference it/,
    );
    expect(r.error).toContain(otherShop);
    expect(r.error).toMatch(/Nothing was deleted\./);
    expect(await snap(shop)).toEqual(aBefore);
    expect(await snap(otherShop)).toEqual(bBefore);
  }

  it("a historic stock transfer between the two shops", async () => {
    const A = await mkShop({ history: true });
    const Bx = await mkShop({ history: true });
    const t = nid();
    await admin(
      "INSERT INTO public.stock_transfers (id, from_shop_id, to_shop_id, user_id, reason) VALUES ($1,$2,$3,$4,'x')",
      [t, A.shop, Bx.shop, OWNER],
    );
    await trash(A.shop);
    await expectRefused(A.shop, Bx.shop);
    // removing the shared record unblocks it
    await admin("DELETE FROM public.stock_transfers WHERE id = $1", [t]);
    expect((await rpc(A.shop)).error).toBeUndefined();
    expect(await exists(Bx.shop)).toBe(true);
  });

  it("another shop's LEDGER row that points at this shop's room (SET NULL damage the trigger would allow)", async () => {
    const A = await mkShop({ history: true });
    const Bx = await mkShop({ history: true });
    await admin(
      `INSERT INTO public.inventory_movements (shop_id, product_id, movement_type, quantity, quantity_before, quantity_after, from_location_id, to_location_id)
       VALUES ($1,$2,'TRANSFER_IN',2,0,2,$3,$4)`,
      [Bx.shop, Bx.products[0], A.rooms[0], Bx.rooms[0]],
    );
    await trash(A.shop);
    const ledgerBefore = await admin(
      "SELECT md5(jsonb_agg(to_jsonb(x) ORDER BY to_jsonb(x)::text)::text) h FROM public.inventory_movements x WHERE shop_id = $1",
      [Bx.shop],
    );
    await expectRefused(A.shop, Bx.shop);
    expect(
      await admin(
        "SELECT md5(jsonb_agg(to_jsonb(x) ORDER BY to_jsonb(x)::text)::text) h FROM public.inventory_movements x WHERE shop_id = $1",
        [Bx.shop],
      ),
    ).toEqual(ledgerBefore);
  });

  it("another shop's stock-transfer item that points at this shop's product, and a legacy transfers row", async () => {
    const A = await mkShop({ history: true });
    const Bx = await mkShop({ history: true });
    const lt = nid();
    await admin(
      "INSERT INTO public.transfers (id, source_shop_id, dest_shop_id, created_by) VALUES ($1,$2,$3,$4)",
      [lt, A.shop, Bx.shop, OWNER],
    );
    await trash(A.shop);
    await expectRefused(A.shop, Bx.shop);
    await admin("DELETE FROM public.transfers WHERE id = $1", [lt]);
    expect((await rpc(A.shop)).error).toBeUndefined();
  });

  it("a different shop's sale of this shop's product / customer", async () => {
    const A = await mkShop({ history: true });
    const Bx = await mkShop({ history: true });
    const s = nid();
    await admin(
      "INSERT INTO public.sales (id, shop_id, total_amount, payment_method, customer_id) VALUES ($1,$2,5,'cash',$3)",
      [s, Bx.shop, A.customer],
    );
    await trash(A.shop);
    await expectRefused(A.shop, Bx.shop);
  });
});

describe("cross-shop guard: sale_item and room-product references (20261201130000)", () => {
  const REFUSED = /other shop\(s\) still hold records that reference it/;

  it("another shop's return pointing ONLY at this shop's sale item is refused; its data is unchanged", async () => {
    const A = await mkShop({ history: true });
    const Bx = await mkShop({ history: true });
    const ret = nid();
    await admin(
      "INSERT INTO public.customer_returns (id, shop_id, sale_item_id, quantity) VALUES ($1,$2,$3,1)",
      [ret, Bx.shop, A.saleItem],
    );
    await trash(A.shop);
    const aBefore = await snap(A.shop),
      bBefore = await snap(Bx.shop);
    const r = await rpc(A.shop);
    expect(r.code).toBe("23503");
    expect(r.error).toMatch(REFUSED);
    expect(r.error).toContain(Bx.shop);
    expect(r.error).toMatch(/Nothing was deleted\./);
    expect(await snap(A.shop)).toEqual(aBefore);
    expect(await snap(Bx.shop)).toEqual(bBefore);
    expect(
      (
        await admin<{ sale_item_id: string }>(
          "SELECT sale_item_id FROM public.customer_returns WHERE id=$1",
          [ret],
        )
      )[0].sale_item_id,
    ).toBe(A.saleItem);
    // remove the cross reference: the same delete now works and B is still intact
    await admin("DELETE FROM public.customer_returns WHERE id=$1", [ret]);
    const bAfterRemoval = await snap(Bx.shop);
    expect((await rpc(A.shop)).error).toBeUndefined();
    expect(await snap(Bx.shop)).toEqual(bAfterRemoval);
    expect(await sweep(A.ids)).toEqual([]);
  });

  it("another shop's product whose room is one of this shop's rooms is refused with the actionable message (not a raw FK error)", async () => {
    const A = await mkShop({ history: true });
    const Bx = await mkShop({ history: true });
    const p = nid();
    await admin(
      "INSERT INTO public.products (id, shop_id, room_id, name, sku, category, quantity) VALUES ($1,$2,$3,'Alien','ALIEN-'||$4,'Tyres',0)",
      [p, Bx.shop, A.rooms[0], p.slice(-6)],
    );
    await trash(A.shop);
    const aBefore = await snap(A.shop),
      bBefore = await snap(Bx.shop);
    const r = await rpc(A.shop);
    expect(r.code).toBe("23503");
    expect(r.error).toMatch(REFUSED);
    expect(r.error).toContain(Bx.shop);
    expect(r.error).not.toMatch(/violates foreign key constraint/);
    expect(await snap(A.shop)).toEqual(aBefore);
    expect(await snap(Bx.shop)).toEqual(bBefore);
    // move that product to its own shop's room: the delete now works
    await admin("UPDATE public.products SET room_id = $1 WHERE id = $2", [
      Bx.rooms[0],
      p,
    ]);
    expect((await rpc(A.shop)).error).toBeUndefined();
    expect(
      (await admin("SELECT 1 FROM public.products WHERE id=$1", [p])).length,
    ).toBe(1);
  });

  it("a normal same-shop deletion (returns, sale items, products and rooms all inside the shop) still works", async () => {
    const A = await mkShop({ history: true, staff: true });
    await trash(A.shop);
    const r = await rpc(A.shop);
    expect(r.error).toBeUndefined();
    const j = r.rows![0].r as {
      status: string;
      counts: Record<string, number>;
    };
    expect(j.status).toBe("deleted");
    expect(j.counts).toMatchObject({
      customer_returns: 1,
      products: 2,
      rooms: 2,
      sale_items: 1,
    });
    expect(await rowsOwned(A.shop)).toEqual([]);
    expect(await sweep(A.ids)).toEqual([]);
  });

  it("the existing cross-shop rules are intact (a transfer between the two shops is still refused)", async () => {
    const A = await mkShop({ history: true });
    const Bx = await mkShop({ history: true });
    const t = nid();
    await admin(
      "INSERT INTO public.stock_transfers (id, from_shop_id, to_shop_id, user_id, reason) VALUES ($1,$2,$3,$4,'x')",
      [t, A.shop, Bx.shop, OWNER],
    );
    await trash(A.shop);
    const r = await rpc(A.shop);
    expect(r.code).toBe("23503");
    expect(r.error).toMatch(REFUSED);
  });

  it("the new definition carries both clauses; grants are unchanged", async () => {
    const f = (
      await admin<{ src: string }>(
        "SELECT prosrc src FROM pg_proc WHERE proname='admin_permanently_delete_shop'",
      )
    )[0].src;
    expect(f).toContain("cr.sale_item_id IN");
    expect(f).toContain(
      "pr.room_id IN (SELECT id FROM public.rooms WHERE shop_id = p_shop_id)",
    );
    const fn =
      "to_regprocedure('public.admin_permanently_delete_shop(uuid, uuid)')::oid";
    const p = (
      await admin<Record<string, boolean>>(
        `SELECT has_function_privilege('anon', ${fn}, 'EXECUTE') anon,
              has_function_privilege('authenticated', ${fn}, 'EXECUTE') authed,
              has_function_privilege('service_role', ${fn}, 'EXECUTE') svc`,
      )
    )[0];
    expect(p).toMatchObject({ anon: false, authed: false, svc: true });
  });

  it("the second migration is atomic too (a failure before COMMIT keeps the first definition)", async () => {
    const fresh = await fullChainDb({ before: MIG2 });
    try {
      await expect(
        fresh.exec(withInjectedFailureBeforeCommit(readMigration(MIG2).sql)),
      ).rejects.toThrow();
      const src = (
        await fresh.query<{ s: string }>(
          "SELECT prosrc s FROM pg_proc WHERE proname='admin_permanently_delete_shop'",
        )
      )[0].s;
      expect(src).not.toContain("cr.sale_item_id IN");
    } finally {
      await fresh.close();
    }
  });
});

describe("retries, replays and partial failure", () => {
  it("a repeat call after success is {status:'already_deleted'}, changes nothing", async () => {
    const T = await mkShop({ history: true });
    await trash(T.shop);
    expect((await rpc(T.shop)).error).toBeUndefined();
    const bSnap = await snap(B.shop);
    const again = await rpc(T.shop);
    expect(again.error).toBeUndefined();
    expect((again.rows![0].r as { status: string }).status).toBe(
      "already_deleted",
    );
    expect(await snap(B.shop)).toEqual(bSnap);
    const n = Number(
      (
        await admin<{ n: number }>(
          "SELECT count(*)::int n FROM public.admin_logs WHERE details->>'action'='PERMANENT_DELETE_SHOP' AND details->>'shop_id'=$1",
          [T.shop],
        )
      )[0].n,
    );
    expect(n).toBe(1); // no second log row
  });

  it("failure halfway: everything rolls back (profile reroute, ledger, children, log), then a retry succeeds", async () => {
    const T = await mkShop({ history: true, staff: true });
    await admin("UPDATE public.profiles SET shop_id = $1 WHERE id IN ($2,$3)", [
      T.shop,
      OWNER,
      STAFF,
    ]);
    await trash(T.shop);
    const snapBefore = await snap(T.shop);
    const bBefore = await snap(B.shop);
    // raise at the rooms delete: after reroute, transfers, levels, ledger, sales and products are already deleted
    await db.asAdmin();
    await db.exec(`CREATE FUNCTION public.zz_boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected failure' USING ERRCODE='XX001'; END $$;
                 CREATE TRIGGER zz_boom BEFORE DELETE ON public.rooms FOR EACH ROW EXECUTE FUNCTION public.zz_boom()`);
    const r = await rpc(T.shop);
    expect(r.error).toMatch(/injected failure/);
    expect(await snap(T.shop)).toEqual(snapBefore); // not one row of the shop changed
    expect(await snap(B.shop)).toEqual(bBefore);
    expect(
      (
        await admin<{ shop_id: string }>(
          "SELECT shop_id FROM public.profiles WHERE id=$1",
          [STAFF],
        )
      )[0].shop_id,
    ).toBe(T.shop); // reroute rolled back
    expect(
      Number(
        (
          await admin<{ n: number }>(
            "SELECT count(*)::int n FROM public.admin_logs WHERE details->>'shop_id'=$1",
            [T.shop],
          )
        )[0].n,
      ),
    ).toBe(0);
    expect(
      (
        await admin<{ v: string | null }>(
          "SELECT current_setting('app.allow_movement_mutation', true) v",
        )
      )[0].v ?? "off",
    ).not.toBe("on");
    // not a single ledger row was lost by the failed attempt, and the guard is still armed
    expect(
      await db.tryExec(
        `DELETE FROM public.inventory_movements WHERE shop_id='${T.shop}'`,
      ),
    ).toMatch(/immutable/);
    await db.asAdmin();
    await db.exec(
      "DROP TRIGGER zz_boom ON public.rooms; DROP FUNCTION public.zz_boom()",
    );
    const retry = await rpc(T.shop);
    expect(retry.error).toBeUndefined();
    expect(await rowsOwned(T.shop)).toEqual([]);
    expect(await sweep(T.ids)).toEqual([]);
  });

  it("recovers a shop the OLD workflow left half-deleted (the state production may already hold)", async () => {
    for (const key of ["plain", "withLegacy"] as const) {
      const old = (before[key] as { fx: Fx }).fx;
      expect(await exists(old.shop)).toBe(true);
      const r = await rpc(old.shop);
      expect(r.error).toBeUndefined();
      expect((r.rows![0].r as { status: string }).status).toBe("deleted");
      expect(await exists(old.shop)).toBe(false);
      expect(await rowsOwned(old.shop)).toEqual([]);
      expect(await sweep(old.ids)).toEqual([]);
      expect(await snap(B.shop)).toEqual(B_before);
    }
  });

  it("the migration itself is atomic (a failure before COMMIT leaves nothing behind)", async () => {
    const fresh = await fullChainDb({ before: MIG });
    try {
      await expect(
        fresh.exec(withInjectedFailureBeforeCommit(readMigration(MIG).sql)),
      ).rejects.toThrow();
      const n = (
        await fresh.query<{ n: number }>(
          "SELECT count(*)::int n FROM pg_proc WHERE proname='admin_permanently_delete_shop'",
        )
      )[0].n;
      expect(n).toBe(0);
    } finally {
      await fresh.close();
    }
  });
});

describe("completeness guard: a new shop-referencing table must be handled", () => {
  it("every foreign key into shops (and its entity tables) comes from a table the RPC knows", async () => {
    const handled = new Set([
      // deleted explicitly or by cascade from a table deleted explicitly
      "customer_payments",
      "customer_returns",
      "customers",
      "inventory_levels",
      "inventory_movements",
      "products",
      "purchase_orders",
      "rooms",
      "sales",
      "shop_invites",
      "shop_members",
      "shop_notifications",
      "stock_movements",
      "stock_transfers",
      "sync_queue",
      "transfers",
      "audit_logs",
      "product_variants",
      "sale_items",
      "po_items",
      "stock_transfer_items",
      "transfer_items",
      // preserved on purpose: SET NULL link survives the delete
      "admin_logs",
      "profiles",
      // the shops table itself (billing_owner_id etc.)
      "shops",
    ]);
    const fk = await admin<{ child: string; parent: string; act: string }>(
      `SELECT c.conrelid::regclass::text child, c.confrelid::regclass::text parent,
              CASE c.confdeltype WHEN 'c' THEN 'CASCADE' WHEN 'n' THEN 'SET NULL' WHEN 'r' THEN 'RESTRICT' ELSE 'NO ACTION' END act
         FROM pg_constraint c
        WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace
          AND c.confrelid::regclass::text IN ('shops','products','product_variants','rooms','sales','sale_items','customers','purchase_orders','stock_transfers','transfers')`,
    );
    const unknown = fk.filter(
      (f) => !handled.has(f.child.replace(/^public\./, "")),
    );
    expect(unknown).toEqual([]);
  });
});
