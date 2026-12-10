/**
 * Regression suite for 20261112120000_lockdown_profiles_is_admin.sql.
 *
 * Runs on a throwaway in-process PGlite (PostgreSQL 16). No network, no real
 * database. The pre-fix profiles environment is rebuilt from the REAL migration
 * text (statements extracted verbatim from 001, 002, 005, 012 and 044) on top of
 * Supabase's default privileges, so the original defect is reproduced and then
 * shown fixed.
 */
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// Self-contained on purpose: no dependency on tests/db/harness.ts.
const MIGRATIONS_DIR = resolve(__dirname, "../../supabase/migrations");
const FIX_MIGRATION = "20261112120000_lockdown_profiles_is_admin.sql";

const ID = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function readMigration(name: string): { name: string; sql: string } {
  return { name, sql: readFileSync(resolve(MIGRATIONS_DIR, name), "utf8") };
}

/** Replace the final COMMIT with a forced error, to prove the file is atomic. */
function withInjectedFailureBeforeCommit(sql: string): string {
  const out = sql.replace(/\nCOMMIT;\s*$/, "\nSELECT 1/0;\nCOMMIT;\n");
  if (out === sql) throw new Error("Migration does not end with COMMIT;");
  return out;
}

const U_OWNER = ID(901);
const U_STAFF = ID(902);
const U_ADMIN = ID(903);
const SHOP = ID(910);

// ─── Verbatim statement extraction ────────────────────────────────────────────

/** The statement in `file` that starts with `startsWith`, up to its first `;`. */
function statement(file: string, startsWith: string): string {
  const sql = readMigration(file).sql;
  const start = sql.indexOf(startsWith);
  if (start < 0) throw new Error(`"${startsWith}" not found in ${file}`);
  const end = sql.indexOf(";", start);
  return sql.slice(start, end + 1);
}

const fullFile = (file: string) => readMigration(file).sql.replace(/^﻿/, "");

function preFixEnvironment(): string {
  return [
    // Supabase API roles, auth schema and default privileges (same as baseline_schema.sql).
    `CREATE ROLE anon NOLOGIN;
     CREATE ROLE authenticated NOLOGIN;
     CREATE ROLE service_role NOLOGIN BYPASSRLS;
     CREATE SCHEMA auth;
     CREATE TABLE auth.users (id uuid PRIMARY KEY);
     CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
       $$ SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
     GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
     GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
     ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
     ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;`,
    statement("001_schema.sql", "create type user_role"),
    `CREATE TABLE public.shops (id uuid PRIMARY KEY, name text);`,
    statement(
      "004_categories_multishop.sql",
      "create table public.shop_members",
    ),
    statement("001_schema.sql", "create table public.profiles"),
    statement("002_rls.sql", "alter table public.profiles"),
    statement("002_rls.sql", `create policy "users can view own profile"`),
    statement("002_rls.sql", `create policy "users can update own profile"`),
    statement(
      "005_security_fixes.sql",
      `create policy "users can insert own profile"`,
    ),
    fullFile("012_lockdown_profile_role.sql"),
    fullFile("044_admin.sql"),
  ].join("\n\n");
}

const SEED = `
INSERT INTO auth.users VALUES ('${U_OWNER}'), ('${U_STAFF}'), ('${U_ADMIN}');
INSERT INTO public.shops VALUES ('${SHOP}', 'Shop');
INSERT INTO public.shop_members (shop_id, user_id, role) VALUES
  ('${SHOP}', '${U_OWNER}', 'owner'), ('${SHOP}', '${U_STAFF}', 'staff');
INSERT INTO public.profiles (id, shop_id, full_name, role, is_admin) VALUES
  ('${U_OWNER}', '${SHOP}', 'Owner', 'owner', false),
  ('${U_STAFF}', '${SHOP}', 'Staff', 'staff', false),
  ('${U_ADMIN}', NULL,      'Admin', 'staff', true);
`;

// ─── Minimal DB wrapper ───────────────────────────────────────────────────────

class Db {
  constructor(readonly pg: PGlite) {}

  static async create(opts: { fix: boolean }): Promise<Db> {
    const db = new Db(new PGlite());
    await db.exec(preFixEnvironment());
    if (opts.fix) await db.exec(fullFile(FIX_MIGRATION));
    await db.exec(SEED);
    return db;
  }

  async exec(sql: string): Promise<void> {
    try {
      await this.pg.exec(sql);
    } catch (e) {
      await this.pg.exec("ROLLBACK").catch(() => undefined);
      throw e;
    }
  }

  async tryExec(sql: string): Promise<string | null> {
    try {
      await this.exec(sql);
      return null;
    } catch (e) {
      return (e as Error).message;
    }
  }

  async asOwnerRole(): Promise<void> {
    await this.pg.exec("RESET ROLE");
  }

  async asUser(uid: string | null): Promise<void> {
    await this.pg.exec("RESET ROLE");
    await this.pg.query(
      "SELECT set_config('request.jwt.claim.sub', $1, false)",
      [uid ?? ""],
    );
    await this.pg.exec(uid ? "SET ROLE authenticated" : "SET ROLE anon");
  }

  async asServiceRole(): Promise<void> {
    await this.pg.exec("RESET ROLE");
    await this.pg.query(
      "SELECT set_config('request.jwt.claim.sub', '', false)",
    );
    await this.pg.exec("SET ROLE service_role");
  }

  /** Admin-context read (RLS bypassed). */
  async profile(
    id: string,
  ): Promise<{
    full_name: string;
    role: string;
    is_admin: boolean;
    shop_id: string | null;
  }> {
    await this.asOwnerRole();
    const rows = (
      await this.pg.query<{
        full_name: string;
        role: string;
        is_admin: boolean;
        shop_id: string | null;
      }>(
        "SELECT full_name, role::text AS role, is_admin, shop_id FROM public.profiles WHERE id = $1",
        [id],
      )
    ).rows;
    return rows[0];
  }

  async privilege(sql: string): Promise<boolean> {
    await this.asOwnerRole();
    return (await this.pg.query<{ v: boolean }>(`SELECT ${sql} AS v`)).rows[0]
      .v;
  }

  close(): Promise<void> {
    return this.pg.close();
  }
}

let db: Db | undefined;
afterEach(async () => {
  await db?.close();
  db = undefined;
});

// ─── Before the fix: the defect is reproducible ───────────────────────────────

describe("before 20261112120000 — defect reproduces", () => {
  it("an authenticated user can promote themselves to admin", async () => {
    db = await Db.create({ fix: false });
    expect(
      await db.privilege(
        `has_column_privilege('authenticated', 'public.profiles', 'is_admin', 'UPDATE')`,
      ),
    ).toBe(true);

    await db.asUser(U_STAFF);
    expect(
      await db.tryExec(
        `UPDATE public.profiles SET is_admin = true WHERE id = '${U_STAFF}'`,
      ),
    ).toBeNull();
    expect((await db.profile(U_STAFF)).is_admin).toBe(true);
  });
});

// ─── After the fix ────────────────────────────────────────────────────────────

describe("after 20261112120000 — privileges", () => {
  it("removes table-level UPDATE and leaves only the allow-listed columns", async () => {
    db = await Db.create({ fix: true });
    const p = (col: string, role = "authenticated") =>
      db!.privilege(
        `has_column_privilege('${role}', 'public.profiles', '${col}', 'UPDATE')`,
      );

    expect(
      await db.privilege(
        `has_table_privilege('authenticated', 'public.profiles', 'UPDATE')`,
      ),
    ).toBe(false);
    expect(
      await db.privilege(
        `has_table_privilege('anon', 'public.profiles', 'UPDATE')`,
      ),
    ).toBe(false);
    expect(await p("is_admin")).toBe(false);
    expect(await p("role")).toBe(false);
    expect(await p("id")).toBe(false);
    expect(await p("created_at")).toBe(false);
    expect(await p("full_name")).toBe(true);
    expect(await p("shop_id")).toBe(false);
    expect(await p("is_admin", "anon")).toBe(false);
    expect(await p("full_name", "anon")).toBe(false);
  });
});

describe("after 20261112120000 — authenticated cannot change is_admin", () => {
  it("cannot promote themselves", async () => {
    db = await Db.create({ fix: true });
    await db.asUser(U_STAFF);
    expect(
      await db.tryExec(
        `UPDATE public.profiles SET is_admin = true WHERE id = '${U_STAFF}'`,
      ),
    ).toMatch(/permission denied/i);
    expect((await db.profile(U_STAFF)).is_admin).toBe(false);
  });

  it("cannot smuggle is_admin alongside a permitted column", async () => {
    db = await Db.create({ fix: true });
    await db.asUser(U_STAFF);
    expect(
      await db.tryExec(
        `UPDATE public.profiles SET full_name = 'New', is_admin = true WHERE id = '${U_STAFF}'`,
      ),
    ).toMatch(/permission denied/i);
    expect(await db.profile(U_STAFF)).toMatchObject({
      full_name: "Staff",
      is_admin: false,
    });
  });

  it("cannot promote another user (owner -> staff, staff -> owner)", async () => {
    db = await Db.create({ fix: true });
    await db.asUser(U_OWNER);
    expect(
      await db.tryExec(
        `UPDATE public.profiles SET is_admin = true WHERE id = '${U_STAFF}'`,
      ),
    ).toMatch(/permission denied/i);
    await db.asUser(U_STAFF);
    expect(
      await db.tryExec(
        `UPDATE public.profiles SET is_admin = true WHERE id = '${U_OWNER}'`,
      ),
    ).toMatch(/permission denied/i);
    expect((await db.profile(U_STAFF)).is_admin).toBe(false);
    expect((await db.profile(U_OWNER)).is_admin).toBe(false);
  });

  it("an existing admin cannot be demoted by a client", async () => {
    db = await Db.create({ fix: true });
    await db.asUser(U_ADMIN);
    expect(
      await db.tryExec(
        `UPDATE public.profiles SET is_admin = false WHERE id = '${U_ADMIN}'`,
      ),
    ).toMatch(/permission denied/i);
    expect((await db.profile(U_ADMIN)).is_admin).toBe(true);
  });

  it("cannot INSERT a profile with is_admin = true (missing-profile path)", async () => {
    db = await Db.create({ fix: true });
    await db.asOwnerRole();
    await db.exec(`DELETE FROM public.profiles WHERE id = '${U_STAFF}'`);
    await db.asUser(U_STAFF);
    expect(
      await db.tryExec(
        `INSERT INTO public.profiles (id, full_name, is_admin) VALUES ('${U_STAFF}', 'X', true)`,
      ),
    ).toMatch(/is_admin cannot be set/i);
    expect(await db.profile(U_STAFF)).toBeUndefined();
  });

  it("cannot upsert is_admin (INSERT ... ON CONFLICT DO UPDATE)", async () => {
    db = await Db.create({ fix: true });
    await db.asUser(U_STAFF);
    const err = await db.tryExec(
      `INSERT INTO public.profiles (id, full_name, is_admin) VALUES ('${U_STAFF}', 'X', true)
       ON CONFLICT (id) DO UPDATE SET is_admin = EXCLUDED.is_admin`,
    );
    expect(err).not.toBeNull();
    expect((await db.profile(U_STAFF)).is_admin).toBe(false);
  });

  it("anon cannot update profiles at all", async () => {
    db = await Db.create({ fix: true });
    await db.asUser(null);
    expect(
      await db.tryExec(`UPDATE public.profiles SET is_admin = true`),
    ).toMatch(/permission denied/i);
    expect(
      await db.tryExec(`UPDATE public.profiles SET full_name = 'x'`),
    ).toMatch(/permission denied/i);
  });

  it("the trigger still blocks is_admin if a future migration re-grants the column", async () => {
    db = await Db.create({ fix: true });
    await db.asOwnerRole();
    await db.exec(
      `GRANT UPDATE (is_admin) ON public.profiles TO authenticated`,
    );
    await db.asUser(U_STAFF);
    expect(
      await db.tryExec(
        `UPDATE public.profiles SET is_admin = true WHERE id = '${U_STAFF}'`,
      ),
    ).toMatch(/is_admin cannot be changed by clients/i);
    expect((await db.profile(U_STAFF)).is_admin).toBe(false);
  });
});

describe("after 20261112120000 — legitimate profile editing still works", () => {
  it("a user can update their own full_name (ProfileForm, settings/account)", async () => {
    db = await Db.create({ fix: true });
    await db.asUser(U_STAFF);
    expect(
      await db.tryExec(
        `UPDATE public.profiles SET full_name = 'Renamed' WHERE id = '${U_STAFF}'`,
      ),
    ).toBeNull();
    expect((await db.profile(U_STAFF)).full_name).toBe("Renamed");
  });

  it("a user can no longer update their own shop_id directly (switch_active_shop RPC only)", async () => {
    db = await Db.create({ fix: true });
    await db.asUser(U_OWNER);
    expect(
      await db.tryExec(
        `UPDATE public.profiles SET shop_id = NULL WHERE id = '${U_OWNER}'`,
      ),
    ).toMatch(/permission denied/i);
    expect((await db.profile(U_OWNER)).shop_id).toBe(SHOP);
  });

  it("a user still cannot edit someone else's full_name (RLS unchanged)", async () => {
    db = await Db.create({ fix: true });
    await db.asUser(U_STAFF);
    expect(
      await db.tryExec(
        `UPDATE public.profiles SET full_name = 'Hacked' WHERE id = '${U_OWNER}'`,
      ),
    ).toBeNull();
    expect((await db.profile(U_OWNER)).full_name).toBe("Owner");
  });

  it("a user still cannot change their own role (012 unchanged)", async () => {
    db = await Db.create({ fix: true });
    await db.asUser(U_STAFF);
    expect(
      await db.tryExec(
        `UPDATE public.profiles SET role = 'owner' WHERE id = '${U_STAFF}'`,
      ),
    ).toMatch(/permission denied/i);
    expect((await db.profile(U_STAFF)).role).toBe("staff");
  });

  it("a user can still read their own profile including is_admin (admin layout check)", async () => {
    db = await Db.create({ fix: true });
    await db.asUser(U_ADMIN);
    const rows = (
      await db.pg.query<{ is_admin: boolean }>(
        `SELECT is_admin FROM public.profiles WHERE id = '${U_ADMIN}'`,
      )
    ).rows;
    expect(rows).toEqual([{ is_admin: true }]);
  });
});

describe("after 20261112120000 — authorized server-side paths", () => {
  it("service_role can grant and revoke admin (admin/users setAdminRole, createAdminUser)", async () => {
    db = await Db.create({ fix: true });
    await db.asServiceRole();
    expect(
      await db.tryExec(
        `UPDATE public.profiles SET is_admin = true WHERE id = '${U_STAFF}'`,
      ),
    ).toBeNull();
    expect((await db.profile(U_STAFF)).is_admin).toBe(true);
    await db.asServiceRole();
    expect(
      await db.tryExec(
        `UPDATE public.profiles SET is_admin = false WHERE id = '${U_STAFF}'`,
      ),
    ).toBeNull();
    expect((await db.profile(U_STAFF)).is_admin).toBe(false);
  });

  it("service_role can upsert a staff profile (api/admin/create-staff)", async () => {
    db = await Db.create({ fix: true });
    await db.asOwnerRole();
    await db.exec(`INSERT INTO auth.users VALUES ('${ID(904)}')`);
    await db.asServiceRole();
    const sql = (name: string) =>
      `INSERT INTO public.profiles (id, full_name, role, shop_id) VALUES ('${ID(904)}', '${name}', 'staff', '${SHOP}')
       ON CONFLICT (id) DO UPDATE SET full_name = EXCLUDED.full_name, role = EXCLUDED.role, shop_id = EXCLUDED.shop_id`;
    expect(await db.tryExec(sql("New staff"))).toBeNull();
    expect(await db.tryExec(sql("New staff 2"))).toBeNull();
    expect(await db.profile(ID(904))).toMatchObject({
      full_name: "New staff 2",
      is_admin: false,
    });
  });

  it("SECURITY DEFINER RPCs that write profiles keep working (set_member_role)", async () => {
    db = await Db.create({ fix: true });
    await db.asUser(U_OWNER);
    expect(
      await db.tryExec(
        `SELECT public.set_member_role('${SHOP}', '${U_STAFF}', 'owner')`,
      ),
    ).toBeNull();
    expect((await db.profile(U_STAFF)).role).toBe("owner");
  });

  it("migration owner context (migrations, signup trigger) can still write is_admin", async () => {
    db = await Db.create({ fix: true });
    await db.asOwnerRole();
    expect(
      await db.tryExec(
        `UPDATE public.profiles SET is_admin = true WHERE id = '${U_OWNER}'`,
      ),
    ).toBeNull();
  });
});

describe("20261112120000 — migration safety", () => {
  it("aborts with a clear error if public.profiles.is_admin is missing, changing nothing", async () => {
    db = new Db(new PGlite());
    await db.exec(preFixEnvironment());
    await db.exec(`ALTER TABLE public.profiles DROP COLUMN is_admin`);
    expect(await db.tryExec(fullFile(FIX_MIGRATION))).toMatch(
      /Precondition failed: public\.profiles\.is_admin does not exist/,
    );
    expect(
      await db.privilege(
        `has_table_privilege('authenticated', 'public.profiles', 'UPDATE')`,
      ),
    ).toBe(true);
    expect(
      await db.privilege(
        `EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'profiles_block_is_admin_change')`,
      ),
    ).toBe(false);
  });

  it("is atomic: a failure before COMMIT leaves the old privileges untouched", async () => {
    db = new Db(new PGlite());
    await db.exec(preFixEnvironment());
    const err = await db.tryExec(
      withInjectedFailureBeforeCommit(fullFile(FIX_MIGRATION)),
    );
    expect(err).toMatch(/division by zero/i);
    expect(
      await db.privilege(
        `has_table_privilege('authenticated', 'public.profiles', 'UPDATE')`,
      ),
    ).toBe(true);
    expect(
      await db.privilege(
        `EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_profiles_block_is_admin_change')`,
      ),
    ).toBe(false);
  });

  it("is re-runnable (idempotent) and does not touch existing rows", async () => {
    db = await Db.create({ fix: true });
    const before = await db.profile(U_ADMIN);
    await db.asOwnerRole();
    expect(await db.tryExec(fullFile(FIX_MIGRATION))).toBeNull();
    expect(await db.profile(U_ADMIN)).toEqual(before);
    expect(
      await db.privilege(
        `has_column_privilege('authenticated', 'public.profiles', 'is_admin', 'UPDATE')`,
      ),
    ).toBe(false);
  });

  it("the guard function is not SECURITY DEFINER", async () => {
    db = await Db.create({ fix: true });
    expect(
      await db.privilege(
        `(SELECT prosecdef FROM pg_proc WHERE proname = 'profiles_block_is_admin_change')`,
      ),
    ).toBe(false);
  });
});
