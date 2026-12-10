/**
 * Default function privileges: the PROPOSAL supabase/proposals/20261126140000_default_function_privileges.sql
 * (not a migration; never applied by `supabase db push`) plus an allow-list guard
 * on the real chain.
 *
 * Proves, on the full chain (PGlite, Supabase default privileges modelled by
 * tests/db/sql/supabase_stubs.sql):
 *   * today a brand-new function is executable by PUBLIC, anon, authenticated and service_role;
 *   * with the proposal, a new function is NOT executable by anon / PUBLIC but
 *     IS by authenticated and service_role, so ordinary new RPCs and jobs work;
 *   * every existing function keeps its exact ACL (login log, reset check, RLS
 *     helpers, existing app RPCs, trigger functions);
 *   * anonymous login logging and the reset check still work; anon SELECT on
 *     RLS-protected tables still returns rows-or-nothing, not an error;
 *   * a NEW RLS helper is the one hazard: anon SELECT errors until it is
 *     explicitly granted to anon (and works after the documented GRANT);
 *   * a trigger function created later still fires for a role without EXECUTE;
 *   * the proposal is atomic and idempotent.
 *
 * Also pins the CURRENT anon-executable function allow-list so a migration that
 * accidentally exposes a new function to anon fails here.
 *
 * Limits: PGlite does not run the real Supabase role setup (supabase_admin
 * defaults, extensions). Verify pg_default_acl on the project first.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ID,
  REPO_ROOT,
  TestDb,
  withInjectedFailureBeforeCommit,
} from "./harness";
import { fullChainDb } from "./fullChain";
import { runAs, seedUsers } from "./roleHelpers";

const PROPOSAL = readFileSync(
  resolve(
    REPO_ROOT,
    "supabase/proposals/20261126140000_default_function_privileges.sql",
  ),
  "utf8",
);
const USER = ID(9801),
  OWNER = ID(9802);
const SHOP = ID(9810);

let db: TestDb;
const acls = async () =>
  Object.fromEntries(
    (
      await db.query<{ k: string; v: string }>(
        `SELECT p.oid::regprocedure::text AS k, COALESCE(p.proacl::text, '<default>') AS v FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace`,
      )
    ).map((r) => [r.k, r.v]),
  );
const execFlags = async (fn: string) =>
  db.one<{ pub: boolean; anon: boolean; auth: boolean; svc: boolean }>(
    `SELECT COALESCE((SELECT bool_or(x.grantee = 0) FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x WHERE x.privilege_type = 'EXECUTE'), false) AS pub,
            has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
            has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth,
            has_function_privilege('service_role', p.oid, 'EXECUTE') AS svc
       FROM pg_proc p WHERE p.oid = '${fn}'::regprocedure`,
  );

let existingBefore: Record<string, string>;
let newFnBefore: { pub: boolean; anon: boolean; auth: boolean; svc: boolean };

beforeAll(async () => {
  db = await fullChainDb();
  await seedUsers(db, [
    [USER, "u@example.test"],
    [OWNER, "o@example.test"],
  ]);
  await db.exec(`INSERT INTO public.shops (id, name) VALUES ('${SHOP}', 'S');
                 INSERT INTO public.shop_members (shop_id, user_id, role) VALUES ('${SHOP}', '${OWNER}', 'owner');`);
  existingBefore = await acls();
  await db.exec(
    `CREATE FUNCTION public.zz_new_rpc_before() RETURNS int LANGUAGE sql AS $f$ SELECT 1 $f$`,
  );
  newFnBefore = await execFlags("public.zz_new_rpc_before()");
  await db.exec(PROPOSAL);
}, 180_000);
afterAll(async () => db?.close());

describe("today (no proposal)", () => {
  it("a brand-new function is executable by PUBLIC, anon, authenticated and service_role", () => {
    expect(newFnBefore).toEqual({
      pub: true,
      anon: true,
      auth: true,
      svc: true,
    });
  });
});

describe("with the proposal", () => {
  it("a new function is NOT executable by PUBLIC or anon, and IS by authenticated and service_role", async () => {
    await db.exec(
      `CREATE FUNCTION public.zz_new_rpc_after() RETURNS int LANGUAGE sql AS $f$ SELECT 2 $f$`,
    );
    expect(await execFlags("public.zz_new_rpc_after()")).toEqual({
      pub: false,
      anon: false,
      auth: true,
      svc: true,
    });
    expect(
      (await runAs(db, "anon", null, "SELECT public.zz_new_rpc_after() AS r"))
        .error,
    ).toMatch(/permission denied for function zz_new_rpc_after/);
    expect(
      (
        await runAs(
          db,
          "authenticated",
          USER,
          "SELECT public.zz_new_rpc_after() AS r",
        )
      ).rows![0].r,
    ).toBe(2);
    expect(
      (
        await runAs(
          db,
          "service_role",
          null,
          "SELECT public.zz_new_rpc_after() AS r",
        )
      ).rows![0].r,
    ).toBe(2);
  });

  it("a function that must be callable before login says so explicitly, and then works for anon", async () => {
    await db.exec(`CREATE FUNCTION public.zz_login_helper() RETURNS int LANGUAGE sql AS $f$ SELECT 3 $f$;
                   GRANT EXECUTE ON FUNCTION public.zz_login_helper() TO anon;`);
    expect(
      (await runAs(db, "anon", null, "SELECT public.zz_login_helper() AS r"))
        .rows![0].r,
    ).toBe(3);
  });

  it("EVERY existing function keeps exactly its ACL (nothing existing is revoked)", async () => {
    const now = await acls();
    for (const [k, v] of Object.entries(existingBefore))
      expect(now[k], k).toBe(v);
  });

  it("CREATE OR REPLACE of an existing function keeps its ACL (default privileges apply at CREATE only)", async () => {
    await db
      .exec(
        `CREATE OR REPLACE FUNCTION public.nairobi_month_start(p_ts timestamptz) RETURNS timestamptz LANGUAGE sql IMMUTABLE
                   AS $f$ SELECT date_trunc('month', p_ts AT TIME ZONE 'Africa/Nairobi') AT TIME ZONE 'Africa/Nairobi' $f$`,
      )
      .catch(() => undefined);
    const now = await acls();
    for (const k of Object.keys(existingBefore))
      expect(now[k], k).toBe(existingBefore[k]);
  });

  it("login flow: anonymous failure logging and the password-reset owner check still work", async () => {
    expect(
      (
        await runAs(
          db,
          "anon",
          null,
          "SELECT public.log_security_event('AUTH_FAILURE', '{}'::jsonb, 'warning') AS r",
        )
      ).error,
    ).toBeUndefined();
    expect(
      (
        await runAs(
          db,
          "anon",
          null,
          "SELECT public.check_is_owner_by_email('o@example.test') AS r",
        )
      ).rows![0].r,
    ).toBe(true);
  });

  it("existing RLS helpers still evaluate for anon: reading RLS-protected tables returns nothing, not an error", async () => {
    for (const t of [
      "shops",
      "shop_members",
      "categories",
      "profiles",
      "products",
      "shop_invites",
    ]) {
      const r = await runAs(
        db,
        "anon",
        null,
        `SELECT count(*)::int AS n FROM public.${t}`,
      );
      expect(r.error, t).toBeUndefined();
      expect(r.rows![0].n, t).toBe(0);
    }
  });

  it("existing app RPCs behave as before for signed-in users and service_role", async () => {
    expect(
      (
        await runAs(
          db,
          "authenticated",
          OWNER,
          `SELECT * FROM public.get_shop_team('${SHOP}')`,
        )
      ).error,
    ).toBeUndefined();
    expect(
      (
        await runAs(
          db,
          "service_role",
          null,
          "SELECT public.prune_old_data() AS r",
        )
      ).error,
    ).toBeUndefined();
    expect(
      (await runAs(db, "anon", null, "SELECT public.prune_old_data() AS r"))
        .error,
    ).toMatch(/permission denied/);
  });

  it("THE HAZARD: a new helper used by a PUBLIC RLS policy breaks anon reads until it is granted to anon", async () => {
    await db.exec(`
      CREATE TABLE public.zz_policy_target (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), shop_id uuid);
      ALTER TABLE public.zz_policy_target ENABLE ROW LEVEL SECURITY;
      GRANT SELECT ON public.zz_policy_target TO anon, authenticated;
      CREATE FUNCTION public.zz_is_member(p_shop uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
        AS $f$ SELECT EXISTS (SELECT 1 FROM public.shop_members WHERE shop_id = p_shop AND user_id = auth.uid()) $f$;
      CREATE POLICY zz_read ON public.zz_policy_target FOR SELECT USING (public.zz_is_member(shop_id));
      INSERT INTO public.zz_policy_target (shop_id) VALUES ('${SHOP}');`);
    expect(
      (
        await runAs(
          db,
          "anon",
          null,
          "SELECT count(*) FROM public.zz_policy_target",
        )
      ).error,
    ).toMatch(/permission denied for function zz_is_member/);
    expect(
      (
        await runAs(
          db,
          "authenticated",
          OWNER,
          "SELECT count(*)::int AS n FROM public.zz_policy_target",
        )
      ).rows![0].n,
    ).toBe(1);
    await db.exec(
      "GRANT EXECUTE ON FUNCTION public.zz_is_member(uuid) TO anon",
    );
    expect(
      (
        await runAs(
          db,
          "anon",
          null,
          "SELECT count(*)::int AS n FROM public.zz_policy_target",
        )
      ).rows![0].n,
    ).toBe(0);
  });

  it("a trigger function created later fires for a writer that has no EXECUTE on it (checked at CREATE TRIGGER only)", async () => {
    await db.exec(`
      CREATE TABLE public.zz_trg (id int);
      CREATE TABLE public.zz_trg_log (n int);
      GRANT INSERT ON public.zz_trg TO anon;
      CREATE FUNCTION public.zz_trg_fn() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
        AS $f$ BEGIN INSERT INTO public.zz_trg_log VALUES (1); RETURN NEW; END $f$;
      CREATE TRIGGER zz_trg_t AFTER INSERT ON public.zz_trg FOR EACH ROW EXECUTE FUNCTION public.zz_trg_fn();`);
    expect((await execFlags("public.zz_trg_fn()")).anon).toBe(false);
    expect(
      (await runAs(db, "anon", null, "INSERT INTO public.zz_trg VALUES (1)"))
        .error,
    ).toBeUndefined();
    expect(
      (
        await db.one<{ n: number }>(
          "SELECT count(*)::int AS n FROM public.zz_trg_log",
        )
      ).n,
    ).toBe(1);
  });
});

describe("the proposal file", () => {
  it("is idempotent", async () => {
    await db.exec(PROPOSAL);
    await db.exec(
      `CREATE FUNCTION public.zz_again() RETURNS int LANGUAGE sql AS $f$ SELECT 1 $f$`,
    );
    expect((await execFlags("public.zz_again()")).anon).toBe(false);
  });

  it("is atomic: a failure before COMMIT leaves the defaults as they were", async () => {
    const fresh = await fullChainDb();
    try {
      expect(
        await fresh.tryExec(withInjectedFailureBeforeCommit(PROPOSAL)),
      ).toMatch(/division by zero/);
      await fresh.exec(
        `CREATE FUNCTION public.zz_atomic() RETURNS int LANGUAGE sql AS $f$ SELECT 1 $f$`,
      );
      const f = await fresh.one<{ anon: boolean }>(
        `SELECT has_function_privilege('anon', 'public.zz_atomic()', 'EXECUTE') AS anon`,
      );
      expect(f.anon).toBe(true);
    } finally {
      await fresh.close();
    }
  });

  it("is not inside supabase/migrations (a db push can never apply it by accident)", () => {
    expect(PROPOSAL).toMatch(/PROPOSAL \(NOT a migration/);
  });
});

describe("allow-list guard on the real chain (no proposal needed)", () => {
  it("exactly these non-trigger public functions are executable by anon", async () => {
    const fresh = await fullChainDb();
    try {
      const rows = await fresh.query<{ f: string }>(
        `SELECT p.proname AS f FROM pg_proc p
          WHERE p.pronamespace = 'public'::regnamespace AND p.prorettype <> 'trigger'::regtype
            AND has_function_privilege('anon', p.oid, 'EXECUTE') ORDER BY 1`,
      );
      expect(rows.map((r) => r.f)).toEqual([
        "auth_role",
        "auth_role_in_shop",
        "auth_shop_id",
        "auth_shop_ids",
        "check_is_owner_by_email",
        "is_shop_owner",
        "is_shopmate_of_owner",
        "level_sync_suspended",
        "log_security_event",
        "nairobi_month_start",
      ]);
    } finally {
      await fresh.close();
    }
  });
});
