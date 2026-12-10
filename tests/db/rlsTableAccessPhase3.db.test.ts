/**
 * Database security phase 3 (20261126120000_rls_and_table_access_hardening.sql):
 * RLS, table / view grants and multi-tenant isolation, on the FULL migration
 * chain (tests/db/fullChain.ts; Supabase default privileges modelled).
 *
 * Structure
 *   1. beforeAll seeds two shops (A, B) with an owner and a staff member each,
 *      a platform administrator, an outsider with no shop, and one row of every
 *      important tenant table in each shop.
 *   2. The exploits behind each finding are run against the BEFORE database, so
 *      none of the "after" assertions is vacuous.
 *   3. The migration file is applied exactly as shipped.
 *   4. The AFTER database is checked: cross-shop SELECT / INSERT / UPDATE /
 *      DELETE, owner-only operations for staff, retained owner and platform
 *      admin access, RPC-only direct-write blocking, grant invariants, and that
 *      an unauthorized request leaves a content fingerprint unchanged.
 *
 * Limits: PGlite stubs the Supabase roles / auth schema / default privileges. It
 * is not PostgREST, does not reproduce production ACLs or ownership, and RLS is
 * exercised with SET ROLE (not a JWT). A green run does not prove the real
 * database is secure.
 *
 * Run with: npm run test:db
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  TestDb,
  ID,
  readMigration,
  withInjectedFailureBeforeCommit,
} from "./harness";
import { fullChainDb } from "./fullChain";

const MIGRATION = "20261126120000_rls_and_table_access_hardening.sql";

// ─── Identities ───────────────────────────────────────────────────────────────
const SHOP_A = ID(9300);
const SHOP_B = ID(9301);
const OWNER_A = ID(9310);
const STAFF_A = ID(9311);
const OWNER_B = ID(9312);
const STAFF_B = ID(9313);
const ADMIN = ID(9314); // platform admin, member of no shop
const OUTSIDER = ID(9315); // signed in, no shop
const NOPROFILE = ID(9316); // signed in, profile row missing

type Role = "anon" | "authenticated" | "service_role";
interface Actor {
  name: string;
  role: Role;
  uid: string | null;
  shop: string | null;
  owner: boolean;
}
const A_OWNER: Actor = {
  name: "shop A owner",
  role: "authenticated",
  uid: OWNER_A,
  shop: SHOP_A,
  owner: true,
};
const A_STAFF: Actor = {
  name: "shop A staff",
  role: "authenticated",
  uid: STAFF_A,
  shop: SHOP_A,
  owner: false,
};
const B_OWNER: Actor = {
  name: "shop B owner",
  role: "authenticated",
  uid: OWNER_B,
  shop: SHOP_B,
  owner: true,
};
const B_STAFF: Actor = {
  name: "shop B staff",
  role: "authenticated",
  uid: STAFF_B,
  shop: SHOP_B,
  owner: false,
};
const PLATFORM_ADMIN: Actor = {
  name: "platform admin",
  role: "authenticated",
  uid: ADMIN,
  shop: null,
  owner: false,
};
const OUTSIDER_ACTOR: Actor = {
  name: "signed-in outsider",
  role: "authenticated",
  uid: OUTSIDER,
  shop: null,
  owner: false,
};
const ANON: Actor = {
  name: "anonymous",
  role: "anon",
  uid: null,
  shop: null,
  owner: false,
};
const ALL_ACTORS = [
  A_OWNER,
  A_STAFF,
  B_OWNER,
  B_STAFF,
  PLATFORM_ADMIN,
  OUTSIDER_ACTOR,
  ANON,
];

// Row ids: base + (shop B ? 100 : 0)
const rid = (n: number, shop: string) =>
  ID(9400 + n + (shop === SHOP_B ? 100 : 0));
const R = {
  room: 1,
  product: 2,
  variant: 3,
  customer: 4,
  payment: 5,
  sale: 6,
  saleItem: 7,
  stockMv: 8,
  invMv: 9,
  ret: 10,
  po: 11,
  poItem: 12,
  notif: 13,
  audit: 14,
  invite: 15,
  queue: 16,
} as const;
const TRANSFER = ID(9700);
const TRANSFER_ITEM = ID(9701);
const STOCK_TRANSFER = ID(9702);

let db: TestDb;

async function as(
  actor: Actor,
  sql: string,
  params: unknown[] = [],
): Promise<{ rows?: Array<Record<string, unknown>>; error?: string }> {
  await db.asAdmin();
  await db.query("SELECT set_config('request.jwt.claim.sub', $1, false)", [
    actor.uid ?? "",
  ]);
  await db.exec(`SET ROLE ${actor.role}`);
  try {
    return { rows: await db.query<Record<string, unknown>>(sql, params) };
  } catch (e) {
    await db.exec("ROLLBACK").catch(() => undefined);
    return { error: (e as Error).message };
  } finally {
    await db.asAdmin();
  }
}

/** DML as an actor: rows affected, or the error. */
async function dml(
  actor: Actor,
  statement: string,
): Promise<{ n?: number; error?: string }> {
  const r = await as(
    actor,
    `WITH x AS (${statement} RETURNING 1) SELECT count(*)::int AS n FROM x`,
  );
  return r.error ? { error: r.error } : { n: r.rows![0].n as number };
}

// ─── Table specs ──────────────────────────────────────────────────────────────
interface Spec {
  t: string;
  /** Admin-side boolean over alias t: row belongs to / is visible to shop s. */
  where: (s: string) => string;
  ownerOnly?: boolean;
}
const SPECS: Spec[] = [
  { t: "products", where: (s) => `t.shop_id = '${s}'` },
  {
    t: "product_variants",
    where: (s) =>
      `EXISTS (SELECT 1 FROM public.products p WHERE p.id = t.product_id AND p.shop_id = '${s}')`,
  },
  { t: "rooms", where: (s) => `t.shop_id = '${s}'` },
  { t: "inventory_levels", where: (s) => `t.shop_id = '${s}'` },
  { t: "stock_movements", where: (s) => `t.shop_id = '${s}'` },
  { t: "inventory_movements", where: (s) => `t.shop_id = '${s}'` },
  { t: "sales", where: (s) => `t.shop_id = '${s}'` },
  {
    t: "sale_items",
    where: (s) =>
      `EXISTS (SELECT 1 FROM public.sales x WHERE x.id = t.sale_id AND x.shop_id = '${s}')`,
  },
  { t: "customers", where: (s) => `t.shop_id = '${s}'` },
  { t: "customer_payments", where: (s) => `t.shop_id = '${s}'` },
  { t: "customer_returns", where: (s) => `t.shop_id = '${s}'` },
  { t: "purchase_orders", where: (s) => `t.shop_id = '${s}'` },
  {
    t: "po_items",
    where: (s) =>
      `EXISTS (SELECT 1 FROM public.purchase_orders o WHERE o.id = t.po_id AND o.shop_id = '${s}')`,
  },
  { t: "shop_notifications", where: (s) => `t.shop_id = '${s}'` },
  { t: "sync_queue", where: (s) => `t.shop_id = '${s}'` },
  { t: "audit_logs", where: (s) => `t.shop_id = '${s}'`, ownerOnly: true },
  { t: "shop_invites", where: (s) => `t.shop_id = '${s}'`, ownerOnly: true },
  { t: "shops", where: (s) => `t.id = '${s}'` },
  // Cross-shop by design: visible to members of EITHER shop.
  {
    t: "transfers",
    where: (s) => `t.source_shop_id = '${s}' OR t.dest_shop_id = '${s}'`,
  },
  {
    t: "transfer_items",
    where: (s) =>
      `EXISTS (SELECT 1 FROM public.transfers x WHERE x.id = t.transfer_id AND (x.source_shop_id = '${s}' OR x.dest_shop_id = '${s}'))`,
  },
  {
    t: "stock_transfers",
    where: (s) => `t.from_shop_id = '${s}' OR t.to_shop_id = '${s}'`,
  },
];

async function adminIds(spec: Spec, shop: string): Promise<string[]> {
  await db.asAdmin();
  const rows = await db.query<{ id: string }>(
    `SELECT t.id::text AS id FROM public.${spec.t} t WHERE ${spec.where(shop)} ORDER BY 1`,
  );
  return rows.map((r) => r.id);
}
async function visibleIds(actor: Actor, table: string): Promise<string[]> {
  const r = await as(
    actor,
    `SELECT id::text AS id FROM public.${table} ORDER BY 1`,
  );
  // anon holds no SELECT at all on some tables: a privilege refusal is "sees nothing".
  if (r.error && actor.role === "anon" && /permission denied/.test(r.error))
    return [];
  if (r.error) throw new Error(`${actor.name} SELECT ${table}: ${r.error}`);
  return r.rows!.map((x) => x.id as string);
}

// ─── Fingerprint: content of every table an unauthorized request must not move ─
const FP_TABLES = [
  "products",
  "product_variants",
  "rooms",
  "inventory_levels",
  "stock_movements",
  "inventory_movements",
  "sales",
  "sale_items",
  "customers",
  "customer_payments",
  "customer_returns",
  "purchase_orders",
  "po_items",
  "shop_notifications",
  "sync_queue",
  "audit_logs",
  "shop_invites",
  "shops",
  "shop_members",
  "profiles",
  "transfers",
  "transfer_items",
  "stock_transfers",
  "categories",
  "subscriptions",
];
async function fingerprint(): Promise<Record<string, string>> {
  await db.asAdmin();
  const cols = FP_TABLES.map(
    (t) =>
      `(SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.${t} x) AS ${t}`,
  ).join(",\n");
  return db.one<Record<string, string>>(`SELECT ${cols}`);
}

// ─── Seed ─────────────────────────────────────────────────────────────────────
function seedShop(s: string, owner: string): string {
  const id = (n: number) => rid(n, s);
  const tag = s === SHOP_A ? "A" : "B";
  return `
  INSERT INTO public.rooms (id, shop_id, name) VALUES ('${id(R.room)}', '${s}', 'Room ${tag}');
  INSERT INTO public.products (id, shop_id, room_id, name, sku, category, quantity, price)
    VALUES ('${id(R.product)}', '${s}', '${id(R.room)}', 'Product ${tag}', 'SKU-${tag}', 'tires', 10, 100);
  INSERT INTO public.product_variants (id, product_id, size, quantity, price)
    VALUES ('${id(R.variant)}', '${id(R.product)}', '205/55R16', 3, 100);
  INSERT INTO public.customers (id, shop_id, name, balance) VALUES ('${id(R.customer)}', '${s}', 'Customer ${tag}', 0);
  INSERT INTO public.customer_payments (id, shop_id, customer_id, amount) VALUES ('${id(R.payment)}', '${s}', '${id(R.customer)}', 10);
  INSERT INTO public.sales (id, shop_id, total_amount, amount_paid) VALUES ('${id(R.sale)}', '${s}', 100, 100);
  INSERT INTO public.sale_items (id, sale_id, product_id, quantity, unit_price)
    VALUES ('${id(R.saleItem)}', '${id(R.sale)}', '${id(R.product)}', 1, 100);
  INSERT INTO public.stock_movements (id, shop_id, product_id, type, delta, snapshot_qty, device_id, reason)
    VALUES ('${id(R.stockMv)}', '${s}', '${id(R.product)}', 'IN', 1, 10, 'dev', 'restock');
  INSERT INTO public.inventory_movements (id, shop_id, product_id, movement_type, quantity)
    VALUES ('${id(R.invMv)}', '${s}', '${id(R.product)}', 'RECEIVE', 1);
  INSERT INTO public.customer_returns (id, shop_id, quantity) VALUES ('${id(R.ret)}', '${s}', 1);
  INSERT INTO public.purchase_orders (id, shop_id, supplier_name) VALUES ('${id(R.po)}', '${s}', 'Supplier ${tag}');
  INSERT INTO public.po_items (id, po_id, product_id, qty_expected) VALUES ('${id(R.poItem)}', '${id(R.po)}', '${id(R.product)}', 1);
  INSERT INTO public.shop_notifications (id, shop_id, title, message) VALUES ('${id(R.notif)}', '${s}', 'T', 'M');
  INSERT INTO public.audit_logs (id, shop_id, event_type, entity_type, entity_id)
    VALUES ('${id(R.audit)}', '${s}', 'seed', 'x', '${id(R.audit)}');
  INSERT INTO public.shop_invites (id, shop_id, inviter_id, email, role, status, expires_at)
    VALUES ('${id(R.invite)}', '${s}', '${owner}', 'invitee-${tag.toLowerCase()}@example.test', 'staff', 'pending', now() + interval '7 days');
  INSERT INTO public.sync_queue (id, shop_id, table_name, operation, payload)
    VALUES ('${id(R.queue)}', '${s}', 'sales', 'INSERT', '{}'::jsonb);`;
}

const SEED = `
INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES
  ('${OWNER_A}', 'owner-a@example.test', '{}'), ('${STAFF_A}', 'staff-a@example.test', '{}'),
  ('${OWNER_B}', 'owner-b@example.test', '{}'), ('${STAFF_B}', 'staff-b@example.test', '{}'),
  ('${ADMIN}', 'admin@example.test', '{}'), ('${OUTSIDER}', 'outsider@example.test', '{}'),
  ('${NOPROFILE}', 'noprofile@example.test', '{}');
UPDATE public.profiles SET is_admin = true WHERE id = '${ADMIN}';
DELETE FROM public.profiles WHERE id = '${NOPROFILE}';
INSERT INTO public.shops (id, name) VALUES ('${SHOP_A}', 'Shop A'), ('${SHOP_B}', 'Shop B');
UPDATE public.shops SET plan = 'pro';
INSERT INTO public.shop_members (shop_id, user_id, role) VALUES
  ('${SHOP_A}', '${OWNER_A}', 'owner'), ('${SHOP_A}', '${STAFF_A}', 'staff'),
  ('${SHOP_B}', '${OWNER_B}', 'owner'), ('${SHOP_B}', '${STAFF_B}', 'staff');
${seedShop(SHOP_A, OWNER_A)}
${seedShop(SHOP_B, OWNER_B)}
INSERT INTO public.transfers (id, source_shop_id, dest_shop_id, created_by, status)
  VALUES ('${TRANSFER}', '${SHOP_A}', '${SHOP_B}', '${OWNER_A}', 'draft');
INSERT INTO public.transfer_items (id, transfer_id, product_id, quantity)
  VALUES ('${TRANSFER_ITEM}', '${TRANSFER}', '${rid(R.product, SHOP_A)}', 1);
INSERT INTO public.stock_transfers (id, from_shop_id, to_shop_id, user_id, reason)
  VALUES ('${STOCK_TRANSFER}', '${SHOP_A}', '${SHOP_B}', '${OWNER_A}', 'seed');
INSERT INTO public.categories (id, owner_id, name) VALUES ('${ID(9800)}', '${OWNER_A}', 'Cat A'), ('${ID(9801)}', '${OWNER_B}', 'Cat B');
REFRESH MATERIALIZED VIEW public.mv_sales_daily;
`;

// ─── Snapshots ────────────────────────────────────────────────────────────────
interface Snap {
  privs: Record<string, string>; // "table|role" -> sorted privileges
  policies: string[];
  fnAcl: Record<string, string>;
  viewOpts: string | null;
}
async function snapshot(): Promise<Snap> {
  await db.asAdmin();
  const p = await db.query<{ k: string; v: string }>(
    `SELECT c.relname || '|' || r.r AS k,
            COALESCE((SELECT string_agg(x, ',' ORDER BY x) FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) x
                       WHERE has_table_privilege(r.r, c.oid, x)), '') AS v
       FROM pg_class c, (VALUES ('anon'), ('authenticated'), ('service_role')) r(r)
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','v','m','p')`,
  );
  const pol = await db.query<{ s: string }>(
    `SELECT c.relname || '|' || p.polname || '|' || p.polcmd::text AS s
       FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid ORDER BY 1`,
  );
  const fn = await db.query<{ k: string; v: string }>(
    `SELECT p.oid::regprocedure::text AS k, COALESCE(p.proacl::text, '') || '|' || md5(p.prosrc) || '|' || COALESCE(p.proconfig::text, '') AS v
       FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace`,
  );
  const vo = await db.query<{ o: string | null }>(
    `SELECT reloptions::text AS o FROM pg_class WHERE oid = 'public.products_staff_view'::regclass`,
  );
  return {
    privs: Object.fromEntries(p.map((r) => [r.k, r.v])),
    policies: pol.map((r) => r.s),
    fnAcl: Object.fromEntries(fn.map((r) => [r.k, r.v])),
    viewOpts: vo[0].o,
  };
}

let before: Snap;
let after: Snap;
const exploit: Record<string, unknown> = {};

beforeAll(async () => {
  db = await fullChainDb({ before: MIGRATION });
  await db.asAdmin();
  await db.exec(SEED);
  before = await snapshot();

  const productA = rid(R.product, SHOP_A);

  // E1: anonymous reads every shop's daily revenue from the materialized view.
  exploit.e1 = (
    await as(ANON, "SELECT count(*)::int AS n FROM public.mv_sales_daily")
  ).rows?.[0]?.n;
  // E2/E4: shop B staff and anonymous read shop A's products through the view.
  exploit.e2 = (
    await as(
      B_STAFF,
      `SELECT count(*)::int AS n FROM public.products_staff_view WHERE shop_id = '${SHOP_A}'`,
    )
  ).rows?.[0]?.n;
  exploit.e4 = (
    await as(ANON, "SELECT count(*)::int AS n FROM public.products_staff_view")
  ).rows?.[0]?.n;
  // E3: shop B staff re-prices a shop A product THROUGH the view (direct UPDATE on products is revoked).
  exploit.e3direct = (
    await dml(
      B_STAFF,
      `UPDATE public.products SET price = 1 WHERE id = '${productA}'`,
    )
  ).error;
  exploit.e3view = await dml(
    B_STAFF,
    `UPDATE public.products_staff_view SET price = 1 WHERE id = '${productA}'`,
  );
  exploit.e3price = (
    await db.one<{ price: string }>(
      `SELECT price::text FROM public.products WHERE id = '${productA}'`,
    )
  ).price;
  await db.exec(
    `UPDATE public.products SET price = 100 WHERE id = '${productA}'`,
  );
  // E5: the DESTINATION shop's staff rewrites a transfer shop A created.
  exploit.e5 = await dml(
    B_STAFF,
    `UPDATE public.transfers SET status = 'cancelled', notes = 'tampered' WHERE id = '${TRANSFER}'`,
  );
  await db.exec(
    `UPDATE public.transfers SET status = 'draft', notes = NULL WHERE id = '${TRANSFER}'`,
  );
  // E6: a signed-in user with NO profile row inserts one claiming owner of shop A.
  exploit.e6 = await dml(
    {
      name: "no profile",
      role: "authenticated",
      uid: NOPROFILE,
      shop: null,
      owner: false,
    },
    `INSERT INTO public.profiles (id, full_name, role, shop_id) VALUES ('${NOPROFILE}', 'x', 'owner', '${SHOP_A}')`,
  );
  await db.exec(`DELETE FROM public.profiles WHERE id = '${NOPROFILE}'`);
  // E7: once the INSERT grant exists, anyone joins ANY shop as staff.
  await db.exec("GRANT INSERT ON public.shop_members TO authenticated");
  exploit.e7 = await dml(
    OUTSIDER_ACTOR,
    `INSERT INTO public.shop_members (shop_id, user_id, role) VALUES ('${SHOP_A}', '${OUTSIDER}', 'staff')`,
  );
  await db.exec(
    `DELETE FROM public.shop_members WHERE user_id = '${OUTSIDER}'`,
  );
  await db.exec("REVOKE INSERT ON public.shop_members FROM authenticated");

  await db.exec(readMigration(MIGRATION).sql);
  after = await snapshot();
}, 180_000);

afterAll(async () => db?.close());

// ─── 0. The findings were real ────────────────────────────────────────────────
describe("before the migration (the findings are real, not vacuous)", () => {
  it("F2: anonymous read every tenant's daily revenue from mv_sales_daily", () => {
    expect(exploit.e1).toBeGreaterThanOrEqual(2);
  });
  it("F1: staff of shop B and anonymous read shop A's products through products_staff_view", () => {
    expect(exploit.e2).toBeGreaterThanOrEqual(1);
    expect(exploit.e4).toBeGreaterThanOrEqual(2);
  });
  it("F1: staff of shop B re-priced a shop A product through the view while the direct UPDATE was denied", () => {
    expect(exploit.e3direct).toMatch(/permission denied/);
    expect(exploit.e3view).toEqual({ n: 1 });
    expect(exploit.e3price).toBe("1.00");
  });
  it("F3: the destination shop's staff rewrote a transfer created by the other shop", () => {
    expect(exploit.e5).toEqual({ n: 1 });
  });
  it("F4: a profile-less user inserted a profile claiming role owner of shop A", () => {
    expect(exploit.e6).toEqual({ n: 1 });
  });
  it("F4: with the grant in place, anyone could add themselves to any shop as staff", () => {
    expect(exploit.e7).toEqual({ n: 1 });
  });
});

// ─── 1. Cross-shop SELECT ─────────────────────────────────────────────────────
describe("cross-shop SELECT is blocked, and members keep their own shop's rows", () => {
  for (const spec of SPECS) {
    it(`${spec.t}: each actor sees exactly its own shop's rows`, async () => {
      const a = await adminIds(spec, SHOP_A);
      const b = await adminIds(spec, SHOP_B);
      expect(a.length, `seed: ${spec.t} A`).toBeGreaterThan(0);
      expect(b.length, `seed: ${spec.t} B`).toBeGreaterThan(0);
      const shared = [
        "transfers",
        "transfer_items",
        "stock_transfers",
      ].includes(spec.t);
      for (const actor of ALL_ACTORS) {
        let expected: string[] = [];
        if (actor.shop && !(spec.ownerOnly && !actor.owner)) {
          expected = actor.shop === SHOP_A ? a : b;
        }
        expect(
          await visibleIds(actor, spec.t),
          `${actor.name} / ${spec.t}`,
        ).toEqual(expected);
        void shared; // a transfer A -> B appears in BOTH member sets via where(); that is intended
      }
    });
  }

  it("shop_members: owners see their shop's members, staff only their own row, outsiders and anon none", async () => {
    const ids = async (a: Actor) =>
      (
        await as(
          a,
          "SELECT user_id::text AS u FROM public.shop_members ORDER BY 1",
        )
      ).rows!.map((r) => r.u as string);
    expect(await ids(A_OWNER)).toEqual([OWNER_A, STAFF_A].sort());
    expect(await ids(B_OWNER)).toEqual([OWNER_B, STAFF_B].sort());
    expect(await ids(A_STAFF)).toEqual([STAFF_A]);
    expect(await ids(B_STAFF)).toEqual([STAFF_B]);
    expect(await ids(PLATFORM_ADMIN)).toEqual([]);
    expect(await ids(OUTSIDER_ACTOR)).toEqual([]);
    expect(await ids(ANON)).toEqual([]);
  });

  it("profiles: own row for everyone; owners also see their shop's members; never the other shop", async () => {
    const ids = async (a: Actor) =>
      (
        await as(a, "SELECT id::text AS i FROM public.profiles ORDER BY 1")
      ).rows!.map((r) => r.i as string);
    expect(await ids(A_STAFF)).toEqual([STAFF_A]);
    expect(await ids(A_OWNER)).toEqual([OWNER_A, STAFF_A].sort());
    expect(await ids(B_OWNER)).toEqual([OWNER_B, STAFF_B].sort());
    expect(await ids(ANON)).toEqual([]);
  });

  it("categories: only the owner's own rows", async () => {
    expect(await visibleIds(A_OWNER, "categories")).toEqual([ID(9800)]);
    expect(await visibleIds(B_OWNER, "categories")).toEqual([ID(9801)]);
    expect(await visibleIds(ANON, "categories")).toEqual([]);
  });

  it("the report functions refuse a non-member of the shop they are asked about", async () => {
    // The membership test is inside the query: a non-member gets an empty set, never shop A's numbers.
    const q = `SELECT * FROM public.get_sales_summary('${SHOP_A}', now() - interval '30 days', now() + interval '1 day')`;
    for (const actor of [B_OWNER, B_STAFF, PLATFORM_ADMIN, OUTSIDER_ACTOR]) {
      const r = await as(actor, q);
      expect(r.error === undefined ? r.rows : [], actor.name).toEqual([]);
    }
    const own = await as(A_OWNER, q);
    expect(own.error).toBeUndefined();
    expect(own.rows!.length).toBeGreaterThanOrEqual(1);
  });

  it("F1/F2: mv_sales_daily is closed to API roles; products_staff_view is invoker-scoped and read-only", async () => {
    for (const actor of [A_OWNER, B_STAFF, ANON]) {
      expect(
        (await as(actor, "SELECT count(*) FROM public.mv_sales_daily")).error,
        actor.name,
      ).toMatch(/permission denied/);
    }
    expect(
      (await as(ANON, "SELECT count(*) FROM public.products_staff_view")).error,
    ).toMatch(/permission denied/);
    const ownIds = async (a: Actor) =>
      (
        await as(
          a,
          "SELECT id::text AS i FROM public.products_staff_view ORDER BY 1",
        )
      ).rows!.map((r) => r.i as string);
    expect(await ownIds(A_STAFF)).toEqual([rid(R.product, SHOP_A)]);
    expect(await ownIds(B_STAFF)).toEqual([rid(R.product, SHOP_B)]);
    expect(await ownIds(PLATFORM_ADMIN)).toEqual([]);
    expect(
      (
        await as(
          A_STAFF,
          `UPDATE public.products_staff_view SET price = 1 WHERE id = '${rid(R.product, SHOP_A)}'`,
        )
      ).error,
    ).toMatch(/permission denied/);
    expect(
      (
        await as(
          A_OWNER,
          `DELETE FROM public.products_staff_view WHERE id = '${rid(R.product, SHOP_A)}'`,
        )
      ).error,
    ).toMatch(/permission denied/);
    expect(after.viewOpts).toContain("security_invoker=true");
  });
});

// ─── 2. Cross-shop writes ─────────────────────────────────────────────────────
describe("cross-shop INSERT / UPDATE / DELETE is blocked and leaves the database unchanged", () => {
  const B = (n: number) => rid(n, SHOP_B);
  const ATTACKS: Array<[string, string]> = [
    [
      "INSERT room into shop B",
      `INSERT INTO public.rooms (id, shop_id, name) VALUES ('${ID(9901)}', '${SHOP_B}', 'x')`,
    ],
    [
      "UPDATE shop B room",
      `UPDATE public.rooms SET name = 'hijack' WHERE id = '${B(R.room)}'`,
    ],
    [
      "MOVE own room into shop B",
      `UPDATE public.rooms SET shop_id = '${SHOP_B}' WHERE id = '${rid(R.room, SHOP_A)}'`,
    ],
    [
      "DELETE shop B room",
      `DELETE FROM public.rooms WHERE id = '${B(R.room)}'`,
    ],
    [
      "INSERT purchase order for shop B",
      `INSERT INTO public.purchase_orders (id, shop_id, supplier_name) VALUES ('${ID(9902)}', '${SHOP_B}', 'x')`,
    ],
    [
      "UPDATE shop B purchase order",
      `UPDATE public.purchase_orders SET supplier_name = 'x' WHERE id = '${B(R.po)}'`,
    ],
    [
      "INSERT po item on shop B order",
      `INSERT INTO public.po_items (id, po_id, product_id, qty_expected) VALUES ('${ID(9903)}', '${B(R.po)}', '${B(R.product)}', 1)`,
    ],
    [
      "UPDATE shop B notification",
      `UPDATE public.shop_notifications SET is_read = true WHERE id = '${B(R.notif)}'`,
    ],
    [
      "DELETE shop B notification",
      `DELETE FROM public.shop_notifications WHERE id = '${B(R.notif)}'`,
    ],
    [
      "INSERT sync_queue row for shop B",
      `INSERT INTO public.sync_queue (shop_id, table_name, operation, payload) VALUES ('${SHOP_B}', 'sales', 'INSERT', '{}')`,
    ],
    [
      "UPDATE shop B sync_queue row",
      `UPDATE public.sync_queue SET status = 'failed' WHERE id = '${B(R.queue)}'`,
    ],
    [
      "DELETE shop B sync_queue row",
      `DELETE FROM public.sync_queue WHERE id = '${B(R.queue)}'`,
    ],
    [
      "UPDATE shop B product",
      `UPDATE public.products SET price = 1 WHERE id = '${B(R.product)}'`,
    ],
    [
      "DELETE shop B product",
      `DELETE FROM public.products WHERE id = '${B(R.product)}'`,
    ],
    [
      "INSERT product into shop B",
      `INSERT INTO public.products (id, shop_id, name, sku, category) VALUES ('${ID(9904)}', '${SHOP_B}', 'x', 'x', 'x')`,
    ],
    [
      "UPDATE shop B variant",
      `UPDATE public.product_variants SET price = 1 WHERE id = '${B(R.variant)}'`,
    ],
    [
      "INSERT sale into shop B",
      `INSERT INTO public.sales (id, shop_id, total_amount) VALUES ('${ID(9905)}', '${SHOP_B}', 1)`,
    ],
    [
      "UPDATE shop B sale",
      `UPDATE public.sales SET total_amount = 1 WHERE id = '${B(R.sale)}'`,
    ],
    [
      "DELETE shop B sale item",
      `DELETE FROM public.sale_items WHERE id = '${B(R.saleItem)}'`,
    ],
    [
      "UPDATE shop B customer balance",
      `UPDATE public.customers SET balance = 999 WHERE id = '${B(R.customer)}'`,
    ],
    [
      "INSERT payment for shop B customer",
      `INSERT INTO public.customer_payments (shop_id, customer_id, amount) VALUES ('${SHOP_B}', '${B(R.customer)}', 5)`,
    ],
    [
      "INSERT stock movement for shop B",
      `INSERT INTO public.stock_movements (shop_id, product_id, type, delta, snapshot_qty, device_id, reason) VALUES ('${SHOP_B}', '${B(R.product)}', 'IN', 1, 1, 'd', 'restock')`,
    ],
    [
      "UPDATE shop B inventory level",
      `UPDATE public.inventory_levels SET quantity = 999 WHERE shop_id = '${SHOP_B}'`,
    ],
    [
      "INSERT ledger row for shop B",
      `INSERT INTO public.inventory_movements (shop_id, movement_type, quantity) VALUES ('${SHOP_B}', 'RECEIVE', 1)`,
    ],
    [
      "INSERT return for shop B",
      `INSERT INTO public.customer_returns (shop_id, quantity) VALUES ('${SHOP_B}', 1)`,
    ],
    [
      "DELETE shop B audit log",
      `DELETE FROM public.audit_logs WHERE shop_id = '${SHOP_B}'`,
    ],
    [
      "INSERT audit log for shop B",
      `INSERT INTO public.audit_logs (shop_id, event_type, entity_type, entity_id) VALUES ('${SHOP_B}', 'x', 'x', '${ID(1)}')`,
    ],
    [
      "INSERT invite for shop B",
      `INSERT INTO public.shop_invites (shop_id, inviter_id, email, role) VALUES ('${SHOP_B}', '${OWNER_A}', 'x@example.test', 'owner')`,
    ],
    [
      "UPDATE shop B invite",
      `UPDATE public.shop_invites SET email = 'attacker@example.test' WHERE id = '${B(R.invite)}'`,
    ],
    [
      "UPDATE shop B plan",
      `UPDATE public.shops SET plan = 'free' WHERE id = '${SHOP_B}'`,
    ],
    ["DELETE shop B", `DELETE FROM public.shops WHERE id = '${SHOP_B}'`],
    [
      "JOIN shop B as owner",
      `INSERT INTO public.shop_members (shop_id, user_id, role) VALUES ('${SHOP_B}', '${OWNER_A}', 'owner')`,
    ],
    [
      "PROMOTE self in shop A",
      `UPDATE public.shop_members SET role = 'owner' WHERE user_id = '${STAFF_A}'`,
    ],
    [
      "REMOVE shop B member",
      `DELETE FROM public.shop_members WHERE shop_id = '${SHOP_B}'`,
    ],
    [
      "UPDATE shop B owner profile",
      `UPDATE public.profiles SET full_name = 'x' WHERE id = '${OWNER_B}'`,
    ],
    [
      "MOVE own profile to shop B",
      `UPDATE public.profiles SET shop_id = '${SHOP_B}' WHERE id = '${OWNER_A}'`,
    ],
    [
      "GRANT platform admin to self",
      `UPDATE public.profiles SET is_admin = true WHERE id = '${OWNER_A}'`,
    ],
    [
      "UPDATE shop B category",
      `UPDATE public.categories SET name = 'x' WHERE id = '${ID(9801)}'`,
    ],
    [
      "DELETE shop B category",
      `DELETE FROM public.categories WHERE id = '${ID(9801)}'`,
    ],
    [
      "INSERT category as shop B owner",
      `INSERT INTO public.categories (owner_id, name) VALUES ('${OWNER_B}', 'x')`,
    ],
    [
      "INSERT transfer from shop B",
      `INSERT INTO public.transfers (source_shop_id, dest_shop_id, created_by) VALUES ('${SHOP_B}', '${SHOP_A}', '${OWNER_A}')`,
    ],
    [
      "INSERT stock_transfer from shop B",
      `INSERT INTO public.stock_transfers (from_shop_id, to_shop_id, user_id, reason) VALUES ('${SHOP_B}', '${SHOP_A}', '${OWNER_A}', 'x')`,
    ],
  ];

  for (const actor of [
    A_OWNER,
    A_STAFF,
    PLATFORM_ADMIN,
    OUTSIDER_ACTOR,
    ANON,
  ]) {
    it(`${actor.name}: every attack on shop B is refused (error or 0 rows) and the fingerprint is unchanged`, async () => {
      const fp0 = await fingerprint();
      const leaks: string[] = [];
      for (const [label, sql] of ATTACKS) {
        const r = await dml(actor, sql);
        if (r.error === undefined && (r.n ?? 0) > 0)
          leaks.push(`${label} -> ${r.n} row(s)`);
      }
      expect(leaks).toEqual([]);
      expect(await fingerprint()).toEqual(fp0);
    });
  }

  it("shop B owner cannot touch shop A either (symmetry)", async () => {
    const fp0 = await fingerprint();
    const a = (n: number) => rid(n, SHOP_A);
    for (const sql of [
      `UPDATE public.rooms SET name = 'x' WHERE id = '${a(R.room)}'`,
      `DELETE FROM public.rooms WHERE id = '${a(R.room)}'`,
      `UPDATE public.purchase_orders SET supplier_name = 'x' WHERE id = '${a(R.po)}'`,
      `UPDATE public.shop_notifications SET is_read = true WHERE id = '${a(R.notif)}'`,
      `DELETE FROM public.sync_queue WHERE id = '${a(R.queue)}'`,
    ]) {
      const r = await dml(B_OWNER, sql);
      expect(r.error === undefined ? r.n : 0, sql).toBe(0);
    }
    expect(await fingerprint()).toEqual(fp0);
  });

  it("F3: the destination shop's staff can no longer rewrite a transfer (and the source shop cannot write rows directly either)", async () => {
    const fp0 = await fingerprint();
    for (const actor of [B_STAFF, B_OWNER, A_OWNER, A_STAFF]) {
      const r = await dml(
        actor,
        `UPDATE public.transfers SET status = 'cancelled' WHERE id = '${TRANSFER}'`,
      );
      expect(r.error, actor.name).toMatch(/permission denied/);
      const d = await dml(
        actor,
        `DELETE FROM public.transfer_items WHERE id = '${TRANSFER_ITEM}'`,
      );
      expect(d.error, actor.name).toMatch(/permission denied/);
    }
    expect(await fingerprint()).toEqual(fp0);
  });

  it("F4: even with the INSERT grant restored, nobody can add themselves to a shop or create a profile", async () => {
    await db.exec(
      "GRANT INSERT ON public.shop_members, public.profiles TO authenticated",
    );
    try {
      const fp0 = await fingerprint();
      const join = await dml(
        OUTSIDER_ACTOR,
        `INSERT INTO public.shop_members (shop_id, user_id, role) VALUES ('${SHOP_A}', '${OUTSIDER}', 'staff')`,
      );
      expect(join.error).toMatch(/row-level security/);
      const prof = await dml(
        {
          name: "no profile",
          role: "authenticated",
          uid: NOPROFILE,
          shop: null,
          owner: false,
        },
        `INSERT INTO public.profiles (id, full_name, role, shop_id) VALUES ('${NOPROFILE}', 'x', 'owner', '${SHOP_A}')`,
      );
      expect(prof.error).toMatch(/row-level security/);
      expect(await fingerprint()).toEqual(fp0);
    } finally {
      await db.exec(
        "REVOKE INSERT ON public.shop_members, public.profiles FROM authenticated",
      );
    }
  });
});

// ─── 3. Owner-only operations, owners keep their access ──────────────────────
describe("staff cannot perform owner-only operations; owners keep legitimate access", () => {
  const A = (n: number) => rid(n, SHOP_A);

  it("staff of shop A: cannot create / change / delete owner-controlled rows of THEIR OWN shop", async () => {
    const fp0 = await fingerprint();
    const results = {
      insertRoom: await dml(
        A_STAFF,
        `INSERT INTO public.rooms (id, shop_id, name) VALUES ('${ID(9910)}', '${SHOP_A}', 'x')`,
      ),
      updateRoom: await dml(
        A_STAFF,
        `UPDATE public.rooms SET name = 'x' WHERE id = '${A(R.room)}'`,
      ),
      deleteRoom: await dml(
        A_STAFF,
        `DELETE FROM public.rooms WHERE id = '${A(R.room)}'`,
      ),
      insertPo: await dml(
        A_STAFF,
        `INSERT INTO public.purchase_orders (id, shop_id, supplier_name) VALUES ('${ID(9911)}', '${SHOP_A}', 'x')`,
      ),
      updatePo: await dml(
        A_STAFF,
        `UPDATE public.purchase_orders SET supplier_name = 'x' WHERE id = '${A(R.po)}'`,
      ),
      insertPoItem: await dml(
        A_STAFF,
        `INSERT INTO public.po_items (id, po_id, product_id, qty_expected) VALUES ('${ID(9912)}', '${A(R.po)}', '${A(R.product)}', 1)`,
      ),
      deleteNotif: await dml(
        A_STAFF,
        `DELETE FROM public.shop_notifications WHERE id = '${A(R.notif)}'`,
      ),
      deleteMember: await dml(
        A_STAFF,
        `DELETE FROM public.shop_members WHERE user_id = '${OWNER_A}'`,
      ),
      auditDelete: await dml(
        A_STAFF,
        `DELETE FROM public.audit_logs WHERE shop_id = '${SHOP_A}'`,
      ),
      readInvites: await as(A_STAFF, "SELECT 1 FROM public.shop_invites"),
    };
    expect(results.insertRoom.error).toMatch(/row-level security/);
    expect(results.insertPo.error).toMatch(/row-level security/);
    expect(results.insertPoItem.error).toMatch(/row-level security/);
    for (const k of [
      "updateRoom",
      "deleteRoom",
      "updatePo",
      "deleteNotif",
      "deleteMember",
      "auditDelete",
    ] as const) {
      const r = results[k];
      expect(r.error === undefined ? r.n : 0, k).toBe(0);
    }
    expect(results.readInvites.rows).toEqual([]);
    expect(await fingerprint()).toEqual(fp0);
  });

  it("staff of shop A: owner-only RPCs still refuse (archive, bulk delete, invite, delete shop, role change)", async () => {
    const fp0 = await fingerprint();
    const calls: Array<[string, RegExp]> = [
      [
        `SELECT public.manage_product('ARCHIVE', '{"id":"${A(R.product)}","shop_id":"${SHOP_A}"}'::jsonb)`,
        /Only owners can archive/,
      ],
      [
        `SELECT public.bulk_delete_products('${SHOP_A}', ARRAY['${A(R.product)}']::uuid[])`,
        /Only owners/,
      ],
      [
        `SELECT public.create_shop_invite('${SHOP_A}', 'z@example.test', 'staff')`,
        /Only shop owners/,
      ],
      [`SELECT public.owner_delete_shop('${SHOP_A}')`, /Only the shop owner/],
      [
        `SELECT public.set_member_role('${SHOP_A}', '${STAFF_A}', 'owner')`,
        /Only shop owners/,
      ],
      [
        `SELECT public.remove_staff_member('${SHOP_A}', '${OWNER_A}')`,
        /Only shop owners/,
      ],
    ];
    for (const [sql, re] of calls)
      expect((await as(A_STAFF, sql)).error, sql).toMatch(re);
    expect(await fingerprint()).toEqual(fp0);
  });

  it("owner of shop A: keeps direct access to rooms, purchase orders, notifications and categories of shop A", async () => {
    expect(
      await dml(
        A_OWNER,
        `INSERT INTO public.rooms (id, shop_id, name) VALUES ('${ID(9920)}', '${SHOP_A}', 'New')`,
      ),
    ).toEqual({ n: 1 });
    expect(
      await dml(
        A_OWNER,
        `UPDATE public.rooms SET name = 'Renamed' WHERE id = '${ID(9920)}'`,
      ),
    ).toEqual({ n: 1 });
    expect(
      await dml(A_OWNER, `DELETE FROM public.rooms WHERE id = '${ID(9920)}'`),
    ).toEqual({ n: 1 });
    expect(
      await dml(
        A_OWNER,
        `INSERT INTO public.purchase_orders (id, shop_id, supplier_name) VALUES ('${ID(9921)}', '${SHOP_A}', 'Sup')`,
      ),
    ).toEqual({ n: 1 });
    expect(
      await dml(
        A_OWNER,
        `INSERT INTO public.po_items (id, po_id, product_id, qty_expected) VALUES ('${ID(9922)}', '${ID(9921)}', '${A(R.product)}', 2)`,
      ),
    ).toEqual({ n: 1 });
    expect(
      await dml(
        A_OWNER,
        `UPDATE public.purchase_orders SET supplier_name = 'Sup2' WHERE id = '${ID(9921)}'`,
      ),
    ).toEqual({ n: 1 });
    expect(
      await dml(
        A_OWNER,
        `INSERT INTO public.categories (id, owner_id, name) VALUES ('${ID(9923)}', '${OWNER_A}', 'Mine')`,
      ),
    ).toEqual({ n: 1 });
    expect(
      await dml(
        A_OWNER,
        `DELETE FROM public.categories WHERE id = '${ID(9923)}'`,
      ),
    ).toEqual({ n: 1 });
    expect(
      await dml(
        A_OWNER,
        `DELETE FROM public.shop_notifications WHERE id = '${A(R.notif)}'`,
      ),
    ).toEqual({ n: 1 });
    expect(
      await dml(
        A_OWNER,
        `INSERT INTO public.sync_queue (shop_id, table_name, operation, payload) VALUES ('${SHOP_A}', 'sales', 'INSERT', '{}')`,
      ),
    ).toEqual({ n: 1 });
  });

  it("staff of shop A: keeps what staff legitimately do directly (mark notifications, sync queue, own full_name)", async () => {
    expect(
      await dml(
        A_STAFF,
        `UPDATE public.shop_notifications SET is_read = true WHERE shop_id = '${SHOP_A}'`,
      ),
    ).toMatchObject({ n: expect.any(Number) });
    expect(
      await dml(
        A_STAFF,
        `INSERT INTO public.sync_queue (shop_id, table_name, operation, payload) VALUES ('${SHOP_A}', 'sales', 'INSERT', '{}')`,
      ),
    ).toEqual({ n: 1 });
    expect(
      await dml(
        A_STAFF,
        `UPDATE public.profiles SET full_name = 'Staff A' WHERE id = '${STAFF_A}'`,
      ),
    ).toEqual({ n: 1 });
  });

  it("a user can change only full_name of their own profile (role, shop_id and is_admin stay locked)", async () => {
    for (const col of [
      "role = 'owner'",
      `shop_id = '${SHOP_B}'`,
      "is_admin = true",
    ]) {
      const r = await dml(
        A_STAFF,
        `UPDATE public.profiles SET ${col} WHERE id = '${STAFF_A}'`,
      );
      expect(r.error, col).toMatch(/permission denied|cannot be changed/);
    }
  });

  it("owners and staff still read what the screens need, through the RPCs", async () => {
    for (const actor of [A_OWNER, A_STAFF]) {
      expect(
        (
          await as(
            actor,
            `SELECT * FROM public.get_low_stock_products('${SHOP_A}')`,
          )
        ).error,
        actor.name,
      ).toBeUndefined();
    }
    expect(
      (
        await as(
          A_OWNER,
          `SELECT * FROM public.get_sales_summary('${SHOP_A}', now() - interval '30 days', now())`,
        )
      ).error,
    ).toBeUndefined();
  });

  it("platform admin keeps the access it is meant to have: RPC overrides (manage_product), and service_role for the admin console", async () => {
    const r = await as(
      PLATFORM_ADMIN,
      `SELECT public.manage_product('UPDATE', '{"id":"${A(R.product)}","shop_id":"${SHOP_A}","name":"Renamed by admin"}'::jsonb)`,
    );
    expect(r.error).toBeUndefined();
    const svc = await as(
      { ...ANON, role: "service_role" },
      "SELECT count(*)::int AS n FROM public.products",
    );
    expect(svc.rows![0].n).toBeGreaterThanOrEqual(2);
    expect(
      await dml(
        { ...ANON, role: "service_role" },
        `UPDATE public.shop_notifications SET is_read = false WHERE shop_id = '${SHOP_A}'`,
      ),
    ).toMatchObject({ n: expect.any(Number) });
  });
});

// ─── 4. Direct writes cannot bypass the RPC-only architecture ────────────────
describe("direct writes cannot bypass the protected RPCs", () => {
  const A = (n: number) => rid(n, SHOP_A);
  const BYPASS: Array<[string, string]> = [
    [
      "re-price a product",
      `UPDATE public.products SET price = 1 WHERE id = '${A(R.product)}'`,
    ],
    [
      "change stock quantity",
      `UPDATE public.products SET quantity = 9999 WHERE id = '${A(R.product)}'`,
    ],
    [
      "insert a product",
      `INSERT INTO public.products (id, shop_id, name, sku, category) VALUES ('${ID(9930)}', '${SHOP_A}', 'x', 'x', 'x')`,
    ],
    [
      "delete a product",
      `DELETE FROM public.products WHERE id = '${A(R.product)}'`,
    ],
    [
      "re-price a variant",
      `UPDATE public.product_variants SET price = 1 WHERE id = '${A(R.variant)}'`,
    ],
    [
      "insert a variant",
      `INSERT INTO public.product_variants (product_id, size) VALUES ('${A(R.product)}', 'x')`,
    ],
    [
      "delete a variant",
      `DELETE FROM public.product_variants WHERE id = '${A(R.variant)}'`,
    ],
    [
      "insert a sale",
      `INSERT INTO public.sales (id, shop_id, total_amount) VALUES ('${ID(9931)}', '${SHOP_A}', 1)`,
    ],
    [
      "rewrite a sale total",
      `UPDATE public.sales SET total_amount = 1 WHERE id = '${A(R.sale)}'`,
    ],
    ["delete a sale", `DELETE FROM public.sales WHERE id = '${A(R.sale)}'`],
    [
      "insert a sale item",
      `INSERT INTO public.sale_items (sale_id, product_id, quantity, unit_price) VALUES ('${A(R.sale)}', '${A(R.product)}', 1, 0)`,
    ],
    [
      "rewrite a sale item",
      `UPDATE public.sale_items SET unit_price = 0 WHERE id = '${A(R.saleItem)}'`,
    ],
    [
      "set a customer balance",
      `UPDATE public.customers SET balance = 1000000 WHERE id = '${A(R.customer)}'`,
    ],
    [
      "insert a customer",
      `INSERT INTO public.customers (shop_id, name) VALUES ('${SHOP_A}', 'x')`,
    ],
    [
      "delete a customer",
      `DELETE FROM public.customers WHERE id = '${A(R.customer)}'`,
    ],
    [
      "insert a payment",
      `INSERT INTO public.customer_payments (shop_id, customer_id, amount) VALUES ('${SHOP_A}', '${A(R.customer)}', 500)`,
    ],
    [
      "rewrite a payment",
      `UPDATE public.customer_payments SET amount = 1 WHERE id = '${A(R.payment)}'`,
    ],
    [
      "delete a payment",
      `DELETE FROM public.customer_payments WHERE id = '${A(R.payment)}'`,
    ],
    [
      "insert a stock movement",
      `INSERT INTO public.stock_movements (shop_id, product_id, type, delta, snapshot_qty, device_id, reason) VALUES ('${SHOP_A}', '${A(R.product)}', 'IN', 1, 1, 'd', 'restock')`,
    ],
    [
      "rewrite a stock movement",
      `UPDATE public.stock_movements SET delta = 1000 WHERE id = '${A(R.stockMv)}'`,
    ],
    [
      "insert a ledger row",
      `INSERT INTO public.inventory_movements (shop_id, movement_type, quantity) VALUES ('${SHOP_A}', 'RECEIVE', 1)`,
    ],
    [
      "rewrite a ledger row",
      `UPDATE public.inventory_movements SET quantity = 1000 WHERE id = '${A(R.invMv)}'`,
    ],
    [
      "delete a ledger row",
      `DELETE FROM public.inventory_movements WHERE id = '${A(R.invMv)}'`,
    ],
    [
      "set an inventory level",
      `UPDATE public.inventory_levels SET quantity = 9999 WHERE shop_id = '${SHOP_A}'`,
    ],
    [
      "insert a return",
      `INSERT INTO public.customer_returns (shop_id, quantity, refund_amount) VALUES ('${SHOP_A}', 1, 1000)`,
    ],
    [
      "rewrite a return",
      `UPDATE public.customer_returns SET refund_amount = 1000 WHERE id = '${A(R.ret)}'`,
    ],
    [
      "insert a transfer",
      `INSERT INTO public.transfers (source_shop_id, dest_shop_id, created_by) VALUES ('${SHOP_A}', '${SHOP_B}', '${OWNER_A}')`,
    ],
    [
      "rewrite a transfer",
      `UPDATE public.transfers SET status = 'completed' WHERE id = '${TRANSFER}'`,
    ],
    [
      "delete a transfer",
      `DELETE FROM public.transfers WHERE id = '${TRANSFER}'`,
    ],
    [
      "rewrite a transfer item",
      `UPDATE public.transfer_items SET quantity = 1000 WHERE id = '${TRANSFER_ITEM}'`,
    ],
    [
      "insert a stock transfer",
      `INSERT INTO public.stock_transfers (from_shop_id, to_shop_id, user_id, reason) VALUES ('${SHOP_A}', '${SHOP_B}', '${OWNER_A}', 'x')`,
    ],
    [
      "rewrite a stock transfer",
      `UPDATE public.stock_transfers SET status = 'completed' WHERE id = '${STOCK_TRANSFER}'`,
    ],
    [
      "change the plan of a shop",
      `UPDATE public.shops SET plan = 'ultra_pro' WHERE id = '${SHOP_A}'`,
    ],
    [
      "insert a membership",
      `INSERT INTO public.shop_members (shop_id, user_id, role) VALUES ('${SHOP_A}', '${OUTSIDER}', 'owner')`,
    ],
    [
      "change a membership role",
      `UPDATE public.shop_members SET role = 'owner' WHERE user_id = '${STAFF_A}'`,
    ],
    [
      "create an invite",
      `INSERT INTO public.shop_invites (shop_id, inviter_id, email, role) VALUES ('${SHOP_A}', '${OWNER_A}', 'x@example.test', 'owner')`,
    ],
    [
      "forge an audit row",
      `INSERT INTO public.audit_logs (shop_id, event_type, entity_type, entity_id) VALUES ('${SHOP_A}', 'x', 'x', '${ID(1)}')`,
    ],
    [
      "erase audit rows",
      `DELETE FROM public.audit_logs WHERE shop_id = '${SHOP_A}'`,
    ],
    [
      "forge an admin log",
      `INSERT INTO public.admin_logs (category, level, message) VALUES ('x', 'info', 'x')`,
    ],
    [
      "read-write app_settings",
      `UPDATE public.app_settings SET value = '"x"'::jsonb`,
    ],
    [
      "write a subscription",
      `UPDATE public.subscriptions SET status = 'active'`,
    ],
    ["TRUNCATE a table", `TRUNCATE public.sales`],
  ];

  for (const actor of [A_OWNER, A_STAFF]) {
    it(`${actor.name}: none of ${BYPASS.length} direct writes to RPC-only data changes anything`, async () => {
      const fp0 = await fingerprint();
      const leaks: string[] = [];
      for (const [label, sql] of BYPASS) {
        // TRUNCATE has no RETURNING: run it bare.
        const r = sql.startsWith("TRUNCATE")
          ? await as(actor, sql).then((x) =>
              x.error ? { error: x.error } : { n: 1 },
            )
          : await dml(actor, sql);
        if (r.error === undefined && (r.n ?? 0) > 0)
          leaks.push(`${label} -> ${r.n}`);
      }
      expect(leaks).toEqual([]);
      expect(await fingerprint()).toEqual(fp0);
    });
  }

  it("each of those tables is refused by the PRIVILEGE (permission denied), not only by an RLS row filter", async () => {
    const privRefused = [
      "UPDATE public.products SET price = 1",
      "INSERT INTO public.sales (shop_id) VALUES ('" + SHOP_A + "')",
      "UPDATE public.customers SET balance = 1",
      "INSERT INTO public.customer_payments (shop_id, customer_id, amount) VALUES ('" +
        SHOP_A +
        "', '" +
        ID(1) +
        "', 1)",
      "INSERT INTO public.stock_movements (shop_id) VALUES ('" + SHOP_A + "')",
      "UPDATE public.product_variants SET price = 1",
      "UPDATE public.transfers SET status = 'completed'",
      "INSERT INTO public.customer_returns (shop_id, quantity) VALUES ('" +
        SHOP_A +
        "', 1)",
    ];
    for (const sql of privRefused)
      expect((await as(A_OWNER, sql)).error, sql).toMatch(/permission denied/);
  });
});

// ─── 5. Grant invariants over the WHOLE public schema ─────────────────────────
describe("grant invariants on every public table", () => {
  it("anon holds no write privilege anywhere; anon / authenticated hold no TRUNCATE, REFERENCES or TRIGGER", () => {
    const bad: string[] = [];
    for (const [k, v] of Object.entries(after.privs)) {
      const [rel, role] = k.split("|");
      const p = v ? v.split(",") : [];
      if (
        role === "anon" &&
        p.some((x) => ["INSERT", "UPDATE", "DELETE"].includes(x))
      )
        bad.push(`${rel}: anon ${p}`);
      if (
        (role === "anon" || role === "authenticated") &&
        p.some((x) => ["TRUNCATE", "REFERENCES", "TRIGGER"].includes(x))
      ) {
        bad.push(`${rel}: ${role} ${p}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("every authenticated INSERT/UPDATE/DELETE privilege is backed by a permissive policy for that command", async () => {
    await db.asAdmin();
    const rows = await db.query<{ rel: string; cmd: string }>(
      `SELECT c.relname AS rel, x.cmd
         FROM pg_class c
         CROSS JOIN (VALUES ('INSERT','a'), ('UPDATE','w'), ('DELETE','d')) x(cmd, pc)
        WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p')
          AND has_table_privilege('authenticated', c.oid, x.cmd)
          AND NOT EXISTS (
            SELECT 1 FROM pg_policy p
             WHERE p.polrelid = c.oid AND p.polpermissive
               AND p.polcmd IN (x.pc::"char", '*')
               AND (p.polroles = '{0}' OR p.polroles @> ARRAY['authenticated'::regrole::oid]))
        ORDER BY 1, 2`,
    );
    expect(rows).toEqual([]);
  });

  it("the RPC-only tables give authenticated no INSERT / UPDATE / DELETE at all", () => {
    const RPC_ONLY = [
      "products",
      "product_variants",
      "sales",
      "sale_items",
      "customers",
      "customer_payments",
      "customer_returns",
      "stock_movements",
      "inventory_movements",
      "inventory_levels",
      "transfers",
      "transfer_items",
      "stock_transfers",
      "shops",
      "shop_members",
      "shop_invites",
      "audit_logs",
      "admin_logs",
      "app_settings",
      "subscriptions",
      "subscription_plans",
      "mpesa_payments",
    ];
    for (const t of RPC_ONLY) {
      const p = after.privs[`${t}|authenticated`] ?? "";
      expect(
        p.split(",").filter((x) => ["INSERT", "UPDATE", "DELETE"].includes(x)),
        t,
      ).toEqual([]);
    }
  });

  it("RLS is enabled on every public table", async () => {
    await db.asAdmin();
    const rows = await db.query<{ relname: string }>(
      `SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r','p') AND NOT relrowsecurity`,
    );
    expect(rows).toEqual([]);
  });

  it("no public view lacks security_invoker (a view runs with its owner's rights otherwise)", async () => {
    await db.asAdmin();
    const rows = await db.query<{ relname: string }>(
      `SELECT relname FROM pg_class
        WHERE relnamespace = 'public'::regnamespace AND relkind = 'v'
          AND NOT COALESCE(reloptions @> ARRAY['security_invoker=true'], false)`,
    );
    expect(rows).toEqual([]);
  });

  it("no materialized view in public is readable by API roles", async () => {
    await db.asAdmin();
    const rows = await db.query<{ relname: string }>(
      `SELECT relname FROM pg_class
        WHERE relnamespace = 'public'::regnamespace AND relkind = 'm'
          AND (has_table_privilege('anon', oid, 'SELECT') OR has_table_privilege('authenticated', oid, 'SELECT'))`,
    );
    expect(rows).toEqual([]);
  });

  it("the policies that reference auth.uid() refuse an anonymous caller (NULL uid never grants access)", async () => {
    // Every SELECT policy on a tenant table, evaluated for anon, returns nothing.
    for (const spec of SPECS)
      expect(await visibleIds(ANON, spec.t), spec.t).toEqual([]);
  });
});

// ─── 6. What the migration changed, exactly ───────────────────────────────────
describe("scope of the migration", () => {
  it("dropped exactly two policies and added none", () => {
    const dropped = before.policies
      .filter((p) => !after.policies.includes(p))
      .sort();
    const added = after.policies.filter((p) => !before.policies.includes(p));
    expect(added).toEqual([]);
    expect(dropped).toEqual([
      "profiles|users can insert own profile|a",
      "shop_members|authenticated users can join a shop as staff|a",
    ]);
  });

  it("changed no function body, ACL or search_path", () => {
    expect(after.fnAcl).toEqual(before.fnAcl);
  });

  it("never reduced service_role's table privileges", () => {
    for (const [k, v] of Object.entries(before.privs)) {
      if (k.endsWith("|service_role")) expect(after.privs[k], k).toBe(v);
    }
  });

  it("never touched SELECT for authenticated except mv_sales_daily", () => {
    for (const [k, v] of Object.entries(before.privs)) {
      if (!k.endsWith("|authenticated")) continue;
      const had = v.split(",").includes("SELECT");
      const has = (after.privs[k] ?? "").split(",").includes("SELECT");
      if (k.startsWith("mv_sales_daily|")) expect(has, k).toBe(false);
      else expect(has, k).toBe(had);
    }
  });

  it("anon keeps SELECT everywhere it had it (RLS answers)", () => {
    for (const [k, v] of Object.entries(before.privs)) {
      if (
        !k.endsWith("|anon") ||
        k.startsWith("mv_sales_daily|") ||
        k.startsWith("products_staff_view|")
      )
        continue;
      expect((after.privs[k] ?? "").split(",").includes("SELECT"), k).toBe(
        v.split(",").includes("SELECT"),
      );
    }
  });
});

// ─── 7. The migration file itself ─────────────────────────────────────────────
describe("the migration file", () => {
  it("is idempotent", async () => {
    await db.exec(readMigration(MIGRATION).sql);
    const again = await snapshot();
    expect(again.privs).toEqual(after.privs);
    expect(again.policies).toEqual(after.policies);
  });

  it("is atomic: a failure before COMMIT leaves view, grants and policies as they were", async () => {
    const fresh = await fullChainDb({ before: MIGRATION });
    try {
      const err = await fresh.tryExec(
        withInjectedFailureBeforeCommit(readMigration(MIGRATION).sql),
      );
      expect(err).toMatch(/division by zero/);
      const s = await fresh.one<{
        view_anon: boolean;
        mv_anon: boolean;
        pol: number;
        opts: string | null;
      }>(
        `SELECT has_table_privilege('anon', 'public.products_staff_view', 'SELECT') AS view_anon,
                has_table_privilege('anon', 'public.mv_sales_daily', 'SELECT') AS mv_anon,
                (SELECT count(*)::int FROM pg_policy WHERE polname = 'authenticated users can join a shop as staff') AS pol,
                (SELECT reloptions::text FROM pg_class WHERE oid = 'public.products_staff_view'::regclass) AS opts`,
      );
      expect(s).toEqual({ view_anon: true, mv_anon: true, pol: 1, opts: null });
    } finally {
      await fresh.close();
    }
  });

  it("refuses to run, changing nothing, when a relation it names is missing", async () => {
    const fresh = await fullChainDb({ before: MIGRATION });
    try {
      await fresh.exec("DROP VIEW public.products_staff_view");
      const err = await fresh.tryExec(readMigration(MIGRATION).sql);
      expect(err).toMatch(
        /Precondition failed: public\.products_staff_view does not exist/,
      );
      const s = await fresh.one<{ mv_anon: boolean }>(
        `SELECT has_table_privilege('anon', 'public.mv_sales_daily', 'SELECT') AS mv_anon`,
      );
      expect(s.mv_anon).toBe(true);
    } finally {
      await fresh.close();
    }
  });
});
