/**
 * PostgreSQL 17: the MAINTAIN privilege on client roles (migration
 * 20261204100000_revoke_maintain_from_client_roles.sql) and the matching
 * future-table proposal.
 *
 * MAINTAIN (VACUUM / ANALYZE / CLUSTER / REFRESH MATERIALIZED VIEW / REINDEX /
 * LOCK TABLE) exists only from PostgreSQL 17, which is why this is a Docker test:
 * PGlite (PostgreSQL 16) cannot even parse the keyword. The PostgreSQL 16
 * behaviour (the migration is a no-op) is tested in tests/db/revokeMaintain.db.test.ts.
 *
 * Run with: npm run test:docker
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
  admin,
  anon,
  createDatabase,
  id,
  scalar,
  sql,
  superuser,
  user,
} from "./pgDocker";

const ROOT = resolve(__dirname, "../..");
const MIGRATION = readFileSync(
  resolve(
    ROOT,
    "supabase/migrations/20261204100000_revoke_maintain_from_client_roles.sql",
  ),
  "utf8",
);
const PROPOSAL = readFileSync(
  resolve(
    ROOT,
    "supabase/proposals/20261126141000_default_table_privileges.sql",
  ),
  "utf8",
);

const REL =
  "c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p','m')";

/** Every public table-like relation the client roles hold MAINTAIN on. */
const clientMaintainHolders = (db: string) =>
  sql(
    db,
    admin,
    `SELECT c.relname, r.rolname FROM pg_class c, (VALUES ('anon'),('authenticated')) AS r(rolname)
                   WHERE ${REL} AND has_table_privilege(r.rolname, c.oid, 'MAINTAIN') ORDER BY 1, 2`,
  ).rows;

/** The ACL of every relation with the MAINTAIN entries removed (everything else must stay identical). */
const aclWithoutMaintain = (db: string) =>
  sql(
    db,
    admin,
    `SELECT c.relname, coalesce(string_agg(a.grantee::regrole::text || ':' || a.privilege_type, ',' ORDER BY a.grantee::regrole::text, a.privilege_type), '')
                    FROM pg_class c LEFT JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a ON a.privilege_type <> 'MAINTAIN'
                   WHERE ${REL} GROUP BY c.relname ORDER BY 1`,
  ).rows;

const serviceMaintain = (db: string) =>
  sql(
    db,
    admin,
    `SELECT c.relname FROM pg_class c WHERE ${REL} AND has_table_privilege('service_role', c.oid, 'MAINTAIN') ORDER BY 1`,
  ).rows;

const grantEverywhere = (db: string) =>
  sql(
    db,
    admin,
    `DO $$ DECLARE r regclass; BEGIN
    FOR r IN SELECT c.oid::regclass FROM pg_class c WHERE ${REL} LOOP
      EXECUTE format('GRANT MAINTAIN ON TABLE %s TO anon, authenticated', r);
    END LOOP; END $$`,
  );

describe("migration 20261204100000: MAINTAIN is revoked from anon and authenticated", () => {
  let db: string;
  beforeAll(() => {
    db = createDatabase("maintain_t");
  });

  it("is PostgreSQL 17 (MAINTAIN exists)", () => {
    expect(
      Number(scalar(db, admin, "SHOW server_version_num")),
    ).toBeGreaterThanOrEqual(170000);
  });

  it("after the full chain, no public table, partitioned table or materialized view grants it to a client role", () => {
    expect(clientMaintainHolders(db)).toEqual([]);
    expect(
      scalar(db, admin, `SELECT count(*) FROM pg_class c WHERE ${REL}`),
    ).not.toBe("0");
  });

  it("the finding was real: with MAINTAIN granted a client role can take an ACCESS EXCLUSIVE lock (a write outage)", () => {
    grantEverywhere(db);
    expect(clientMaintainHolders(db).length).toBeGreaterThan(40);
    sql(
      db,
      admin,
      `INSERT INTO auth.users(id,email,raw_user_meta_data) VALUES ('${id(1)}','m@t.test','{}')`,
    );
    const locked = sql(
      db,
      user(id(1)),
      "BEGIN; LOCK TABLE public.products IN ACCESS EXCLUSIVE MODE; ROLLBACK;",
    );
    expect(locked.ok).toBe(true); // a client role could do this
    const anonLocked = sql(
      db,
      anon,
      "BEGIN; LOCK TABLE public.sales IN ACCESS EXCLUSIVE MODE; ROLLBACK;",
    );
    expect(anonLocked.ok).toBe(true);
  });

  it("running the migration removes it again, changes no other privilege, and leaves service_role alone", () => {
    const aclBefore = aclWithoutMaintain(db);
    const svcBefore = serviceMaintain(db);
    expect(svcBefore.length).toBeGreaterThan(40);
    const r = sql(db, admin, MIGRATION);
    expect(r.ok).toBe(true);
    expect(clientMaintainHolders(db)).toEqual([]);
    expect(aclWithoutMaintain(db)).toEqual(aclBefore);
    expect(serviceMaintain(db)).toEqual(svcBefore);
    // the materialized view and the owner are covered too
    expect(
      scalar(
        db,
        admin,
        "SELECT has_table_privilege('service_role','public.mv_sales_daily','MAINTAIN')",
      ),
    ).toBe("t");
    expect(
      scalar(
        db,
        admin,
        "SELECT has_table_privilege('postgres','public.products','MAINTAIN')",
      ),
    ).toBe("t");
  });

  it("client roles can no longer lock, refresh or analyze, and their normal access is unchanged", () => {
    const locked = sql(
      db,
      user(id(1)),
      "BEGIN; LOCK TABLE public.products IN ACCESS EXCLUSIVE MODE; ROLLBACK;",
    );
    expect(locked.error?.code).toBe("42501");
    const anonLocked = sql(
      db,
      anon,
      "BEGIN; LOCK TABLE public.sales IN ACCESS EXCLUSIVE MODE; ROLLBACK;",
    );
    expect(anonLocked.error?.code).toBe("42501");
    const refresh = sql(
      db,
      user(id(1)),
      "REFRESH MATERIALIZED VIEW public.mv_sales_daily",
    );
    expect(refresh.ok).toBe(false);
    // a normal read still goes through RLS and answers (an empty result, not a privilege error)
    expect(
      sql(db, user(id(1)), "SELECT count(*) FROM public.products").value,
    ).toBe("0");
    expect(sql(db, anon, "SELECT count(*) FROM public.products").value).toBe(
      "0",
    );
  });

  it("is idempotent", () => {
    const before = aclWithoutMaintain(db);
    expect(sql(db, admin, MIGRATION).ok).toBe(true);
    expect(sql(db, admin, MIGRATION).ok).toBe(true);
    expect(clientMaintainHolders(db)).toEqual([]);
    expect(aclWithoutMaintain(db)).toEqual(before);
  });

  it("a partitioned table is covered as well", () => {
    sql(
      db,
      admin,
      "CREATE TABLE public.zz_parted (a int) PARTITION BY RANGE (a); GRANT MAINTAIN ON TABLE public.zz_parted TO anon, authenticated",
    );
    expect(
      scalar(
        db,
        admin,
        "SELECT has_table_privilege('anon','public.zz_parted','MAINTAIN')",
      ),
    ).toBe("t");
    expect(sql(db, admin, MIGRATION).ok).toBe(true);
    expect(
      scalar(
        db,
        admin,
        "SELECT has_table_privilege('anon','public.zz_parted','MAINTAIN') OR has_table_privilege('authenticated','public.zz_parted','MAINTAIN')",
      ),
    ).toBe("f");
    sql(db, admin, "DROP TABLE public.zz_parted");
  });
});

describe("future tables: the default-privilege proposal also withholds MAINTAIN", () => {
  let db: string;
  beforeAll(() => {
    db = createDatabase("maintain_dflt_t");
  });

  it("before the proposal: a table created by postgres is born with MAINTAIN for anon and authenticated (the Supabase default)", () => {
    sql(db, admin, "CREATE TABLE public.zz_new_before (a int)");
    expect(
      scalar(
        db,
        admin,
        "SELECT has_table_privilege('anon','public.zz_new_before','MAINTAIN') AND has_table_privilege('authenticated','public.zz_new_before','MAINTAIN')",
      ),
    ).toBe("t");
  });

  it("after the proposal: a new table has no MAINTAIN for them, service_role keeps it, existing tables are untouched", () => {
    const existingBefore = aclWithoutMaintain(db);
    const r = sql(db, admin, PROPOSAL);
    expect(r.ok).toBe(true);
    sql(db, admin, "CREATE TABLE public.zz_new_after (a int)");
    expect(
      scalar(
        db,
        admin,
        "SELECT has_table_privilege('anon','public.zz_new_after','MAINTAIN') OR has_table_privilege('authenticated','public.zz_new_after','MAINTAIN')",
      ),
    ).toBe("f");
    expect(
      scalar(
        db,
        admin,
        "SELECT has_table_privilege('service_role','public.zz_new_after','MAINTAIN')",
      ),
    ).toBe("t");
    // the table created BEFORE the proposal keeps whatever it had (defaults apply at CREATE only)
    expect(
      scalar(
        db,
        admin,
        "SELECT has_table_privilege('anon','public.zz_new_before','MAINTAIN')",
      ),
    ).toBe("t");
    // the pre-existing chain tables' non-MAINTAIN ACLs did not change
    const after = aclWithoutMaintain(db).filter(([n]) => n !== "zz_new_after");
    expect(after).toEqual(existingBefore);
  });

  it("the proposal still refuses to run under another role", () => {
    const r = sql(db, superuser, PROPOSAL);
    expect(r.ok).toBe(false);
    expect(r.error?.message).toMatch(/run this as role postgres/);
  });
});
