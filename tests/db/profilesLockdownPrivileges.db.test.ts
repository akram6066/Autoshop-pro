/**
 * Privilege-model regression suite for 20261112120000_lockdown_profiles_is_admin.sql.
 *
 * PostgreSQL facts this suite pins (PG 16, in-process PGlite, no network):
 *
 *   * REVOKE UPDATE ON TABLE t FROM r also removes the COLUMN-level UPDATE
 *     privileges that were granted to r by the SAME grantor (the table owner).
 *   * It does NOT remove
 *       - privileges held by PUBLIC (a role's effective privilege is the union
 *         of its own grants, PUBLIC's grants and its role memberships),
 *       - privileges that ANOTHER grantor (a role that held GRANT OPTION)
 *         granted: REVOKE only removes what the revoking role granted,
 *       - privileges inherited through role membership.
 *
 * So `REVOKE ... FROM anon, authenticated` + `GRANT UPDATE (full_name)` alone does
 * not guarantee "authenticated can update full_name only". The corrected
 * migration also revokes from PUBLIC and from every column, re-runs the revoke
 * as any other grantor it is allowed to become, and then ASSERTS the end state,
 * aborting (and rolling everything back) if anything survives.
 *
 * Run with: npm run test:db
 */
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const MIGRATION = readFileSync(
  resolve(
    __dirname,
    "../../supabase/migrations/20261112120000_lockdown_profiles_is_admin.sql",
  ),
  "utf8",
).replace(/^﻿/, "");

/** The two privilege statements of the ORIGINAL migration, verbatim. */
const ORIGINAL_PRIVILEGE_STATEMENTS = `
REVOKE UPDATE ON TABLE public.profiles FROM anon, authenticated;
GRANT UPDATE (full_name) ON TABLE public.profiles TO authenticated;
`;

/**
 * The post-application check recommended for production: every column, every
 * client role, EFFECTIVE privilege (table, column, PUBLIC and inherited).
 * Expected result after the lockdown: zero rows.
 */
const SURVIVING_UPDATE_SQL = `
SELECT r.rolname || '.' || a.attname AS surviving
  FROM pg_attribute a
 CROSS JOIN (SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated')) r
 WHERE a.attrelid = 'public.profiles'::regclass
   AND a.attnum > 0
   AND NOT a.attisdropped
   AND has_column_privilege(r.rolname, 'public.profiles', a.attname, 'UPDATE')
   AND NOT (r.rolname = 'authenticated' AND a.attname = 'full_name')
 ORDER BY 1`;

const PROFILES_DDL = `
CREATE TABLE public.profiles (
  id         uuid PRIMARY KEY,
  full_name  text,
  role       text,
  shop_id    uuid,
  is_admin   boolean NOT NULL DEFAULT false,
  created_at timestamptz DEFAULT now()
);`;

const ROLES = `
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN BYPASSRLS;
CREATE ROLE other_grantor NOLOGIN;
CREATE ROLE grp_writer NOLOGIN;
CREATE ROLE migrator NOLOGIN;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role, other_grantor, migrator;
GRANT CREATE ON SCHEMA public TO migrator;`;

const SEED = `
INSERT INTO public.profiles (id, full_name, role, is_admin) VALUES
  ('00000000-0000-4000-8000-000000000001', 'User',  'staff', false),
  ('00000000-0000-4000-8000-000000000002', 'Admin', 'staff', true);`;

const U1 = "00000000-0000-4000-8000-000000000001";

type Setup = {
  /** SQL run once the table exists, as its owner. */
  after?: string;
  /** Create the table as a NON-superuser owner (the migration runs as that role). */
  asMigrator?: boolean;
};

class Db {
  constructor(readonly pg: PGlite) {}

  static async create(setup: Setup = {}): Promise<Db> {
    const db = new Db(new PGlite());
    await db.pg.exec(ROLES);
    const owner = setup.asMigrator ? "migrator" : "postgres";
    await db.pg.exec(
      `ALTER DEFAULT PRIVILEGES FOR ROLE ${owner} IN SCHEMA public
         GRANT ALL ON TABLES TO anon, authenticated, service_role;`,
    );
    if (setup.asMigrator) await db.pg.exec("SET ROLE migrator");
    await db.pg.exec(PROFILES_DDL);
    if (setup.asMigrator) await db.pg.exec("RESET ROLE");
    await db.pg.exec(SEED);
    if (setup.after) await db.pg.exec(setup.after);
    return db;
  }

  /**
   * Run a script as `role` (default: the superuser); always leaves the session reset.
   *
   * `login: true` switches the SESSION user (SET SESSION AUTHORIZATION), i.e. the
   * script runs like a real non-superuser login (what `supabase db push` is):
   * SET ROLE inside it is then permission-checked against that role's own
   * memberships. Plain SET ROLE keeps the superuser as session user, which can
   * become any role.
   */
  async run(sql: string, role?: string, login = false): Promise<string | null> {
    try {
      if (role) {
        await this.pg.exec(
          login ? `SET SESSION AUTHORIZATION ${role}` : `SET ROLE ${role}`,
        );
      }
      await this.pg.exec(sql);
      return null;
    } catch (e) {
      await this.pg.exec("ROLLBACK").catch(() => undefined);
      return (e as Error).message;
    } finally {
      await this.pg.exec("RESET ROLE").catch(() => undefined);
      await this.pg.exec("RESET SESSION AUTHORIZATION").catch(() => undefined);
    }
  }

  async rows<T = Record<string, unknown>>(sql: string): Promise<T[]> {
    await this.pg.exec("RESET ROLE");
    return (await this.pg.query<T>(sql)).rows;
  }

  async surviving(): Promise<string[]> {
    return (await this.rows<{ surviving: string }>(SURVIVING_UPDATE_SQL)).map(
      (r) => r.surviving,
    );
  }

  async can(role: string, col: string): Promise<boolean> {
    return (
      await this.rows<{ v: boolean }>(
        `SELECT has_column_privilege('${role}','public.profiles','${col}','UPDATE') AS v`,
      )
    )[0].v;
  }

  /** Everything that must be unchanged when the migration aborts. */
  async fingerprint(): Promise<string> {
    const acl = await this.rows(`
      SELECT 'table' AS scope, '' AS col, coalesce(r.rolname,'PUBLIC') AS grantee,
             pg_get_userbyid(x.grantor) AS grantor, x.privilege_type AS priv
        FROM pg_class c CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) x
        LEFT JOIN pg_roles r ON r.oid = x.grantee
       WHERE c.oid = 'public.profiles'::regclass
      UNION ALL
      SELECT 'column', a.attname, coalesce(r.rolname,'PUBLIC'), pg_get_userbyid(x.grantor), x.privilege_type
        FROM pg_attribute a CROSS JOIN LATERAL aclexplode(a.attacl) x
        LEFT JOIN pg_roles r ON r.oid = x.grantee
       WHERE a.attrelid = 'public.profiles'::regclass AND a.attacl IS NOT NULL
      ORDER BY 1, 2, 3, 4, 5`);
    const trg = await this.rows(
      `SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.profiles'::regclass AND NOT tgisinternal ORDER BY 1`,
    );
    const fn = await this.rows(
      `SELECT proname FROM pg_proc WHERE proname = 'profiles_block_is_admin_change'`,
    );
    return JSON.stringify({ acl, trg, fn });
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

// ─── Hostile starting states ──────────────────────────────────────────────────

const OTHER_GRANTOR_COLUMN = `
  GRANT UPDATE ON TABLE public.profiles TO other_grantor WITH GRANT OPTION;
  SET ROLE other_grantor;
  GRANT UPDATE (is_admin) ON public.profiles TO authenticated;
  RESET ROLE;`;
const OTHER_GRANTOR_TABLE = `
  GRANT UPDATE ON TABLE public.profiles TO other_grantor WITH GRANT OPTION;
  SET ROLE other_grantor;
  GRANT UPDATE ON TABLE public.profiles TO authenticated, anon;
  RESET ROLE;`;

const SCENARIOS: Array<[string, string]> = [
  ["Supabase defaults only (table-level ALL)", ""],
  [
    "012-style column grants by the owner on top of table-level ALL",
    `REVOKE UPDATE (role) ON public.profiles FROM authenticated;
     GRANT UPDATE (full_name, shop_id) ON public.profiles TO authenticated;`,
  ],
  [
    "column-level grants only (table-level already revoked)",
    `REVOKE UPDATE ON TABLE public.profiles FROM anon, authenticated;
     GRANT UPDATE (is_admin, role, shop_id) ON public.profiles TO authenticated;`,
  ],
  [
    "PUBLIC holds table-level UPDATE",
    `GRANT UPDATE ON TABLE public.profiles TO PUBLIC;`,
  ],
  [
    "PUBLIC holds column-level UPDATE(is_admin)",
    `REVOKE UPDATE ON TABLE public.profiles FROM anon, authenticated;
     GRANT UPDATE (is_admin) ON public.profiles TO PUBLIC;`,
  ],
  [
    "PUBLIC holds column-level UPDATE(role, shop_id)",
    `REVOKE UPDATE ON TABLE public.profiles FROM anon, authenticated;
     GRANT UPDATE (role, shop_id) ON public.profiles TO PUBLIC;`,
  ],
  ["another grantor granted column UPDATE(is_admin)", OTHER_GRANTOR_COLUMN],
  ["another grantor granted table-level UPDATE", OTHER_GRANTOR_TABLE],
];

describe("the ORIGINAL privilege statements are not enough (documents the defect)", () => {
  it("PUBLIC table-level UPDATE survives: anon and authenticated can still write is_admin", async () => {
    db = await Db.create({
      after: `GRANT UPDATE ON TABLE public.profiles TO PUBLIC;`,
    });
    expect(await db.run(ORIGINAL_PRIVILEGE_STATEMENTS)).toBeNull();
    expect(await db.surviving()).toContain("authenticated.is_admin");
    expect(await db.surviving()).toContain("anon.is_admin");
  });

  it("PUBLIC column-level UPDATE survives, and has_table_privilege alone does not show it", async () => {
    db = await Db.create({
      after: `REVOKE UPDATE ON TABLE public.profiles FROM anon, authenticated;
              GRANT UPDATE (is_admin) ON public.profiles TO PUBLIC;`,
    });
    expect(await db.run(ORIGINAL_PRIVILEGE_STATEMENTS)).toBeNull();
    expect(await db.surviving()).toEqual([
      "anon.is_admin",
      "authenticated.is_admin",
    ]);
    const t = await db.rows<{ v: boolean }>(
      `SELECT has_table_privilege('authenticated','public.profiles','UPDATE') AS v`,
    );
    expect(t[0].v).toBe(false); // a table-level-only check would have passed
  });

  it("a column grant made by ANOTHER grantor survives the owner's REVOKE", async () => {
    db = await Db.create({ after: OTHER_GRANTOR_COLUMN });
    expect(await db.run(ORIGINAL_PRIVILEGE_STATEMENTS)).toBeNull();
    expect(await db.surviving()).toEqual(["authenticated.is_admin"]);
  });

  it("privilege inherited through role membership survives", async () => {
    db = await Db.create({
      after: `GRANT UPDATE ON TABLE public.profiles TO grp_writer; GRANT grp_writer TO authenticated;`,
    });
    expect(await db.run(ORIGINAL_PRIVILEGE_STATEMENTS)).toBeNull();
    expect((await db.surviving()).length).toBeGreaterThan(0);
  });

  it("same-grantor grants ARE removed (the part that does work)", async () => {
    db = await Db.create({
      after: `REVOKE UPDATE ON TABLE public.profiles FROM authenticated;
              GRANT UPDATE (is_admin, role, shop_id) ON public.profiles TO authenticated;`,
    });
    expect(await db.run(ORIGINAL_PRIVILEGE_STATEMENTS)).toBeNull();
    expect(await db.surviving()).toEqual([]);
  });
});

// ─── The corrected migration ──────────────────────────────────────────────────

describe("corrected migration: authenticated can update full_name ONLY, whatever the starting grants", () => {
  it.each(SCENARIOS)("%s", async (_name, after) => {
    db = await Db.create({ after });
    expect(await db.run(MIGRATION)).toBeNull();

    expect(await db.surviving()).toEqual([]);
    expect(await db.can("authenticated", "full_name")).toBe(true);
    for (const col of ["id", "role", "shop_id", "is_admin", "created_at"]) {
      expect(await db.can("authenticated", col), `authenticated.${col}`).toBe(
        false,
      );
    }
    for (const col of ["id", "full_name", "role", "shop_id", "is_admin"]) {
      expect(await db.can("anon", col), `anon.${col}`).toBe(false);
    }
    // service_role is untouched
    expect(await db.can("service_role", "is_admin")).toBe(true);
  });

  it.each(SCENARIOS)(
    "%s: the real UPDATEs behave accordingly",
    async (_name, after) => {
      db = await Db.create({ after });
      expect(await db.run(MIGRATION)).toBeNull();

      expect(
        await db.run(
          `UPDATE public.profiles SET full_name = 'New' WHERE id = '${U1}'`,
          "authenticated",
        ),
      ).toBeNull();
      for (const set of [
        "is_admin = true",
        "role = 'owner'",
        "shop_id = gen_random_uuid()",
      ]) {
        const err = await db.run(
          `UPDATE public.profiles SET ${set} WHERE id = '${U1}'`,
          "authenticated",
        );
        expect(err, set).toMatch(/permission denied|cannot be changed/);
      }
      const anonErr = await db.run(
        `UPDATE public.profiles SET full_name = 'x' WHERE id = '${U1}'`,
        "anon",
      );
      expect(anonErr).toMatch(/permission denied/);
      // service_role (admin panel) still can
      expect(
        await db.run(
          `UPDATE public.profiles SET is_admin = true WHERE id = '${U1}'`,
          "service_role",
        ),
      ).toBeNull();
    },
  );

  it("a NON-superuser owner (as on Supabase) handles PUBLIC grants it owns", async () => {
    db = await Db.create({
      asMigrator: true,
      after: `GRANT UPDATE ON TABLE public.profiles TO PUBLIC;`,
    });
    expect(await db.run(MIGRATION, "migrator", true)).toBeNull();
    expect(await db.surviving()).toEqual([]);
  });

  it("the post-application check returns zero rows once applied, and is re-runnable", async () => {
    db = await Db.create({ after: OTHER_GRANTOR_TABLE });
    expect(await db.run(MIGRATION)).toBeNull();
    expect(await db.run(MIGRATION)).toBeNull();
    expect(await db.surviving()).toEqual([]);
  });
});

describe("corrected migration fails closed: it aborts and changes NOTHING if a privilege cannot be removed", () => {
  it("privilege inherited through role membership: aborts, names the column, rolls back", async () => {
    db = await Db.create({
      after: `GRANT UPDATE ON TABLE public.profiles TO grp_writer; GRANT grp_writer TO authenticated;`,
    });
    const before = await db.fingerprint();
    const err = await db.run(MIGRATION);
    expect(err).toMatch(/lockdown incomplete/i);
    expect(err).toMatch(/authenticated\.is_admin/);
    expect(await db.fingerprint()).toBe(before); // atomic: grants and trigger untouched
  });

  it("another grantor the migration role cannot become: aborts, names the column, rolls back", async () => {
    db = await Db.create({ asMigrator: true });
    // the OWNER (migrator) delegates to other_grantor, which grants onward
    expect(
      await db.run(
        `GRANT UPDATE ON TABLE public.profiles TO other_grantor WITH GRANT OPTION;`,
        "migrator",
      ),
    ).toBeNull();
    expect(
      await db.run(
        `GRANT UPDATE (is_admin) ON public.profiles TO authenticated;`,
        "other_grantor",
      ),
    ).toBeNull();
    // the premise: the surviving grant really was made by the OTHER grantor
    const premise = await db.rows<{ grantor: string }>(
      `SELECT pg_get_userbyid(x.grantor) AS grantor
         FROM pg_attribute a CROSS JOIN LATERAL aclexplode(a.attacl) x
        WHERE a.attrelid = 'public.profiles'::regclass AND a.attname = 'is_admin'
          AND x.privilege_type = 'UPDATE'`,
    );
    expect(premise.map((p) => p.grantor)).toEqual(["other_grantor"]);

    const before = await db.fingerprint();
    // As a real login, migrator is not a member of other_grantor: it cannot SET ROLE to it.
    const err = await db.run(MIGRATION, "migrator", true);
    expect(err).toMatch(/lockdown incomplete/i);
    expect(err).toMatch(/authenticated\.is_admin/);
    expect(await db.fingerprint()).toBe(before);
  });

  it("the same foreign grantor IS handled when the migration role can become it (superuser)", async () => {
    db = await Db.create({ after: OTHER_GRANTOR_COLUMN });
    expect(await db.run(MIGRATION)).toBeNull();
    expect(await db.surviving()).toEqual([]);
  });
});

describe("the migration text itself", () => {
  it("revokes from PUBLIC explicitly and ends with an end-state assertion", () => {
    expect(MIGRATION).toMatch(
      /REVOKE UPDATE ON TABLE public\.profiles FROM PUBLIC, anon, authenticated/,
    );
    expect(MIGRATION).toMatch(/lockdown incomplete/i);
    // the assertion is inside the transaction, before COMMIT
    expect(MIGRATION.indexOf("lockdown incomplete")).toBeLessThan(
      MIGRATION.lastIndexOf("COMMIT;"),
    );
  });
});
