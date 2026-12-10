/**
 * 20261126100000_fail_closed_missing_profile_authorization.sql
 *
 * A caller with NO profiles row used to skip authorization guards:
 * "SELECT COALESCE(is_admin,false) INTO v ... FROM profiles WHERE id = auth.uid()"
 * leaves v NULL when there is no row, so "IF NOT v AND NOT <member/owner>" was
 * NULL and the guard never raised. Affected: manage_product, bulk_delete_products.
 * setup_owner_shop had the same defect without a session ("p_user_id !=
 * auth.uid()" is NULL for anon).
 *
 * Two databases are built from the REAL migration files:
 *   BEFORE - the previous bodies (20261124100000 manage_product, 20261028181500
 *            bulk_delete_products, 060 setup_owner_shop): proves the bypass is
 *            real, so the AFTER assertions are not vacuous;
 *   AFTER  - the same plus the migration under test.
 * Every user is created through the RPC callers' view: a user "without a
 * profile" has an auth.users row and ZERO profiles rows (asserted).
 *
 * Limits: PGlite does not model Supabase's real privilege defaults or the
 * signup trigger; this proves the function logic, not the production database.
 *
 * Run with: npm run test:db
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  TestDb,
  featureMigrations,
  readMigration,
  ID,
  U_A,
  U_B,
  SHOP_A,
  R_FRONT,
} from "./harness";

const PRICE_GATE = "20261124100000_manage_product_owner_only_prices.sql";
const BULK_SRC = "20261028181500_hard_delete_products_and_low_stock_fix.sql";
const SETUP_SRC = "060_enforce_shop_limits_in_setup.sql";
const FIX = "20261126100000_fail_closed_missing_profile_authorization.sql";

const U_OWNER = ID(3); // owner of SHOP A, has a profile
const U_ADM = ID(6); // platform admin, member of no shop
const U_NP = ID(7); // NO profile, member of no shop
const U_NP_STAFF = ID(8); // NO profile, staff of SHOP A
const U_NP_OWNER = ID(9); // NO profile, owner of SHOP A
const U_VICTIM = ID(12); // has a profile, no shop yet
const U_STAFF = U_A; // staff of SHOP A, has a profile

const norm = (s: string) => s.replace(/\r\n/g, "\n");

function cut(src: string, start: string, end: string): string {
  const s = src.indexOf(start);
  if (s < 0) throw new Error(`${start} not found`);
  const e = src.indexOf(end, s);
  if (e < 0) throw new Error(`${end} not found after ${start}`);
  return src.slice(s, e + end.length);
}

const OLD_BULK = cut(
  norm(readMigration(BULK_SRC).sql),
  "CREATE OR REPLACE FUNCTION public.bulk_delete_products(",
  "$$ LANGUAGE plpgsql SECURITY DEFINER;",
);
const OLD_SETUP = cut(
  norm(readMigration(SETUP_SRC).sql),
  "CREATE OR REPLACE FUNCTION public.setup_owner_shop(",
  "$$ LANGUAGE plpgsql SECURITY DEFINER;",
);

interface Outcome {
  value?: unknown;
  error?: string;
  code?: string;
}

class Env {
  constructor(readonly db: TestDb) {}

  async call(
    user: string | null,
    sql: string,
    params: unknown[] = [],
  ): Promise<Outcome> {
    await this.db.asUser(user);
    try {
      const rows = await this.db.query<{ r: unknown }>(sql, params);
      return { value: rows[0]?.r };
    } catch (e) {
      await this.db.exec("ROLLBACK").catch(() => undefined);
      const err = e as { message: string; code?: string };
      return { error: err.message, code: err.code };
    } finally {
      await this.db.asAdmin();
    }
  }

  manage(user: string | null, op: string, payload: Record<string, unknown>) {
    return this.call(user, "SELECT public.manage_product($1, $2::jsonb) AS r", [
      op,
      JSON.stringify(payload),
    ]);
  }
  bulk(user: string | null, shop: string, ids: string[]) {
    return this.call(
      user,
      "SELECT public.bulk_delete_products($1::uuid, $2::uuid[]) AS r",
      [shop, ids],
    );
  }
  setup(user: string | null, target: string, name = "Evil Shop") {
    return this.call(
      user,
      "SELECT public.setup_owner_shop($1::uuid, $2, $3, $4) AS r",
      [target, name, "addr", "Renamed By Attacker"],
    );
  }

  async seedProduct(
    id: string,
    price = 100,
    shop = SHOP_A,
    room: string | null = R_FRONT,
  ) {
    await this.db.asAdmin();
    await this.db.exec(
      `INSERT INTO public.products (id, shop_id, room_id, name, sku, price, quantity)
       VALUES ('${id}', '${shop}', ${room ? `'${room}'` : "NULL"}, 'P-${id.slice(-4)}', 'SK-${id.slice(-4)}', ${price}, 0)`,
    );
  }
  async product(id: string) {
    return (
      await this.db.query<{
        price: string;
        is_archived: boolean;
        shop_id: string;
      }>(
        `SELECT price::text, is_archived, shop_id FROM public.products WHERE id = '${id}'`,
      )
    )[0];
  }
  async count(sql: string) {
    await this.db.asAdmin();
    return Number((await this.db.one<{ n: number }>(sql)).n);
  }
  /** Fingerprint of every table any of the three functions can write. */
  async snapshot(): Promise<string> {
    await this.db.asAdmin();
    const tables = [
      "products",
      "inventory_levels",
      "stock_movements",
      "inventory_movements",
      "shops",
      "shop_members",
      "rooms",
      "profiles",
      "shop_notifications",
    ];
    const parts: string[] = [];
    for (const t of tables) {
      const r = await this.db.one<{ s: string }>(
        `SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS s FROM public.${t} x`,
      );
      parts.push(`${t}:${r.s}`);
    }
    return parts.join(",");
  }
  async attrs() {
    await this.db.asAdmin();
    return this.db.query<{
      sig: string;
      secdef: boolean;
      cfg: string | null;
      acl: string | null;
      owner: string;
    }>(
      `SELECT p.oid::regprocedure::text AS sig, p.prosecdef AS secdef, p.proconfig::text AS cfg,
              p.proacl::text AS acl, pg_get_userbyid(p.proowner) AS owner
         FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace
          AND p.proname IN ('manage_product', 'bulk_delete_products', 'setup_owner_shop')
        ORDER BY 1`,
    );
  }
}

async function buildEnv(withFix: boolean): Promise<Env> {
  const db = await TestDb.create(featureMigrations());
  await db.asAdmin();
  await db.exec(
    `ALTER TABLE public.products
       ADD COLUMN IF NOT EXISTS is_archived boolean NOT NULL DEFAULT false,
       ADD COLUMN IF NOT EXISTS archived_at timestamptz,
       ADD COLUMN IF NOT EXISTS archive_reason text,
       ADD COLUMN IF NOT EXISTS price numeric NOT NULL DEFAULT 0;
     CREATE TABLE IF NOT EXISTS public.shop_notifications (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), shop_id uuid, title text, message text);
     CREATE TABLE public.profiles (id uuid PRIMARY KEY, is_admin boolean DEFAULT false, shop_id uuid, role text, full_name text);
     -- setup_owner_shop (060) needs these pre-feature objects
     ALTER TABLE public.shops ADD COLUMN IF NOT EXISTS address text;
     ALTER TABLE public.shops ALTER COLUMN id SET DEFAULT gen_random_uuid();
     ALTER TABLE public.rooms ALTER COLUMN id SET DEFAULT gen_random_uuid();
     CREATE TABLE public.subscription_plans (id uuid PRIMARY KEY, max_shops integer);
     CREATE TABLE public.subscriptions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, plan_id uuid);
     INSERT INTO auth.users VALUES ('${U_OWNER}'), ('${U_ADM}'), ('${U_NP}'), ('${U_NP_STAFF}'), ('${U_NP_OWNER}'), ('${U_VICTIM}');
     -- U_NP, U_NP_STAFF, U_NP_OWNER deliberately get NO profiles row.
     INSERT INTO public.profiles (id, is_admin, full_name) VALUES
       ('${U_A}', false, 'Staff A'), ('${U_B}', false, 'Owner B'), ('${U_OWNER}', false, 'Owner A'),
       ('${U_ADM}', true, 'Admin'), ('${U_VICTIM}', false, 'Victim');
     INSERT INTO public.shop_members VALUES
       ('${SHOP_A}', '${U_OWNER}', 'owner'),
       ('${SHOP_A}', '${U_NP_STAFF}', 'staff'),
       ('${SHOP_A}', '${U_NP_OWNER}', 'owner');
     REVOKE UPDATE ON public.profiles FROM PUBLIC, anon, authenticated;`,
  );
  // The previous manage_product, then the previous bulk_delete_products and
  // setup_owner_shop: the definitions that are deployed before the fix.
  expect(
    await db.tryExec(readMigration(PRICE_GATE).sql),
    "price gate migration must apply",
  ).toBeNull();
  await db.exec(OLD_BULK);
  await db.exec(OLD_SETUP);
  const env = new Env(db);
  if (withFix)
    expect(
      await db.tryExec(readMigration(FIX).sql),
      "fix migration must apply",
    ).toBeNull();
  return env;
}

// ─── BEFORE: the bypass is real ───────────────────────────────────────────────

describe("BEFORE the fix (previous bodies): the bypass is real", () => {
  let env: Env;
  beforeAll(async () => {
    env = await buildEnv(false);
  }, 120_000);
  afterAll(async () => env?.db.close());

  it("the test users really have no profiles row", async () => {
    for (const u of [U_NP, U_NP_STAFF, U_NP_OWNER]) {
      expect(
        await env.count(
          `SELECT count(*) AS n FROM public.profiles WHERE id = '${u}'`,
        ),
      ).toBe(0);
      expect(
        await env.count(
          `SELECT count(*) AS n FROM auth.users WHERE id = '${u}'`,
        ),
      ).toBe(1);
    }
  });

  it("manage_product: a no-profile NON-MEMBER archives and hard-deletes another shop's product, and prices a new one", async () => {
    await env.seedProduct(ID(5001));
    const archive = await env.manage(U_NP, "ARCHIVE", {
      id: ID(5001),
      shop_id: SHOP_A,
    });
    expect(archive.error, JSON.stringify(archive)).toBeUndefined();
    expect((await env.product(ID(5001))).is_archived).toBe(true);

    const insert = await env.manage(U_NP, "INSERT", {
      id: ID(5002),
      shop_id: SHOP_A,
      room_id: R_FRONT,
      name: "Planted",
      sku: "X",
      price: 999,
    });
    expect(insert.error, JSON.stringify(insert)).toBeUndefined();
    expect(Number((await env.product(ID(5002))).price)).toBe(999);

    const del = await env.manage(U_NP, "DELETE", {
      id: ID(5001),
      shop_id: SHOP_A,
    });
    expect(del.error, JSON.stringify(del)).toBeUndefined();
    expect(await env.product(ID(5001))).toBeUndefined();
  });

  it("manage_product: a no-profile STAFF member passes the owner-only checks and the explicit price refusal is skipped", async () => {
    await env.seedProduct(ID(5003));
    expect(
      (
        await env.manage(U_NP_STAFF, "ARCHIVE", {
          id: ID(5003),
          shop_id: SHOP_A,
        })
      ).error,
    ).toBeUndefined();
    expect((await env.product(ID(5003))).is_archived).toBe(true);
    // A staff member WITH a profile is refused here ("Only owners can change prices").
    const priced = await env.manage(U_NP_STAFF, "UPDATE", {
      id: ID(5003),
      shop_id: SHOP_A,
      price: 1,
    });
    expect(priced.error, JSON.stringify(priced)).toBeUndefined();
    // (the stored price stays 100: the CASE in the UPDATE takes its ELSE on NULL)
    expect(Number((await env.product(ID(5003))).price)).toBe(100);
  });

  it("bulk_delete_products: a no-profile non-member deletes another shop's products", async () => {
    await env.seedProduct(ID(5010));
    const r = await env.bulk(U_NP, SHOP_A, [ID(5010)]);
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    expect(await env.product(ID(5010))).toBeUndefined();
  });

  it("setup_owner_shop: an anonymous caller makes any user the owner of a new shop and rewrites their profile", async () => {
    const r = await env.setup(null, U_VICTIM);
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    const prof = await env.db.one<{
      full_name: string;
      role: string;
      shop_id: string;
    }>(
      `SELECT full_name, role, shop_id FROM public.profiles WHERE id = '${U_VICTIM}'`,
    );
    expect(prof.full_name).toBe("Renamed By Attacker");
    expect(prof.role).toBe("owner");
    expect(prof.shop_id).toBeTruthy();
  });
});

// ─── AFTER: fail closed, legitimate access intact ─────────────────────────────

describe("AFTER the fix", () => {
  let env: Env;
  beforeAll(async () => {
    env = await buildEnv(true);
  }, 120_000);
  afterAll(async () => env?.db.close());

  it("the migration is the one in place", async () => {
    const rows = await env.db.query<{ fn: string; ok: boolean }>(
      `SELECT proname AS fn, position('missing-profile' in prosrc) > 0 OR position('COALESCE(v_caller_is_admin, false)' in prosrc) > 0 AS ok
         FROM pg_proc WHERE pronamespace = 'public'::regnamespace
          AND proname IN ('manage_product', 'bulk_delete_products', 'setup_owner_shop')`,
    );
    expect(rows).toHaveLength(3);
    for (const r of rows) expect(r.ok, r.fn).toBe(true);
    for (const u of [U_NP, U_NP_STAFF, U_NP_OWNER]) {
      expect(
        await env.count(
          `SELECT count(*) AS n FROM public.profiles WHERE id = '${u}'`,
        ),
      ).toBe(0);
    }
  });

  describe("manage_product", () => {
    it("no profile + not a member: every operation is refused with 42501 and nothing changes", async () => {
      await env.seedProduct(ID(6001));
      const before = await env.snapshot();
      const ops: Array<[string, Record<string, unknown>]> = [
        [
          "INSERT",
          {
            id: ID(6002),
            shop_id: SHOP_A,
            room_id: R_FRONT,
            name: "x",
            sku: "x",
            price: 500,
          },
        ],
        [
          "INSERT",
          {
            id: ID(6003),
            shop_id: SHOP_A,
            room_id: R_FRONT,
            name: "x",
            sku: "x",
          },
        ],
        ["UPDATE", { id: ID(6001), shop_id: SHOP_A, price: 1, name: "hacked" }],
        ["ARCHIVE", { id: ID(6001), shop_id: SHOP_A }],
        ["RESTORE", { id: ID(6001), shop_id: SHOP_A }],
        ["DELETE", { id: ID(6001), shop_id: SHOP_A }],
      ];
      for (const [op, payload] of ops) {
        const r = await env.manage(U_NP, op, payload);
        expect(r.code, `${op}: ${JSON.stringify(r)}`).toBe("42501");
        expect(r.error, op).toBe("Not authorized");
      }
      expect(await env.snapshot()).toBe(before);
      expect(Number((await env.product(ID(6001))).price)).toBe(100);
    });

    it("no profile + staff member: owner-only operations and prices are refused, nothing changes", async () => {
      await env.seedProduct(ID(6010));
      const before = await env.snapshot();
      expect(
        (
          await env.manage(U_NP_STAFF, "ARCHIVE", {
            id: ID(6010),
            shop_id: SHOP_A,
          })
        ).error,
      ).toBe("Only owners can archive products");
      expect(
        (
          await env.manage(U_NP_STAFF, "RESTORE", {
            id: ID(6010),
            shop_id: SHOP_A,
          })
        ).error,
      ).toBe("Only owners can restore products");
      expect(
        (
          await env.manage(U_NP_STAFF, "DELETE", {
            id: ID(6010),
            shop_id: SHOP_A,
          })
        ).error,
      ).toBe("Only owners can delete products");
      expect(
        (
          await env.manage(U_NP_STAFF, "UPDATE", {
            id: ID(6010),
            shop_id: SHOP_A,
            price: 1,
          })
        ).error,
      ).toBe("Only owners can change prices");
      expect(
        (
          await env.manage(U_NP_STAFF, "INSERT", {
            id: ID(6011),
            shop_id: SHOP_A,
            room_id: R_FRONT,
            name: "x",
            sku: "x",
            price: 50,
          })
        ).error,
      ).toBe("Only owners can set prices");
      expect(await env.snapshot()).toBe(before);
      expect(Number((await env.product(ID(6010))).price)).toBe(100);
    });

    it("no profile + staff member keeps ordinary staff rights (price-free insert and edit)", async () => {
      const ins = await env.manage(U_NP_STAFF, "INSERT", {
        id: ID(6012),
        shop_id: SHOP_A,
        room_id: R_FRONT,
        name: "staff made",
        sku: "S",
      });
      expect(ins.error, JSON.stringify(ins)).toBeUndefined();
      const upd = await env.manage(U_NP_STAFF, "UPDATE", {
        id: ID(6012),
        shop_id: SHOP_A,
        name: "renamed",
      });
      expect(upd.error, JSON.stringify(upd)).toBeUndefined();
    });

    it("no profile + OWNER of the shop still succeeds: the fix does not require a profile", async () => {
      await env.seedProduct(ID(6020));
      expect(
        (
          await env.manage(U_NP_OWNER, "INSERT", {
            id: ID(6021),
            shop_id: SHOP_A,
            room_id: R_FRONT,
            name: "o",
            sku: "o",
            price: 250,
          })
        ).error,
      ).toBeUndefined();
      expect(Number((await env.product(ID(6021))).price)).toBe(250);
      expect(
        (
          await env.manage(U_NP_OWNER, "UPDATE", {
            id: ID(6020),
            shop_id: SHOP_A,
            price: 120,
          })
        ).error,
      ).toBeUndefined();
      expect(
        (
          await env.manage(U_NP_OWNER, "ARCHIVE", {
            id: ID(6020),
            shop_id: SHOP_A,
          })
        ).error,
      ).toBeUndefined();
      expect(
        (
          await env.manage(U_NP_OWNER, "RESTORE", {
            id: ID(6020),
            shop_id: SHOP_A,
          })
        ).error,
      ).toBeUndefined();
      expect(
        (
          await env.manage(U_NP_OWNER, "DELETE", {
            id: ID(6020),
            shop_id: SHOP_A,
          })
        ).error,
      ).toBeUndefined();
      expect(await env.product(ID(6020))).toBeUndefined();
    });

    it("staff WITH a profile: owner-only operations stay refused; price-free work stays allowed", async () => {
      await env.seedProduct(ID(6030));
      const before = await env.snapshot();
      expect(
        (
          await env.manage(U_STAFF, "ARCHIVE", {
            id: ID(6030),
            shop_id: SHOP_A,
          })
        ).error,
      ).toBe("Only owners can archive products");
      expect(
        (await env.manage(U_STAFF, "DELETE", { id: ID(6030), shop_id: SHOP_A }))
          .error,
      ).toBe("Only owners can delete products");
      expect(
        (
          await env.manage(U_STAFF, "UPDATE", {
            id: ID(6030),
            shop_id: SHOP_A,
            price: 1,
          })
        ).error,
      ).toBe("Only owners can change prices");
      expect(await env.snapshot()).toBe(before);
      expect(
        (
          await env.manage(U_STAFF, "UPDATE", {
            id: ID(6030),
            shop_id: SHOP_A,
            name: "ok",
          })
        ).error,
      ).toBeUndefined();
    });

    it("owner of ANOTHER shop (with a profile) cannot touch this shop", async () => {
      await env.seedProduct(ID(6040));
      const before = await env.snapshot();
      for (const op of ["ARCHIVE", "DELETE", "UPDATE"]) {
        const r = await env.manage(U_B, op, {
          id: ID(6040),
          shop_id: SHOP_A,
          price: 1,
        });
        expect(r.error, op).toBe("Not authorized");
      }
      expect(await env.snapshot()).toBe(before);
    });

    it("owner with a profile succeeds on every operation", async () => {
      await env.seedProduct(ID(6050));
      expect(
        (
          await env.manage(U_OWNER, "UPDATE", {
            id: ID(6050),
            shop_id: SHOP_A,
            price: 175,
          })
        ).error,
      ).toBeUndefined();
      expect(Number((await env.product(ID(6050))).price)).toBe(175);
      expect(
        (
          await env.manage(U_OWNER, "ARCHIVE", {
            id: ID(6050),
            shop_id: SHOP_A,
          })
        ).error,
      ).toBeUndefined();
      expect(
        (await env.manage(U_OWNER, "DELETE", { id: ID(6050), shop_id: SHOP_A }))
          .error,
      ).toBeUndefined();
    });

    it("platform admin (is_admin = true, member of no shop) keeps every permission on any shop", async () => {
      await env.seedProduct(ID(6060));
      expect(
        (
          await env.manage(U_ADM, "INSERT", {
            id: ID(6061),
            shop_id: SHOP_A,
            room_id: R_FRONT,
            name: "adm",
            sku: "a",
            price: 300,
          })
        ).error,
      ).toBeUndefined();
      expect(
        (
          await env.manage(U_ADM, "UPDATE", {
            id: ID(6060),
            shop_id: SHOP_A,
            price: 55,
          })
        ).error,
      ).toBeUndefined();
      expect(Number((await env.product(ID(6060))).price)).toBe(55);
      expect(
        (await env.manage(U_ADM, "ARCHIVE", { id: ID(6060), shop_id: SHOP_A }))
          .error,
      ).toBeUndefined();
      expect(
        (await env.manage(U_ADM, "DELETE", { id: ID(6060), shop_id: SHOP_A }))
          .error,
      ).toBeUndefined();
    });

    it("anonymous callers are refused", async () => {
      const r = await env.manage(null, "DELETE", {
        id: ID(6001),
        shop_id: SHOP_A,
      });
      expect(r.error).toBe("Unauthenticated");
    });
  });

  describe("bulk_delete_products", () => {
    it("no profile + not a member: refused with 42501, nothing is deleted", async () => {
      await env.seedProduct(ID(7001));
      await env.seedProduct(ID(7002));
      const before = await env.snapshot();
      const r = await env.bulk(U_NP, SHOP_A, [ID(7001), ID(7002)]);
      expect(r.code).toBe("42501");
      expect(r.error).toBe("Only owners can bulk delete products");
      expect(await env.snapshot()).toBe(before);
    });

    it("no profile + staff, and staff with a profile: refused, nothing is deleted", async () => {
      await env.seedProduct(ID(7010));
      const before = await env.snapshot();
      for (const u of [U_NP_STAFF, U_STAFF]) {
        const r = await env.bulk(u, SHOP_A, [ID(7010)]);
        expect(r.error, u).toBe("Only owners can bulk delete products");
        expect(r.code).toBe("42501");
      }
      expect(await env.snapshot()).toBe(before);
    });

    it("owner of another shop is refused for this shop", async () => {
      await env.seedProduct(ID(7011));
      const before = await env.snapshot();
      expect((await env.bulk(U_B, SHOP_A, [ID(7011)])).error).toBe(
        "Only owners can bulk delete products",
      );
      expect(await env.snapshot()).toBe(before);
    });

    it("owner with a profile, owner WITHOUT a profile, and the platform admin still succeed", async () => {
      for (const [i, u] of [U_OWNER, U_NP_OWNER, U_ADM].entries()) {
        const id = ID(7020 + i);
        await env.seedProduct(id);
        const r = await env.bulk(u, SHOP_A, [id]);
        expect(r.error, `${u}: ${JSON.stringify(r)}`).toBeUndefined();
        expect(await env.product(id)).toBeUndefined();
      }
    });

    it("anonymous callers are refused", async () => {
      expect((await env.bulk(null, SHOP_A, [ID(7001)])).error).toBe(
        "Unauthenticated",
      );
    });
  });

  describe("setup_owner_shop", () => {
    const shopCount = () => env.count("SELECT count(*) AS n FROM public.shops");

    it("anonymous caller targeting a user id is refused; no shop, membership, room or profile change", async () => {
      const before = await env.snapshot();
      const r = await env.setup(null, U_VICTIM);
      expect(r.code).toBe("42501");
      expect(r.error).toBe("Unauthenticated");
      expect(await env.snapshot()).toBe(before);
    });

    it("a signed-in user targeting ANOTHER user is refused; nothing changes", async () => {
      const before = await env.snapshot();
      const r = await env.setup(U_B, U_VICTIM);
      expect(r.code).toBe("42501");
      expect(r.error).toBe("Cannot setup shop for another user");
      expect(await env.snapshot()).toBe(before);
    });

    it("a user setting up their OWN shop still works: shop, owner membership, main room, profile", async () => {
      const shops0 = await shopCount();
      const r = await env.setup(U_VICTIM, U_VICTIM, "Victim Shop");
      expect(r.error, JSON.stringify(r)).toBeUndefined();
      expect(await shopCount()).toBe(shops0 + 1);
      const shopId = r.value as string;
      expect(
        await env.count(
          `SELECT count(*) AS n FROM public.shop_members WHERE shop_id = '${shopId}' AND user_id = '${U_VICTIM}' AND role = 'owner'`,
        ),
      ).toBe(1);
      expect(
        await env.count(
          `SELECT count(*) AS n FROM public.rooms WHERE shop_id = '${shopId}'`,
        ),
      ).toBe(1);
      const prof = await env.db.one<{ role: string; shop_id: string }>(
        `SELECT role, shop_id FROM public.profiles WHERE id = '${U_VICTIM}'`,
      );
      expect(prof).toEqual({ role: "owner", shop_id: shopId });
    });

    it("the plan shop limit is still enforced for the real user (second setup refused)", async () => {
      const before = await env.snapshot();
      const r = await env.setup(U_VICTIM, U_VICTIM, "Second Shop");
      expect(r.error).toBe("shop_limit_reached");
      expect(await env.snapshot()).toBe(before);
    });
  });

  describe("function attributes", () => {
    it("signatures, SECURITY DEFINER, search_path settings, owner and grants are exactly what the previous bodies had", async () => {
      const before = await (async () => {
        const e = await buildEnv(false);
        const a = await e.attrs();
        await e.db.close();
        return a;
      })();
      const after = await env.attrs();
      expect(after).toEqual(before);
      expect(after.map((a) => a.sig)).toEqual([
        "bulk_delete_products(uuid,uuid[])",
        "manage_product(text,jsonb)",
        "setup_owner_shop(uuid,text,text,text)",
      ]);
      expect(after.every((a) => a.secdef)).toBe(true);
      expect(
        after.find((a) => a.sig.startsWith("manage_product"))!.cfg,
      ).toContain("search_path=public");
    }, 120_000);

    it("re-applying the migration is harmless", async () => {
      const before = await env.attrs();
      expect(await env.db.tryExec(readMigration(FIX).sql)).toBeNull();
      expect(await env.attrs()).toEqual(before);
    });
  });
});

// ─── Preservation: only the documented lines changed ──────────────────────────

describe("the migration changes the three bodies only by its marked blocks", () => {
  const NEW = norm(readMigration(FIX).sql);
  const fnBlock = (src: string, name: string, end: string) =>
    cut(src, `CREATE OR REPLACE FUNCTION public.${name}(`, end);
  const code = (t: string) =>
    t
      .split("\n")
      .map((l) => l.trim().replace(/\s+/g, " "))
      .filter((l) => l && !l.startsWith("--"));
  const strip = (t: string) =>
    t.replace(
      / *-- \[missing-profile:begin\][\s\S]*?-- \[missing-profile:end\]\n/g,
      "",
    );
  const tally = (a: string[]) =>
    a.reduce(
      (m, l) => m.set(l, (m.get(l) ?? 0) + 1),
      new Map<string, number>(),
    );
  const diff = (oldT: string, newT: string) => {
    const o = tally(code(oldT));
    const n = tally(code(strip(newT)));
    const removed = [...o].flatMap(([l, c]) =>
      Array(Math.max(0, c - (n.get(l) ?? 0))).fill(l),
    );
    const added = [...n].flatMap(([l, c]) =>
      Array(Math.max(0, c - (o.get(l) ?? 0))).fill(l),
    );
    return { removed, added };
  };

  it("manage_product: identical to 20261124100000 outside the marked block", () => {
    const oldFn = fnBlock(
      norm(readMigration(PRICE_GATE).sql),
      "manage_product",
      "\n$$;",
    );
    const newFn = fnBlock(NEW, "manage_product", "\n$$;");
    expect(diff(oldFn, newFn)).toEqual({ removed: [], added: [] });
    expect(newFn).toContain(
      "v_caller_is_admin := COALESCE(v_caller_is_admin, false);",
    );
  });

  it("bulk_delete_products: identical to 20261028181500 outside the marked block", () => {
    const newFn = fnBlock(
      NEW,
      "bulk_delete_products",
      "$$ LANGUAGE plpgsql SECURITY DEFINER;",
    );
    expect(diff(OLD_BULK, newFn)).toEqual({ removed: [], added: [] });
    expect(newFn).toContain(
      "v_caller_is_admin := COALESCE(v_caller_is_admin, false);",
    );
  });

  it("setup_owner_shop: identical to 060 except the replaced NULL-able guard", () => {
    const newFn = fnBlock(
      NEW,
      "setup_owner_shop",
      "$$ LANGUAGE plpgsql SECURITY DEFINER;",
    );
    expect(diff(OLD_SETUP, newFn)).toEqual({
      removed: [
        "IF p_user_id != auth.uid() THEN",
        "RAISE EXCEPTION 'Cannot setup shop for another user' USING ERRCODE = '42501';",
        "END IF;",
      ],
      added: [],
    });
    expect(newFn).toContain("IF p_user_id IS DISTINCT FROM auth.uid() THEN");
    expect(newFn).toContain("IF auth.uid() IS NULL THEN");
  });

  it("is one transaction and creates no other object", () => {
    expect(NEW).toMatch(/\nBEGIN;\n[\s\S]*\nCOMMIT;\n$/);
    expect(
      [...NEW.matchAll(/CREATE OR REPLACE FUNCTION public\.(\w+)\(/g)].map(
        (m) => m[1],
      ),
    ).toEqual(["manage_product", "bulk_delete_products", "setup_owner_shop"]);
    expect(NEW).not.toMatch(
      /\b(GRANT|REVOKE|DROP|ALTER TABLE|CREATE TABLE|CREATE POLICY)\b/,
    );
  });
});
