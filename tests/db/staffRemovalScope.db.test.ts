/**
 * DB regression suite for 20261112150000_scope_staff_removal.sql.
 *
 * Throwaway in-process PGlite (PostgreSQL 16); no network, no real database.
 * The pre-fix environment is rebuilt from REAL migration text (statements and
 * function bodies extracted verbatim from 001, 004, 006, 012, 022, 044, 045 and
 * 20261112120000) on top of Supabase's default privileges.
 */
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const MIGRATIONS_DIR = resolve(__dirname, "../../supabase/migrations");
const FIX = "20261112150000_scope_staff_removal.sql";

const ID = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const read = (file: string) =>
  readFileSync(resolve(MIGRATIONS_DIR, file), "utf8").replace(/^﻿/, "");

/** From `start` up to and including the first `end` marker after it. */
function between(file: string, start: string, end: string): string {
  const sql = read(file);
  const i = sql.indexOf(start);
  if (i < 0) throw new Error(`"${start}" not found in ${file}`);
  const j = sql.indexOf(end, i);
  if (j < 0) throw new Error(`"${end}" not found after "${start}" in ${file}`);
  return sql.slice(i, j + end.length);
}
const statement = (file: string, start: string) => between(file, start, ";");

function withInjectedFailureBeforeCommit(sql: string): string {
  const out = sql.replace(/\nCOMMIT;\s*$/, "\nSELECT 1/0;\nCOMMIT;\n");
  if (out === sql) throw new Error("Migration does not end with COMMIT;");
  return out;
}

// ─── Fixture ──────────────────────────────────────────────────────────────────

const OWNER_A = ID(1); // owner of A
const CO_OWNER = ID(2); // second owner of A
const STAFF = ID(3); // staff of A only, active shop A
const MULTI = ID(4); // staff of A, OWNER of B, active shop A
const OTHER_ACTIVE = ID(5); // staff of A and C, active shop C
const ADMIN = ID(6); // platform admin, staff of A
const FALLBACK = ID(7); // staff of A, plus deleted D, B and C (ordered by created_at)
const OUTSIDER = ID(8); // owner of B only (not in A)
const SHOP_A = ID(100);
const SHOP_B = ID(101);
const SHOP_C = ID(102);
const SHOP_D_DELETED = ID(103);

function preFixEnvironment(): string {
  return [
    `CREATE ROLE anon NOLOGIN;
     CREATE ROLE authenticated NOLOGIN;
     CREATE ROLE service_role NOLOGIN BYPASSRLS;
     CREATE SCHEMA auth;
     CREATE TABLE auth.users (id uuid PRIMARY KEY, email text);
     CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
       $$ SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
     GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
     GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
     ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
     ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;`,
    statement("001_schema.sql", "create type user_role"),
    `CREATE TABLE public.shops (id uuid PRIMARY KEY, name text);`,
    statement("045_shop_soft_delete.sql", "ALTER TABLE public.shops"),
    statement(
      "004_categories_multishop.sql",
      "create table public.shop_members",
    ),
    statement("001_schema.sql", "create table public.profiles"),
    read("044_admin.sql"),
    statement(
      "022_audit_and_monitoring.sql",
      "CREATE TABLE IF NOT EXISTS public.audit_logs",
    ),
    between(
      "022_audit_and_monitoring.sql",
      "CREATE OR REPLACE FUNCTION public.audit_member_change()",
      "$$ LANGUAGE plpgsql SECURITY DEFINER;",
    ),
    statement(
      "022_audit_and_monitoring.sql",
      "CREATE TRIGGER on_member_modified",
    ),
    read("012_lockdown_profile_role.sql"),
    between(
      "006_staff_and_fixes.sql",
      "CREATE OR REPLACE FUNCTION public.remove_staff_member(",
      "$$ LANGUAGE plpgsql SECURITY DEFINER;",
    ),
    read("20261112120000_lockdown_profiles_is_admin.sql"),
    // Minimal stand-in for the server-side queue (only its row count is checked).
    `CREATE TABLE public.sync_queue (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), shop_id uuid, user_id uuid, payload jsonb);`,
  ].join("\n\n");
}

const SEED = `
INSERT INTO auth.users (id) VALUES
  ('${OWNER_A}'), ('${CO_OWNER}'), ('${STAFF}'), ('${MULTI}'), ('${OTHER_ACTIVE}'),
  ('${ADMIN}'), ('${FALLBACK}'), ('${OUTSIDER}');
INSERT INTO public.shops (id, name, deleted_at) VALUES
  ('${SHOP_A}', 'A', NULL), ('${SHOP_B}', 'B', NULL), ('${SHOP_C}', 'C', NULL),
  ('${SHOP_D_DELETED}', 'D', now());
INSERT INTO public.shop_members (shop_id, user_id, role, created_at) VALUES
  ('${SHOP_A}', '${OWNER_A}',      'owner', '2026-01-10'),
  ('${SHOP_A}', '${CO_OWNER}',     'owner', '2026-01-10'),
  ('${SHOP_A}', '${STAFF}',        'staff', '2026-01-10'),
  ('${SHOP_A}', '${MULTI}',        'staff', '2026-01-10'),
  ('${SHOP_B}', '${MULTI}',        'owner', '2026-01-05'),
  ('${SHOP_A}', '${OTHER_ACTIVE}', 'staff', '2026-01-10'),
  ('${SHOP_C}', '${OTHER_ACTIVE}', 'staff', '2026-01-05'),
  ('${SHOP_A}', '${ADMIN}',        'staff', '2026-01-10'),
  ('${SHOP_A}', '${FALLBACK}',     'staff', '2026-01-10'),
  ('${SHOP_D_DELETED}', '${FALLBACK}', 'staff', '2026-01-01'),
  ('${SHOP_C}', '${FALLBACK}',     'staff', '2026-03-01'),
  ('${SHOP_B}', '${FALLBACK}',     'staff', '2026-02-01'),
  ('${SHOP_B}', '${OUTSIDER}',     'owner', '2026-01-05');
INSERT INTO public.profiles (id, shop_id, full_name, role, is_admin) VALUES
  ('${OWNER_A}',      '${SHOP_A}', 'Owner A',  'owner', false),
  ('${CO_OWNER}',     '${SHOP_A}', 'Co Owner', 'owner', false),
  ('${STAFF}',        '${SHOP_A}', 'Staff',    'staff', false),
  ('${MULTI}',        '${SHOP_A}', 'Multi',    'staff', false),
  ('${OTHER_ACTIVE}', '${SHOP_C}', 'Other',    'staff', false),
  ('${ADMIN}',        '${SHOP_A}', 'Admin',    'staff', true),
  ('${FALLBACK}',     '${SHOP_A}', 'Fallback', 'staff', false),
  ('${OUTSIDER}',     '${SHOP_B}', 'Outsider', 'owner', false);
INSERT INTO public.sync_queue (shop_id, user_id, payload) VALUES
  ('${SHOP_A}', '${STAFF}', '{"command":"RECORD_SALE"}'),
  ('${SHOP_A}', '${STAFF}', '{"command":"RECORD_CUSTOMER_PAYMENT"}');
`;

// ─── Wrapper ──────────────────────────────────────────────────────────────────

type Outcome = { ok: true } | { ok: false; code?: string; message: string };

class Db {
  constructor(readonly pg: PGlite) {}

  static async create(opts: { fix: boolean }): Promise<Db> {
    const db = new Db(new PGlite());
    await db.exec(preFixEnvironment());
    if (opts.fix) await db.exec(read(FIX));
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

  async as(uid: string | null): Promise<void> {
    await this.pg.exec("RESET ROLE");
    await this.pg.query(
      "SELECT set_config('request.jwt.claim.sub', $1, false)",
      [uid ?? ""],
    );
    await this.pg.exec(uid ? "SET ROLE authenticated" : "SET ROLE anon");
  }

  async call(sql: string, uid: string | null): Promise<Outcome> {
    await this.as(uid);
    try {
      await this.pg.query(sql);
      return { ok: true };
    } catch (e) {
      const err = e as Error & { code?: string };
      return { ok: false, code: err.code, message: err.message };
    } finally {
      await this.pg.exec("RESET ROLE");
    }
  }

  remove(
    caller: string | null,
    shop: string,
    target: string,
  ): Promise<Outcome> {
    return this.call(
      `SELECT public.remove_staff_member('${shop}', '${target}')`,
      caller,
    );
  }

  setRole(
    caller: string,
    shop: string,
    target: string,
    role: string,
  ): Promise<Outcome> {
    return this.call(
      `SELECT public.set_member_role('${shop}', '${target}', '${role}')`,
      caller,
    );
  }

  async q<T = Record<string, unknown>>(sql: string): Promise<T[]> {
    await this.pg.exec("RESET ROLE");
    return (await this.pg.query<T>(sql)).rows;
  }

  async memberships(
    user: string,
  ): Promise<Array<{ shop_id: string; role: string }>> {
    return this.q(
      `SELECT shop_id, role::text AS role FROM public.shop_members WHERE user_id = '${user}' ORDER BY shop_id`,
    );
  }

  async activeShop(user: string): Promise<string | null> {
    return (
      await this.q<{ shop_id: string | null }>(
        `SELECT shop_id FROM public.profiles WHERE id = '${user}'`,
      )
    )[0].shop_id;
  }

  async removedAudit(): Promise<
    Array<{ user_id: string | null; removed_user: string; shop_id: string }>
  > {
    return this.q(
      `SELECT user_id, payload->>'removed_user' AS removed_user, shop_id
         FROM public.audit_logs WHERE event_type = 'MEMBER_REMOVED' ORDER BY created_at`,
    );
  }

  async count(table: string): Promise<number> {
    return (
      await this.q<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)
    )[0].n;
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

const failed = (code: string, message: RegExp) => ({
  ok: false,
  code,
  message: expect.stringMatching(message),
});

// ─── D1: defects reproduce before the fix ─────────────────────────────────────

describe("before 20261112150000 — defects reproduce", () => {
  it("D1: an owner can remove a co-owner, and demote a co-owner, via direct RPC", async () => {
    db = await Db.create({ fix: false });
    expect(await db.remove(OWNER_A, SHOP_A, CO_OWNER)).toEqual({ ok: true });
    expect(await db.memberships(CO_OWNER)).toEqual([]);

    db = await Db.create({ fix: false });
    expect(await db.setRole(OWNER_A, SHOP_A, CO_OWNER, "staff")).toEqual({
      ok: true,
    });
    expect(await db.memberships(CO_OWNER)).toEqual([
      { shop_id: SHOP_A, role: "staff" },
    ]);
  });
});

// ─── After the fix: successful removals ───────────────────────────────────────

describe("after 20261112150000 — owner removes staff from their own shop only", () => {
  it("D2: single-shop staff: membership gone, active shop -> NULL, one MEMBER_REMOVED with the real actor", async () => {
    db = await Db.create({ fix: true });
    expect(await db.remove(OWNER_A, SHOP_A, STAFF)).toEqual({ ok: true });
    expect(await db.memberships(STAFF)).toEqual([]);
    expect(await db.activeShop(STAFF)).toBeNull();
    expect(await db.removedAudit()).toEqual([
      { user_id: OWNER_A, removed_user: STAFF, shop_id: SHOP_A },
    ]);
    expect(await db.count("auth.users")).toBe(8);
    expect(
      (await db.q(`SELECT 1 FROM public.profiles WHERE id = '${STAFF}'`))
        .length,
    ).toBe(1);
  });

  it("D3: cross-shop: staff of A who owns B keeps B (and ownership); active shop A -> B", async () => {
    db = await Db.create({ fix: true });
    expect(await db.remove(OWNER_A, SHOP_A, MULTI)).toEqual({ ok: true });
    expect(await db.memberships(MULTI)).toEqual([
      { shop_id: SHOP_B, role: "owner" },
    ]);
    expect(await db.activeShop(MULTI)).toBe(SHOP_B);
    expect(
      (
        await db.q<{ role: string }>(
          `SELECT role::text AS role FROM public.profiles WHERE id = '${MULTI}'`,
        )
      )[0].role,
    ).toBe("staff");
  });

  it("D4: active shop elsewhere (C) is never overwritten", async () => {
    db = await Db.create({ fix: true });
    expect(await db.remove(OWNER_A, SHOP_A, OTHER_ACTIVE)).toEqual({
      ok: true,
    });
    expect(await db.memberships(OTHER_ACTIVE)).toEqual([
      { shop_id: SHOP_C, role: "staff" },
    ]);
    expect(await db.activeShop(OTHER_ACTIVE)).toBe(SHOP_C);
  });

  it("D5: fallback skips soft-deleted shops and picks the earliest remaining membership", async () => {
    db = await Db.create({ fix: true });
    expect(await db.remove(OWNER_A, SHOP_A, FALLBACK)).toEqual({ ok: true });
    // D (2026-01-01) is soft-deleted; B (2026-02-01) beats C (2026-03-01).
    expect(await db.activeShop(FALLBACK)).toBe(SHOP_B);
    expect(
      (await db.memberships(FALLBACK)).map((m) => m.shop_id).sort(),
    ).toEqual([SHOP_B, SHOP_C, SHOP_D_DELETED].sort());
  });

  it("D16: pending sync_queue rows are preserved", async () => {
    db = await Db.create({ fix: true });
    const before = await db.q(`SELECT * FROM public.sync_queue ORDER BY id`);
    expect(await db.remove(OWNER_A, SHOP_A, STAFF)).toEqual({ ok: true });
    expect(await db.q(`SELECT * FROM public.sync_queue ORDER BY id`)).toEqual(
      before,
    );
    expect(before).toHaveLength(2);
  });
});

// ─── After the fix: rejections ────────────────────────────────────────────────

describe("after 20261112150000 — rejected removals change nothing", () => {
  async function unchanged(d: Db) {
    return {
      members: await d.count("public.shop_members"),
      audit: await d.count("public.audit_logs"),
      profiles: await d.q(
        `SELECT id, shop_id, role::text, is_admin FROM public.profiles ORDER BY id`,
      ),
    };
  }

  it.each([
    [
      "D6: co-owner (direct RPC)",
      OWNER_A,
      SHOP_A,
      CO_OWNER,
      "42501",
      /Shop owners cannot be removed/,
    ],
    [
      "D9: platform admin",
      OWNER_A,
      SHOP_A,
      ADMIN,
      "42501",
      /Platform administrators cannot be removed/,
    ],
    [
      "D10a: caller is staff, not owner",
      STAFF,
      SHOP_A,
      MULTI,
      "42501",
      /Only shop owners can remove members/,
    ],
    [
      "D10b: owner of B passes shop A",
      OUTSIDER,
      SHOP_A,
      STAFF,
      "42501",
      /Only shop owners can remove members/,
    ],
    [
      "D10c: owner of A passes shop B (where target owns)",
      OWNER_A,
      SHOP_B,
      MULTI,
      "42501",
      /Only shop owners can remove members/,
    ],
    [
      "D11: self-removal",
      OWNER_A,
      SHOP_A,
      OWNER_A,
      "22023",
      /cannot remove yourself/,
    ],
    [
      "D12: target not a member of A",
      OWNER_A,
      SHOP_A,
      OUTSIDER,
      "P0002",
      /not a member of this shop/,
    ],
  ])("%s", async (_label, caller, shop, target, code, msg) => {
    db = await Db.create({ fix: true });
    const before = await unchanged(db);
    expect(await db.remove(caller, shop, target)).toEqual(failed(code, msg));
    expect(await unchanged(db)).toEqual(before);
  });

  it("D13: anon cannot execute either function", async () => {
    db = await Db.create({ fix: true });
    expect(await db.remove(null, SHOP_A, STAFF)).toEqual(
      failed("42501", /permission denied/),
    );
    expect(
      await db.call(
        `SELECT public.set_member_role('${SHOP_A}', '${STAFF}', 'owner')`,
        null,
      ),
    ).toEqual(failed("42501", /permission denied/));
    expect(await db.memberships(STAFF)).toEqual([
      { shop_id: SHOP_A, role: "staff" },
    ]);
  });
});

// ─── set_member_role co-owner protection ──────────────────────────────────────

describe("after 20261112150000 — set_member_role", () => {
  it("D8: an owner cannot demote a co-owner (then remove them)", async () => {
    db = await Db.create({ fix: true });
    expect(await db.setRole(OWNER_A, SHOP_A, CO_OWNER, "staff")).toEqual(
      failed("42501", /Owners cannot be demoted by other owners/),
    );
    expect(await db.memberships(CO_OWNER)).toEqual([
      { shop_id: SHOP_A, role: "owner" },
    ]);
    expect(await db.remove(OWNER_A, SHOP_A, CO_OWNER)).toEqual(
      failed("42501", /Shop owners cannot be removed/),
    );
  });

  it("D8b: promoting staff to owner, and existing guards, still work", async () => {
    db = await Db.create({ fix: true });
    expect(await db.setRole(OWNER_A, SHOP_A, STAFF, "owner")).toEqual({
      ok: true,
    });
    expect(await db.memberships(STAFF)).toEqual([
      { shop_id: SHOP_A, role: "owner" },
    ]);
    // profiles.role synced through the 012 role guard + is_admin guard triggers (definer context).
    expect(
      (
        await db.q<{ role: string }>(
          `SELECT role::text AS role FROM public.profiles WHERE id = '${STAFF}'`,
        )
      )[0].role,
    ).toBe("owner");
    // on_member_modified logs the role change once, with the real actor.
    expect(
      await db.q(`SELECT user_id, payload->>'target_user' AS target, payload->>'new_role' AS new_role
                    FROM public.audit_logs WHERE event_type = 'MEMBER_ROLE_CHANGE'`),
    ).toEqual([{ user_id: OWNER_A, target: STAFF, new_role: "owner" }]);
    // A rejected demotion writes no audit row.
    await db.setRole(OWNER_A, SHOP_A, CO_OWNER, "staff");
    expect(await db.count("public.audit_logs")).toBe(1);
    expect(await db.setRole(STAFF, SHOP_A, STAFF, "staff")).toEqual(
      failed("42501", /Cannot change your own role/),
    );
    expect(await db.setRole(MULTI, SHOP_A, OTHER_ACTIVE, "owner")).toEqual(
      failed("42501", /Only shop owners can change member roles/),
    );
  });
});

// ─── Atomicity ────────────────────────────────────────────────────────────────

describe("after 20261112150000 — one transaction", () => {
  it("D14: if the profile update fails, the membership delete and audit row roll back", async () => {
    db = await Db.create({ fix: true });
    await db.exec(`
      CREATE FUNCTION public.test_fail_profile_update() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'injected profile failure'; END $$;
      CREATE TRIGGER test_fail_profile_update BEFORE UPDATE OF shop_id ON public.profiles
        FOR EACH ROW EXECUTE FUNCTION public.test_fail_profile_update();`);
    const audit = await db.count("public.audit_logs");
    expect(await db.remove(OWNER_A, SHOP_A, STAFF)).toEqual({
      ok: false,
      code: "P0001",
      message: "injected profile failure",
    });
    expect(await db.memberships(STAFF)).toEqual([
      { shop_id: SHOP_A, role: "staff" },
    ]);
    expect(await db.activeShop(STAFF)).toBe(SHOP_A);
    expect(await db.count("public.audit_logs")).toBe(audit);
  });

  it("D15: if the audit insert fails, the membership delete and profile update roll back", async () => {
    db = await Db.create({ fix: true });
    await db.exec(`
      CREATE FUNCTION public.test_fail_audit() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'injected audit failure'; END $$;
      CREATE TRIGGER test_fail_audit BEFORE INSERT ON public.audit_logs
        FOR EACH ROW EXECUTE FUNCTION public.test_fail_audit();`);
    expect(await db.remove(OWNER_A, SHOP_A, MULTI)).toEqual({
      ok: false,
      code: "P0001",
      message: "injected audit failure",
    });
    expect(await db.memberships(MULTI)).toEqual([
      { shop_id: SHOP_A, role: "staff" },
      { shop_id: SHOP_B, role: "owner" },
    ]);
    expect(await db.activeShop(MULTI)).toBe(SHOP_A);
  });
});

// ─── Migration safety ─────────────────────────────────────────────────────────

describe("20261112150000 — migration safety", () => {
  it("D17a: atomic — a failure before COMMIT leaves the old functions in place", async () => {
    db = new Db(new PGlite());
    await db.exec(preFixEnvironment());
    await db.exec(SEED);
    expect(
      await db.tryExec(withInjectedFailureBeforeCommit(read(FIX))),
    ).toMatch(/division by zero/);
    // Old behaviour still present: co-owner removal succeeds.
    expect(await db.remove(OWNER_A, SHOP_A, CO_OWNER)).toEqual({ ok: true });
  });

  it("D17d: replaces the existing functions in place — same signatures, no overloads, owner kept", async () => {
    db = new Db(new PGlite());
    await db.exec(preFixEnvironment());
    const sig = () =>
      db!
        .q(`SELECT p.oid::int AS oid, p.proname, pg_get_function_identity_arguments(p.oid) AS args,
                    pg_get_function_result(p.oid) AS result, pg_get_userbyid(p.proowner) AS owner
               FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname = 'public' AND p.proname IN ('remove_staff_member', 'set_member_role')
              ORDER BY p.proname`);
    const before = await sig();
    await db.exec(read(FIX));
    const after = await sig();
    expect(after).toEqual(before); // same oid => CREATE OR REPLACE, not a new overload
    expect(after.map((r) => [r.proname, r.args, r.result])).toEqual([
      ["remove_staff_member", "p_shop_id uuid, p_user_id uuid", "void"],
      [
        "set_member_role",
        "p_shop_id uuid, p_user_id uuid, p_new_role user_role",
        "void",
      ],
    ]);
  });

  it("D17b: re-runnable and modifies no rows", async () => {
    db = await Db.create({ fix: true });
    const snapshot = async () => ({
      m: await db!.q(
        `SELECT shop_id, user_id, role::text FROM public.shop_members ORDER BY shop_id, user_id`,
      ),
      p: await db!.q(
        `SELECT id, shop_id, role::text, is_admin FROM public.profiles ORDER BY id`,
      ),
      a: await db!.count("public.audit_logs"),
    });
    const before = await snapshot();
    expect(await db.tryExec(read(FIX))).toBeNull();
    expect(await snapshot()).toEqual(before);
  });

  it("D17c: both functions are SECURITY DEFINER with a pinned search_path; authenticated may execute", async () => {
    db = await Db.create({ fix: true });
    const rows = await db.q<{
      proname: string;
      prosecdef: boolean;
      cfg: string;
      can_exec: boolean;
      anon_exec: boolean;
    }>(`
      SELECT proname, prosecdef, array_to_string(proconfig, ',') AS cfg,
             has_function_privilege('authenticated', oid, 'EXECUTE') AS can_exec,
             has_function_privilege('anon', oid, 'EXECUTE') AS anon_exec
        FROM pg_proc WHERE proname IN ('remove_staff_member', 'set_member_role') ORDER BY proname`);
    expect(rows).toEqual([
      {
        proname: "remove_staff_member",
        prosecdef: true,
        cfg: "search_path=pg_catalog, public, pg_temp",
        can_exec: true,
        anon_exec: false,
      },
      {
        proname: "set_member_role",
        prosecdef: true,
        cfg: "search_path=pg_catalog, public, pg_temp",
        can_exec: true,
        anon_exec: false,
      },
    ]);
  });
});
