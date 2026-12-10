/**
 * Phase 5 / review F6 (and F5 clean-up): the three PROPOSALS in supabase/proposals/.
 * They are not migrations and are never applied by `supabase db push`.
 *
 *   20261126140000_default_function_privileges.sql  (revision 2)
 *   20261126141000_default_table_privileges.sql
 *   20261126142000_scrub_security_event_pii.sql
 *
 * Proves on the full chain (PGlite):
 *   function proposal: handles PUBLIC, anon, authenticated and service_role
 *     explicitly (does not rely on a pre-existing default), changes only schema
 *     public (other schemas keep the old PUBLIC default), and refuses to run under
 *     any role other than postgres, the role whose defaults it edits;
 *   table proposal: new tables are born without anon writes / TRUNCATE, without
 *     authenticated writes (RPC-only), service_role keeps ALL, existing tables are
 *     untouched, the role guard applies;
 *   scrub: existing failed-login rows lose e-mail and raw error text, gain a
 *     reason code, nothing else changes, idempotent.
 *
 * Limits: PGlite's role `postgres` is a superuser; the real one is not. The real
 * project's pg_default_acl and migration role are UNVERIFIED (see the checklist).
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

const read = (f: string) =>
  readFileSync(resolve(REPO_ROOT, "supabase/proposals", f), "utf8");
const FN = read("20261126140000_default_function_privileges.sql");
const TBL = read("20261126141000_default_table_privileges.sql");
const SCRUB = read("20261126142000_scrub_security_event_pii.sql");

const flags = (db: TestDb, fn: string) =>
  db.one<{ pub: boolean; anon: boolean; auth: boolean; svc: boolean }>(
    `SELECT COALESCE((SELECT bool_or(x.grantee = 0) FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x WHERE x.privilege_type = 'EXECUTE'), false) AS pub,
            has_function_privilege('anon', p.oid, 'EXECUTE') AS anon, has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth,
            has_function_privilege('service_role', p.oid, 'EXECUTE') AS svc FROM pg_proc p WHERE p.oid = '${fn}'::regprocedure`,
  );
const tbl = (db: TestDb, t: string, role: string) =>
  db.one<Record<string, boolean>>(
    `SELECT ${[
      "SELECT",
      "INSERT",
      "UPDATE",
      "DELETE",
      "TRUNCATE",
      "REFERENCES",
      "TRIGGER",
    ]
      .map(
        (p) =>
          `has_table_privilege('${role}', 'public.${t}', '${p}') AS "${p}"`,
      )
      .join(", ")}`,
  );
const mk = (n: string) =>
  `CREATE FUNCTION ${n}() RETURNS int LANGUAGE sql AS $f$ SELECT 1 $f$`;

describe("function default privileges, revision 2", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await fullChainDb();
  }, 120_000);
  afterAll(async () => db?.close());

  it("REFUSES to run under a role other than postgres (default privileges belong to the creating role), changing nothing", async () => {
    await db.exec("CREATE ROLE zz_other NOLOGIN");
    await db.exec("SET ROLE zz_other");
    const err = await db.tryExec(FN);
    await db.asAdmin();
    expect(err).toMatch(
      /run this as role postgres \(current_user = zz_other\)/,
    );
    await db.exec(mk("public.zz_after_refusal"));
    expect((await flags(db, "public.zz_after_refusal()")).anon).toBe(true); // still the old default
  });

  it("does not rely on pre-existing defaults: with NO default privileges for anon/authenticated/service_role it still grants exactly authenticated + service_role", async () => {
    const bare = await fullChainDb();
    try {
      await bare.exec(
        "ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated, service_role",
      );
      await bare.exec(FN);
      await bare.exec(mk("public.zz_bare"));
      expect(await flags(bare, "public.zz_bare()")).toEqual({
        pub: false,
        anon: false,
        auth: true,
        svc: true,
      });
    } finally {
      await bare.close();
    }
  });

  it("scoped to schema public: a function postgres creates in ANOTHER existing schema keeps the old PUBLIC execute", async () => {
    const d = await fullChainDb();
    try {
      await d.exec(FN);
      await d.exec(mk("extensions.zz_ext_fn"));
      expect(await flags(d, "extensions.zz_ext_fn()")).toMatchObject({
        pub: true,
        anon: true,
        auth: true,
        svc: true,
      });
      await d.exec(mk("public.zz_pub_fn"));
      expect(await flags(d, "public.zz_pub_fn()")).toEqual({
        pub: false,
        anon: false,
        auth: true,
        svc: true,
      });
    } finally {
      await d.close();
    }
  });

  it("every other pre-existing schema is covered, and a schema created AFTER the proposal starts without PUBLIC (documented)", async () => {
    const d = await fullChainDb();
    try {
      await d.exec("CREATE SCHEMA zz_before");
      await d.exec(FN);
      await d.exec("CREATE SCHEMA zz_after");
      await d.exec(mk("zz_before.f"));
      await d.exec(mk("zz_after.f"));
      expect((await flags(d, "zz_before.f()")).pub).toBe(true);
      expect((await flags(d, "zz_after.f()")).pub).toBe(false);
    } finally {
      await d.close();
    }
  });

  it("nothing existing changes: every public function keeps its ACL, and a new function behaves for anon / authenticated / service_role as intended", async () => {
    const d = await fullChainDb();
    try {
      const acls = async () =>
        Object.fromEntries(
          (
            await d.query<{ k: string; v: string }>(
              `SELECT oid::regprocedure::text k, COALESCE(proacl::text, '') v FROM pg_proc WHERE pronamespace = 'public'::regnamespace`,
            )
          ).map((r) => [r.k, r.v]),
        );
      const before = await acls();
      await d.exec(FN);
      expect(await acls()).toEqual(before);
      const U = ID(9951);
      await seedUsers(d, [[U, "u@example.test"]]);
      await d.exec(
        `CREATE FUNCTION public.zz_new_rpc() RETURNS int LANGUAGE sql AS $f$ SELECT 7 $f$`,
      );
      expect(
        (await runAs(d, "anon", null, "SELECT public.zz_new_rpc() AS r")).error,
      ).toMatch(/permission denied/);
      expect(
        (await runAs(d, "authenticated", U, "SELECT public.zz_new_rpc() AS r"))
          .rows![0].r,
      ).toBe(7);
      expect(
        (
          await runAs(
            d,
            "service_role",
            null,
            "SELECT public.zz_new_rpc() AS r",
          )
        ).rows![0].r,
      ).toBe(7);
      // login + reset flows and RLS helpers (existing functions) still work for anon
      expect(
        (
          await runAs(
            d,
            "anon",
            null,
            "SELECT public.log_security_event('AUTH_FAILURE', '{}'::jsonb, 'warning') AS r",
          )
        ).error,
      ).toBeUndefined();
      expect(
        (
          await runAs(
            d,
            "anon",
            null,
            "SELECT count(*)::int AS n FROM public.shop_members",
          )
        ).rows![0].n,
      ).toBe(0);
    } finally {
      await d.close();
    }
  });

  it("is idempotent and atomic", async () => {
    const d = await fullChainDb();
    try {
      await d.exec(FN);
      await d.exec(FN);
      await d.exec(mk("public.zz_twice"));
      expect(await flags(d, "public.zz_twice()")).toEqual({
        pub: false,
        anon: false,
        auth: true,
        svc: true,
      });
      const f = await fullChainDb();
      try {
        expect(await f.tryExec(withInjectedFailureBeforeCommit(FN))).toMatch(
          /division by zero/,
        );
        await f.exec(mk("public.zz_atomic"));
        expect((await flags(f, "public.zz_atomic()")).anon).toBe(true);
      } finally {
        await f.close();
      }
    } finally {
      await d.close();
    }
  });
});

describe("table default privileges", () => {
  let d: TestDb;
  let existingBefore: Record<string, string>;
  beforeAll(async () => {
    d = await fullChainDb();
    const privs = async () =>
      Object.fromEntries(
        (
          await d.query<{ k: string; v: string }>(
            `SELECT c.relname || '|' || r.r AS k, COALESCE(c.relacl::text, '') v FROM pg_class c, (VALUES ('x')) r(r)
            WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','v','m','S')`,
          )
        ).map((x) => [x.k, x.v]),
      );
    existingBefore = await privs();
    // the BEFORE state: a new table is born wide open
    await d.exec("CREATE TABLE public.zz_before (id int)");
    await d.exec(TBL);
    expect(await privs()).toEqual({
      ...existingBefore,
      "zz_before|x": expect.any(String),
    });
  }, 120_000);
  afterAll(async () => d?.close());

  it("before the proposal (the problem): a new table gives anon INSERT, DELETE and TRUNCATE", async () => {
    const b = await fullChainDb();
    try {
      await b.exec("CREATE TABLE public.zz_t (id int)");
      expect(await tbl(b, "zz_t", "anon")).toMatchObject({
        SELECT: true,
        INSERT: true,
        UPDATE: true,
        DELETE: true,
        TRUNCATE: true,
        REFERENCES: true,
        TRIGGER: true,
      });
      expect(await tbl(b, "zz_t", "authenticated")).toMatchObject({
        INSERT: true,
        TRUNCATE: true,
      });
    } finally {
      await b.close();
    }
  });

  it("after: a new table has no anon writes / TRUNCATE, no authenticated writes (RPC-only), service_role keeps ALL", async () => {
    await d.exec("CREATE TABLE public.zz_t (id serial PRIMARY KEY, v int)");
    expect(await tbl(d, "zz_t", "anon")).toEqual({
      SELECT: true,
      INSERT: false,
      UPDATE: false,
      DELETE: false,
      TRUNCATE: false,
      REFERENCES: false,
      TRIGGER: false,
    });
    expect(await tbl(d, "zz_t", "authenticated")).toEqual({
      SELECT: true,
      INSERT: false,
      UPDATE: false,
      DELETE: false,
      TRUNCATE: false,
      REFERENCES: false,
      TRIGGER: false,
    });
    expect(await tbl(d, "zz_t", "service_role")).toEqual({
      SELECT: true,
      INSERT: true,
      UPDATE: true,
      DELETE: true,
      TRUNCATE: true,
      REFERENCES: true,
      TRIGGER: true,
    });
  });

  it("a migration that wants direct client writes states them explicitly, and that works", async () => {
    await d.exec(
      "CREATE TABLE public.zz_direct (id int); GRANT INSERT ON public.zz_direct TO authenticated; ALTER TABLE public.zz_direct ENABLE ROW LEVEL SECURITY; CREATE POLICY p ON public.zz_direct FOR INSERT TO authenticated WITH CHECK (true)",
    );
    const U = ID(9961);
    await seedUsers(d, [[U, "t@example.test"]]);
    expect(
      (
        await runAs(
          d,
          "authenticated",
          U,
          "INSERT INTO public.zz_direct VALUES (1)",
        )
      ).error,
    ).toBeUndefined();
    expect(
      (await runAs(d, "authenticated", U, "DELETE FROM public.zz_direct"))
        .error,
    ).toMatch(/permission denied/);
    expect(
      (await runAs(d, "anon", null, "INSERT INTO public.zz_direct VALUES (2)"))
        .error,
    ).toMatch(/permission denied/);
  });

  it("sequences: anon has no access, service_role and the owner do; existing tables and their ACLs are untouched", async () => {
    const seq = await d.one<{ anon: boolean; svc: boolean }>(
      `SELECT has_sequence_privilege('anon', 'public.zz_t_id_seq', 'USAGE') AS anon, has_sequence_privilege('service_role', 'public.zz_t_id_seq', 'USAGE') AS svc`,
    );
    expect(seq).toEqual({ anon: false, svc: true });
    const sample = await d.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND has_table_privilege('authenticated', c.oid, 'SELECT') AND c.relname IN ('rooms','products','sales')`,
    );
    expect(sample.n).toBe(3);
    // an existing table keeps exactly what phase 3 left it (rooms: authenticated direct writes by owner policy)
    expect(await tbl(d, "rooms", "authenticated")).toMatchObject({
      INSERT: true,
      UPDATE: true,
      DELETE: true,
    });
  });

  it("refuses to run under a role other than postgres; idempotent; atomic", async () => {
    await d.exec("CREATE ROLE zz_tbl_other NOLOGIN");
    await d.exec("SET ROLE zz_tbl_other");
    const err = await d.tryExec(TBL);
    await d.asAdmin();
    expect(err).toMatch(/run this as role postgres/);
    await d.exec(TBL);
    const f = await fullChainDb();
    try {
      expect(await f.tryExec(withInjectedFailureBeforeCommit(TBL))).toMatch(
        /division by zero/,
      );
      await f.exec("CREATE TABLE public.zz_atomic (id int)");
      expect((await tbl(f, "zz_atomic", "anon")).INSERT).toBe(true);
    } finally {
      await f.close();
    }
  });
});

describe("scrub of existing failed-login rows (proposal)", () => {
  let d: TestDb;
  beforeAll(async () => {
    d = await fullChainDb();
    await d.exec(`
      INSERT INTO public.audit_logs (id, event_type, entity_type, entity_id, severity, payload) VALUES
        ('${ID(9971)}', 'AUTH_FAILURE', 'security', '${ID(1)}', 'warning', '{"email":"victim@example.test","error":"Invalid login credentials"}'),
        ('${ID(9972)}', 'AUTH_FAILURE', 'security', '${ID(1)}', 'warning', '{"email":"b@example.test","error":"Too many requests"}'),
        ('${ID(9973)}', 'AUTH_FAILURE', 'security', '${ID(1)}', 'warning', '{"email":"c@example.test","error":"fetch failed"}'),
        ('${ID(9974)}', 'AUTH_FAILURE', 'security', '${ID(1)}', 'warning', '{"email":"d@example.test","error":"weird","reason":"keep_me","extra":"x"}'),
        ('${ID(9975)}', 'AUTH_FAILURE', 'security', '${ID(1)}', 'warning', '{"reason":"invalid_credentials"}'),
        ('${ID(9976)}', 'PRODUCT_UPDATE', 'product', '${ID(1)}', 'info', '{"email":"owner@example.test","error":"must not be touched"}');`);
  }, 120_000);
  afterAll(async () => d?.close());

  const payload = async (n: number) =>
    (
      await d.one<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM public.audit_logs WHERE id = '${ID(n)}'`,
      )
    ).payload;

  it("removes e-mail and raw error text, adds a reason code, keeps other keys, leaves other event types alone", async () => {
    await d.exec(SCRUB);
    expect(await payload(9971)).toEqual({ reason: "invalid_credentials" });
    expect(await payload(9972)).toEqual({ reason: "rate_limited" });
    expect(await payload(9973)).toEqual({ reason: "network" });
    expect(await payload(9974)).toEqual({ reason: "keep_me", extra: "x" });
    expect(await payload(9975)).toEqual({ reason: "invalid_credentials" });
    expect(await payload(9976)).toEqual({
      email: "owner@example.test",
      error: "must not be touched",
    });
    const n = await d.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.audit_logs WHERE entity_type = 'security' AND payload::text ILIKE '%@%'`,
    );
    expect(n.n).toBe(0);
  });

  it("does not change event_type, severity or row count; idempotent; atomic", async () => {
    const snap = () =>
      d.one<{ h: string }>(
        `SELECT md5(string_agg(id::text || event_type || severity || payload::text, '|' ORDER BY id)) AS h FROM public.audit_logs`,
      );
    const h = await snap();
    await d.exec(SCRUB);
    expect(await snap()).toEqual(h);
    const f = await fullChainDb();
    try {
      await f.exec(
        `INSERT INTO public.audit_logs (event_type, entity_type, entity_id, payload) VALUES ('AUTH_FAILURE', 'security', '${ID(1)}', '{"email":"x@example.test"}')`,
      );
      expect(await f.tryExec(withInjectedFailureBeforeCommit(SCRUB))).toMatch(
        /division by zero/,
      );
      const p = await f.one<{ p: Record<string, unknown> }>(
        `SELECT payload AS p FROM public.audit_logs WHERE entity_type = 'security'`,
      );
      expect(p.p).toEqual({ email: "x@example.test" });
    } finally {
      await f.close();
    }
  });
});
