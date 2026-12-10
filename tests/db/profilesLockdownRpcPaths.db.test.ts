/**
 * The trigger/privilege lockdown of 20261112120000 must not break any legitimate
 * way a profile is created or changed. This suite runs the REAL function bodies
 * from the migration files, in the same shape as production, both BEFORE and
 * AFTER the lockdown, and requires identical results:
 *
 *   signup            handle_new_user (001, SECURITY DEFINER, trigger on auth.users)
 *                     + handle_new_subscription (20260602114709, AFTER INSERT on profiles)
 *   account setup     setup_owner_shop (060)        -> profiles.full_name / shop_id / role
 *   shop switching    switch_active_shop (018)      -> profiles.shop_id
 *   staff creation    add_staff_member (011)        -> profiles.shop_id / role
 *   role trigger      trg_profiles_block_role_update (012, still guards `role`)
 *
 * In-process PGlite (PostgreSQL 16), no network.
 */
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const DIR = resolve(__dirname, "../../supabase/migrations");
const FIX = "20261112120000_lockdown_profiles_is_admin.sql";
const file = (name: string) =>
  readFileSync(resolve(DIR, name), "utf8")
    .replace(/^﻿/, "")
    .replace(/\r\n/g, "\n");

/** Statement starting with `startsWith`, up to its first `;`. */
function statement(f: string, startsWith: string): string {
  const sql = file(f);
  const s = sql.indexOf(startsWith);
  if (s < 0) throw new Error(`"${startsWith}" not found in ${f}`);
  return sql.slice(s, sql.indexOf(";", s) + 1);
}

/** A whole function definition: from its header to `$$ LANGUAGE plpgsql SECURITY DEFINER;`. */
function fn(f: string, header: string): string {
  const sql = file(f);
  const s = sql.indexOf(header);
  if (s < 0) throw new Error(`"${header}" not found in ${f}`);
  const m = /\$\$\s*language\s+plpgsql\s+security\s+definer\s*;/i.exec(
    sql.slice(s),
  );
  if (!m) throw new Error(`end of ${header} not found in ${f}`);
  return sql.slice(s, s + m.index + m[0].length);
}

const ID = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const U_NEW = ID(1); // signs up in the test
const U_OWNER = ID(2);
const U_STAFF = ID(3);
const SHOP_A = ID(10);
const SHOP_B = ID(11);

const ENV = [
  `CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN;
   CREATE ROLE service_role NOLOGIN BYPASSRLS; CREATE ROLE supabase_auth_admin NOLOGIN;
   CREATE SCHEMA auth;
   CREATE TABLE auth.users (id uuid PRIMARY KEY, email text, raw_user_meta_data jsonb);
   CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
     $$ SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
   GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role, supabase_auth_admin;
   GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role, supabase_auth_admin;
   GRANT INSERT ON auth.users TO supabase_auth_admin;
   ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
   ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;`,
  statement("001_schema.sql", "create type user_role"),
  `CREATE TABLE public.shops (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text, address text);
   CREATE TABLE public.rooms (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), shop_id uuid, name text);
   CREATE TABLE public.subscription_plans (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text, is_active boolean DEFAULT true, max_shops integer);
   CREATE TABLE public.subscriptions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid UNIQUE, plan_id uuid, status text, trial_ends_at timestamptz);
   CREATE TABLE public.app_settings (key text PRIMARY KEY, value jsonb);
   INSERT INTO public.subscription_plans (name, max_shops) VALUES ('pro', 3), ('trial', 1);`,
  statement("004_categories_multishop.sql", "create table public.shop_members"),
  statement("001_schema.sql", "create table public.profiles"),
  statement("002_rls.sql", "alter table public.profiles"),
  statement("002_rls.sql", `create policy "users can view own profile"`),
  statement("002_rls.sql", `create policy "users can update own profile"`),
  statement(
    "005_security_fixes.sql",
    `create policy "users can insert own profile"`,
  ),
  file("012_lockdown_profile_role.sql"),
  file("044_admin.sql"),
  // the real production functions and triggers
  fn("001_schema.sql", "create or replace function public.handle_new_user()"),
  statement("001_schema.sql", "create trigger on_auth_user_created"),
  fn(
    "20260602114709_app_settings_trial_control.sql",
    "CREATE OR REPLACE FUNCTION public.handle_new_subscription()",
  ),
  statement(
    "046_subscriptions.sql",
    "CREATE TRIGGER on_profile_created_subscription",
  ),
  fn(
    "060_enforce_shop_limits_in_setup.sql",
    "CREATE OR REPLACE FUNCTION public.setup_owner_shop(",
  ),
  fn(
    "018_rpc_security_refactor.sql",
    "CREATE OR REPLACE FUNCTION public.switch_active_shop(",
  ),
  fn(
    "011_fix_add_staff_role_sync.sql",
    "CREATE OR REPLACE FUNCTION public.add_staff_member(",
  ),
].join("\n\n");

class Db {
  constructor(readonly pg: PGlite) {}
  static async create(applyFix: boolean): Promise<Db> {
    const db = new Db(new PGlite());
    await db.pg.exec(ENV);
    if (applyFix) await db.pg.exec(file(FIX));
    return db;
  }
  async as(
    role:
      | "authenticated"
      | "anon"
      | "supabase_auth_admin"
      | "service_role"
      | null,
    uid: string | null = null,
  ) {
    await this.pg.exec("RESET ROLE");
    await this.pg.query(
      "SELECT set_config('request.jwt.claim.sub', $1, false)",
      [uid ?? ""],
    );
    if (role) await this.pg.exec(`SET ROLE ${role}`);
  }
  /** error message or null */
  async try(sql: string): Promise<string | null> {
    try {
      await this.pg.exec(sql);
      return null;
    } catch (e) {
      await this.pg.exec("ROLLBACK").catch(() => undefined);
      return (e as Error).message;
    }
  }
  async rows<T = Record<string, unknown>>(sql: string): Promise<T[]> {
    await this.pg.exec("RESET ROLE");
    return (await this.pg.query<T>(sql)).rows;
  }
  close() {
    return this.pg.close();
  }
}

let db: Db | undefined;
afterEach(async () => {
  await db?.close();
  db = undefined;
});

describe.each([
  ["BEFORE the lockdown", false],
  ["AFTER the lockdown", true],
] as const)("legitimate profile flows %s", (_label, applyFix) => {
  it("signup creates the profile and the trial subscription (definer triggers, guard trigger present or not)", async () => {
    db = await Db.create(applyFix);
    await db.as("supabase_auth_admin");
    expect(
      await db.try(
        `INSERT INTO auth.users VALUES ('${U_NEW}', 'new@example.com', '{"full_name": "Newbie"}')`,
      ),
    ).toBeNull();
    expect(
      await db.rows(
        `SELECT p.full_name, p.role::text AS role, p.is_admin, p.shop_id,
                (SELECT count(*) FROM public.subscriptions s WHERE s.user_id = p.id)::int AS subs
           FROM public.profiles p WHERE p.id = '${U_NEW}'`,
      ),
    ).toEqual([
      {
        full_name: "Newbie",
        role: "staff",
        is_admin: false,
        shop_id: null,
        subs: 1,
      },
    ]);
  });

  it("account setup (setup_owner_shop) sets full_name, shop_id and role as the definer, never is_admin", async () => {
    db = await Db.create(applyFix);
    await db.as("supabase_auth_admin");
    await db.try(
      `INSERT INTO auth.users VALUES ('${U_NEW}', 'new@example.com', '{"full_name": "Newbie"}')`,
    );
    await db.as("authenticated", U_NEW);
    expect(
      await db.try(
        `SELECT public.setup_owner_shop('${U_NEW}', 'Shop A', 'Addr', 'Newbie Owner')`,
      ),
    ).toBeNull();
    expect(
      await db.rows(
        `SELECT full_name, role::text AS role, is_admin, shop_id IS NOT NULL AS has_shop FROM public.profiles WHERE id = '${U_NEW}'`,
      ),
    ).toEqual([
      {
        full_name: "Newbie Owner",
        role: "owner",
        is_admin: false,
        has_shop: true,
      },
    ]);
  });

  it("shop switching (switch_active_shop) still updates profiles.shop_id", async () => {
    db = await Db.create(applyFix);
    await db.as("supabase_auth_admin");
    await db.try(
      `INSERT INTO auth.users VALUES ('${U_NEW}', 'new@example.com', '{"full_name": "Newbie"}')`,
    );
    await db.as("authenticated", U_NEW);
    await db.try(
      `SELECT public.setup_owner_shop('${U_NEW}', 'Shop A', 'Addr', 'N')`,
    );
    await db.as(null);
    await db.pg.exec(
      `INSERT INTO public.shops (id, name) VALUES ('${SHOP_B}', 'Shop B');
       INSERT INTO public.shop_members (shop_id, user_id, role) VALUES ('${SHOP_B}', '${U_NEW}', 'staff');`,
    );
    await db.as("authenticated", U_NEW);
    expect(
      await db.try(`SELECT public.switch_active_shop('${SHOP_B}')`),
    ).toBeNull();
    expect(
      await db.rows(
        `SELECT shop_id = '${SHOP_B}' AS on_b FROM public.profiles WHERE id = '${U_NEW}'`,
      ),
    ).toEqual([{ on_b: true }]);
    // and a non-member shop is still refused by the RPC itself
    expect(
      await db.try(`SELECT public.switch_active_shop('${ID(99)}')`),
    ).toMatch(/Not a member/);
  });

  it("staff creation (add_staff_member, definer) syncs shop_id and role of a shop-less profile", async () => {
    db = await Db.create(applyFix);
    await db.as("supabase_auth_admin");
    await db.try(
      `INSERT INTO auth.users VALUES ('${U_OWNER}', 'owner@example.com', '{"full_name": "Own"}')`,
    );
    await db.try(
      `INSERT INTO auth.users VALUES ('${U_STAFF}', 'staff@example.com', '{"full_name": "Staffer"}')`,
    );
    await db.as("authenticated", U_OWNER);
    await db.try(
      `SELECT public.setup_owner_shop('${U_OWNER}', 'Shop A', 'Addr', 'Own')`,
    );
    const shop = (
      await db.rows<{ shop_id: string }>(
        `SELECT shop_id FROM public.profiles WHERE id = '${U_OWNER}'`,
      )
    )[0].shop_id;
    await db.as("authenticated", U_OWNER);
    expect(
      await db.try(
        `SELECT public.add_staff_member('${shop}', 'staff@example.com')`,
      ),
    ).toBeNull();
    expect(
      await db.rows(
        `SELECT role::text AS role, shop_id = '${shop}' AS in_shop FROM public.profiles WHERE id = '${U_STAFF}'`,
      ),
    ).toEqual([{ role: "staff", in_shop: true }]);
  });

  it("an ordinary full_name edit works; role stays guarded by its own trigger and privileges", async () => {
    db = await Db.create(applyFix);
    await db.as("supabase_auth_admin");
    await db.try(
      `INSERT INTO auth.users VALUES ('${U_NEW}', 'new@example.com', '{"full_name": "Newbie"}')`,
    );
    await db.as("authenticated", U_NEW);
    expect(
      await db.try(
        `UPDATE public.profiles SET full_name = 'Renamed' WHERE id = '${U_NEW}'`,
      ),
    ).toBeNull();
    expect(
      await db.try(
        `UPDATE public.profiles SET role = 'owner' WHERE id = '${U_NEW}'`,
      ),
    ).toMatch(/permission denied|role cannot be changed directly/);
  });

  it("the create-staff upsert (service_role, no is_admin in the payload) still works", async () => {
    db = await Db.create(applyFix);
    await db.as("supabase_auth_admin");
    await db.try(
      `INSERT INTO auth.users VALUES ('${U_STAFF}', 'staff@example.com', '{"full_name":"Staffer"}')`,
    );
    await db.as(null);
    await db.pg.exec(
      `INSERT INTO public.shops (id, name) VALUES ('${SHOP_A}', 'S')`,
    );
    await db.as("service_role");
    expect(
      await db.try(
        `INSERT INTO public.profiles (id, full_name, role, shop_id) VALUES ('${U_STAFF}', 'Staff X', 'staff', '${SHOP_A}')
         ON CONFLICT (id) DO UPDATE SET full_name = EXCLUDED.full_name, role = EXCLUDED.role, shop_id = EXCLUDED.shop_id`,
      ),
    ).toBeNull();
  });
});

describe("trigger set and ordering after the lockdown", () => {
  it("profiles carries the guard, the role guard and the subscription trigger; the is_admin guard fires first", async () => {
    db = await Db.create(true);
    const t = await db.rows<{ tgname: string; timing: string; events: string }>(
      `SELECT tgname,
              CASE WHEN (tgtype & 2) = 2 THEN 'BEFORE' ELSE 'AFTER' END AS timing,
              concat_ws(',', CASE WHEN (tgtype & 4) = 4 THEN 'INSERT' END, CASE WHEN (tgtype & 16) = 16 THEN 'UPDATE' END) AS events
         FROM pg_trigger WHERE tgrelid = 'public.profiles'::regclass AND NOT tgisinternal
        ORDER BY tgname`,
    );
    expect(t).toEqual([
      {
        tgname: "on_profile_created_subscription",
        timing: "AFTER",
        events: "INSERT",
      },
      {
        tgname: "trg_profiles_block_is_admin_change",
        timing: "BEFORE",
        events: "INSERT,UPDATE",
      },
      {
        tgname: "trg_profiles_block_role_update",
        timing: "BEFORE",
        events: "UPDATE",
      },
    ]);
  });

  it("the guard still blocks is_admin for authenticated, and the signup path cannot set it", async () => {
    db = await Db.create(true);
    await db.as("supabase_auth_admin");
    // a signup whose metadata tries to smuggle is_admin: handle_new_user ignores it
    await db.try(
      `INSERT INTO auth.users VALUES ('${U_NEW}', 'new@example.com', '{"full_name": "N", "is_admin": true}')`,
    );
    expect(
      await db.rows(
        `SELECT is_admin FROM public.profiles WHERE id = '${U_NEW}'`,
      ),
    ).toEqual([{ is_admin: false }]);
    await db.as("authenticated", U_NEW);
    expect(
      await db.try(
        `UPDATE public.profiles SET is_admin = true WHERE id = '${U_NEW}'`,
      ),
    ).toMatch(/permission denied|cannot be changed/);
  });
});

describe("parity", () => {
  it("setup + rename + switch produce the same observable state before and after the lockdown", async () => {
    const run = async (applyFix: boolean) => {
      const d = await Db.create(applyFix);
      try {
        await d.as("supabase_auth_admin");
        await d.try(
          `INSERT INTO auth.users VALUES ('${U_NEW}', 'new@example.com', '{"full_name": "Newbie"}')`,
        );
        await d.as("authenticated", U_NEW);
        await d.try(
          `SELECT public.setup_owner_shop('${U_NEW}', 'Shop A', 'Addr', 'Newbie Owner')`,
        );
        await d.try(
          `UPDATE public.profiles SET full_name = 'Renamed' WHERE id = '${U_NEW}'`,
        );
        return await d.rows(
          `SELECT full_name, role::text AS role, is_admin, shop_id IS NOT NULL AS has_shop,
                  (SELECT count(*) FROM public.subscriptions)::int AS subs FROM public.profiles`,
        );
      } finally {
        await d.close();
      }
    };
    expect(await run(true)).toEqual(await run(false));
  });
});
