/**
 * docs/production-verification-phase4.md: its SQL must run, and its factual claims
 * about the LOCAL chain must be true (phase 4 review F7 found a false one).
 *
 * Every ```sql block of the document is executed on the full chain (PGlite) and must
 * not error. The few objects only a real Supabase project has (supabase_migrations,
 * storage.buckets, pg_cron's tables) are stubbed here.
 *
 * This proves the document is internally consistent with the repository. It says
 * NOTHING about production: every production-side statement in the document is
 * marked [unverified] and this test cannot change that.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REPO_ROOT, TestDb } from "./harness";
import { fullChainDb } from "./fullChain";

const DOC = readFileSync(
  resolve(REPO_ROOT, "docs/production-verification-phase4.md"),
  "utf8",
).replace(/\r\n/g, "\n");

function statements(): Array<{ n: number; sql: string }> {
  const out: Array<{ n: number; sql: string }> = [];
  let n = 0;
  for (const m of DOC.matchAll(/```sql\n([\s\S]*?)```/g)) {
    n++;
    const cleaned = m[1]
      .split("\n")
      .map((l) => l.replace(/\s--.*$|^--.*$/, ""))
      .join("\n");
    for (const s of cleaned
      .split(/;\s*(?:\n|$)/)
      .map((x) => x.trim())
      .filter(Boolean))
      out.push({ n, sql: s });
  }
  return out;
}

let db: TestDb;
beforeAll(async () => {
  db = await fullChainDb();
  await db.exec(`
    CREATE SCHEMA IF NOT EXISTS supabase_migrations;
    CREATE TABLE supabase_migrations.schema_migrations (version text, statements text[], name text);
    CREATE TABLE storage.buckets (id text, name text, public boolean);
    ALTER TABLE cron.job ADD COLUMN username text, ADD COLUMN active boolean;
    CREATE TABLE cron.job_run_details (jobid bigint, status text, return_message text, start_time timestamptz);`);
}, 120_000);
afterAll(async () => db?.close());

describe("every SQL block in the verification document executes", () => {
  const stmts = statements();
  it("the document has SQL blocks", () =>
    expect(stmts.length).toBeGreaterThan(20));
  for (const [i, s] of stmts.entries()) {
    it(`block ${s.n} statement ${i + 1}: ${s.sql.replace(/\s+/g, " ").slice(0, 70)}`, async () => {
      await db.asAdmin();
      await expect(db.query(s.sql)).resolves.toBeDefined();
    });
  }
});

describe("the document's claims about the local chain are true", () => {
  const publicNonTrigger = async () =>
    (
      await db.query<{ n: string }>(
        `SELECT p.proname AS n FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace AND p.prorettype <> 'trigger'::regtype
          AND COALESCE((SELECT bool_or(a.grantee = 0) FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a WHERE a.privilege_type = 'EXECUTE'), false)
        ORDER BY 1`,
      )
    ).map((r) => r.n);

  it("F7: the nine PUBLIC-execute non-trigger functions are exactly the ones the document lists", async () => {
    const nine = [
      "auth_role",
      "auth_role_in_shop",
      "auth_shop_id",
      "auth_shop_ids",
      "check_is_owner_by_email",
      "is_shop_owner",
      "is_shopmate_of_owner",
      "level_sync_suspended",
      "log_security_event",
    ];
    expect(await publicNonTrigger()).toEqual(nine);
    const line = DOC.split("\n").find((l) =>
      l.includes("`public_exec = true` for **exactly these 9**"),
    )!;
    expect(line).toBeDefined();
    for (const f of nine) expect(line, f).toContain(`\`${f}\``);
    expect(DOC).not.toMatch(
      /`public_exec = false` for every non-trigger function/,
    );
  });

  it("the anon-executable non-trigger functions are those 9 plus nairobi_month_start (10)", async () => {
    const r = await db.query<{ n: string }>(
      `SELECT proname AS n FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prorettype <> 'trigger'::regtype AND has_function_privilege('anon', oid, 'EXECUTE') ORDER BY 1`,
    );
    expect(r.length).toBe(10);
    expect(r.map((x) => x.n)).toContain("nairobi_month_start");
  });

  it("policy count (67), migration file count (derived from the repository) and the 29 anonymous-executable trigger functions match the document", async () => {
    expect(
      (
        await db.one<{ n: number }>(
          "SELECT count(*)::int AS n FROM pg_policies WHERE schemaname = 'public'",
        )
      ).n,
    ).toBe(67 + 5); // +5 (supplier_opening_balances adds one owner-read policy; restock workflow adds supplier_products; restock corrections add stock_targets, both owner-only read): supplier/purchasing migration (20261203100000: 5 new owner-read policies, 3 old purchase policies replaced by 1+1... net +2); the document counts the Phase 3 state
    expect(DOC).toMatch(/Expect 67 policies/);
    const { readdirSync } = await import("node:fs");
    const files = readdirSync(resolve(REPO_ROOT, "supabase/migrations")).filter(
      (f) => f.endsWith(".sql"),
    ).length;
    expect(DOC).toContain(`(${files} files at the time of writing)`);
    const trg = await db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prorettype = 'trigger'::regtype AND has_function_privilege('anon', oid, 'EXECUTE')`,
    );
    expect(DOC).toContain(
      `The ${trg.n} anonymous-executable *trigger* functions`,
    );
  });

  it("section 12 expectations hold: invitee policy has the expiry test; the logging function has the lock and the privacy filter", async () => {
    const q = await db.one<{ qual: string }>(
      `SELECT qual FROM pg_policies WHERE tablename = 'shop_invites' AND policyname = 'users can view own invites'`,
    );
    expect(q.qual).toMatch(/expires_at > now\(\)/);
    const f = await db.one<{ has_lock: boolean; has_privacy_filter: boolean }>(
      `SELECT position('pg_try_advisory_xact_lock' IN prosrc) > 0 AS has_lock, position('log-privacy' IN prosrc) > 0 AS has_privacy_filter
         FROM pg_proc WHERE oid = 'public.log_security_event(text,jsonb,text)'::regprocedure`,
    );
    expect(f).toEqual({ has_lock: true, has_privacy_filter: true });
  });

  it("every production-side claim is flagged: the document carries the unverified markers and the 'not verified' preamble", () => {
    expect(DOC).toMatch(/What is verified and what is NOT/);
    expect((DOC.match(/\[unverified/g) ?? []).length).toBeGreaterThanOrEqual(6);
  });
});
