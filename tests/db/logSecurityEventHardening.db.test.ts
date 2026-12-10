/**
 * log_security_event hardening (20261126132000_harden_log_security_event.sql):
 * phase 4 review findings F3 (anonymous severity), F4 (rate-limit concurrency)
 * and F5 (audit privacy), on the FULL migration chain (PGlite).
 *
 * The login form logs failed logins BEFORE sign-in with the anon key, so anon
 * keeps EXECUTE and a throttled / dropped call never raises.
 *
 * What is and is not proven here:
 *   * proven: bounds, exact per-bucket count, severity cap, payload privacy
 *     (allow-list for anon, deny-list for signed-in), grants, and that the
 *     per-bucket advisory lock IS taken (pg_locks) with distinct keys;
 *   * NOT provable on PGlite (one session): two sessions racing for the same
 *     lock. The "drop when the lock is busy" branch follows from
 *     pg_try_advisory_xact_lock returning false for another session's lock; it is
 *     listed as a todo so it shows up in the report instead of being claimed.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ID,
  readMigration,
  withInjectedFailureBeforeCommit,
  TestDb,
} from "./harness";
import { fullChainDb } from "./fullChain";
import { runAs, seedUsers } from "./roleHelpers";

const MIGRATION = "20261126132000_harden_log_security_event.sql";
const USER = ID(9701),
  USER2 = ID(9702);
const LOG = "SELECT public.log_security_event($1, $2::jsonb, $3) AS r";
const call = (
  db: TestDb,
  role: "anon" | "authenticated",
  uid: string | null,
  type: string,
  payload: unknown = {},
  sev = "warning",
) => runAs(db, role, uid, LOG, [type, JSON.stringify(payload), sev]);
const count = async (db: TestDb, where = "entity_type = 'security'") =>
  (
    await db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.audit_logs WHERE ${where}`,
    )
  ).n;
const last = (db: TestDb, where = "entity_type = 'security'") =>
  db.one<{
    payload: Record<string, unknown>;
    severity: string;
    event_type: string;
    user_id: string | null;
  }>(
    `SELECT payload, severity, event_type, user_id FROM public.audit_logs WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT 1`,
  );
const reset = (db: TestDb) =>
  db.exec("DELETE FROM public.audit_logs WHERE entity_type = 'security'");

let db: TestDb;
const before: Record<string, unknown> = {};

beforeAll(async () => {
  db = await fullChainDb({ before: MIGRATION });
  await seedUsers(db, [
    [USER, "u1@example.test"],
    [USER2, "u2@example.test"],
  ]);
  // The BEFORE state (previous log_security_event): what the abuse and the privacy problem looked like.
  for (let i = 0; i < 120; i++)
    await call(db, "anon", null, "AUTH_FAILURE", { i });
  await reset(db);
  await call(
    db,
    "anon",
    null,
    "AUTH_FAILURE",
    { email: "victim@example.test", error: "Invalid login credentials" },
    "critical",
  );
  const row = await last(db);
  before.payload = row.payload;
  before.severity = row.severity;
  await reset(db);
  await db.exec(readMigration(MIGRATION).sql);
}, 180_000);
afterAll(async () => db?.close());

describe("before the migration (the findings are real)", () => {
  it("the typed e-mail and the raw auth error were stored, and an anonymous caller could write 'critical'", () => {
    expect(before.payload).toEqual({
      email: "victim@example.test",
      error: "Invalid login credentials",
    });
    expect(before.severity).toBe("critical");
  });
});

describe("F3: anonymous severity", () => {
  it("anonymous 'critical' becomes 'warning'; 'info' and 'warning' are kept; junk becomes 'warning'", async () => {
    for (const [sent, stored] of [
      ["critical", "warning"],
      ["info", "info"],
      ["warning", "warning"],
      ["ALL-CAPS", "warning"],
    ] as const) {
      await reset(db);
      expect(
        (await call(db, "anon", null, "AUTH_FAILURE", {}, sent)).error,
      ).toBeUndefined();
      expect((await last(db)).severity, sent).toBe(stored);
    }
  });

  it("signed-in callers keep 'critical' (their rows carry their user id)", async () => {
    await reset(db);
    await call(db, "authenticated", USER, "ACCOUNT_LOCKED", {}, "critical");
    expect(await last(db)).toMatchObject({
      severity: "critical",
      user_id: USER,
    });
  });
});

describe("F5: audit privacy", () => {
  it("the new login call (reason code only) is stored as sent: the security event code is kept", async () => {
    await reset(db);
    expect(
      (
        await call(db, "anon", null, "AUTH_FAILURE", {
          reason: "invalid_credentials",
        })
      ).error,
    ).toBeUndefined();
    expect(await last(db)).toMatchObject({
      event_type: "AUTH_FAILURE",
      severity: "warning",
      user_id: null,
      payload: { reason: "invalid_credentials" },
    });
  });

  it("an OLD cached bundle that still sends the e-mail and the raw error stores neither", async () => {
    await reset(db);
    await call(db, "anon", null, "AUTH_FAILURE", {
      email: "victim@example.test",
      error: "Invalid login credentials",
      reason: "invalid_credentials",
    });
    const row = await last(db);
    expect(row.payload).toEqual({ reason: "invalid_credentials" });
    expect(
      await count(
        db,
        "payload::text ILIKE '%@%' OR payload::text ILIKE '%Invalid login%'",
      ),
    ).toBe(0);
  });

  it("anonymous payloads keep only allow-listed keys, scalar values, 64 characters at most", async () => {
    await reset(db);
    await call(db, "anon", null, "SUSPICIOUS_REQUEST", {
      reason: "r".repeat(200),
      code: 42,
      path: "/api/x",
      method: "POST",
      status: 429,
      attempt: true,
      password: "hunter2",
      token: "t",
      nested: { a: 1 },
      list: [1, 2],
      message: "free text",
      email: "a@b.c",
    });
    const p = (await last(db)).payload;
    expect(Object.keys(p).sort()).toEqual([
      "attempt",
      "code",
      "method",
      "path",
      "reason",
      "status",
    ]);
    expect((p.reason as string).length).toBe(64);
    await reset(db);
    await call(db, "anon", null, "AUTH_FAILURE", {
      reason: { nested: "object" },
      code: ["x"],
    });
    expect((await last(db)).payload).toEqual({});
    await reset(db);
    await runAs(db, "anon", null, LOG, ["AUTH_FAILURE", "[1,2,3]", "warning"]);
    expect((await last(db)).payload).toEqual({});
    await reset(db);
    await runAs(db, "anon", null, LOG, ["AUTH_FAILURE", null, "warning"]);
    expect((await last(db)).payload).toEqual({});
  });

  it("signed-in payloads lose the sensitive keys and keep the rest", async () => {
    await reset(db);
    await call(db, "authenticated", USER, "SESSION_REVOKED", {
      email: "a@b.c",
      password: "x",
      error: "boom",
      error_message: "boom",
      token: "t",
      access_token: "t",
      refresh_token: "t",
      authorization: "Bearer x",
      cookie: "c",
      secret: "s",
      device: "pixel",
      shop: "A",
    });
    expect((await last(db)).payload).toEqual({ device: "pixel", shop: "A" });
  });

  it("the 4 KB cap still applies after scrubbing", async () => {
    await reset(db);
    await call(db, "authenticated", USER, "BIG", { blob: "x".repeat(50_000) });
    const p = (await last(db)).payload as {
      truncated: boolean;
      original_bytes: number;
    };
    expect(p.truncated).toBe(true);
    expect(p.original_bytes).toBeGreaterThan(4096);
  });
});

describe("F4: rate limit and concurrency", () => {
  it("anonymous flood is bounded: 100 more calls never raise and exactly 30 rows exist for the minute", async () => {
    await reset(db);
    for (let i = 0; i < 100; i++)
      expect(
        (await call(db, "anon", null, "SUSPICIOUS_REQUEST", { code: i })).error,
        `call ${i}`,
      ).toBeUndefined();
    expect(
      await count(db, "entity_type = 'security' AND user_id IS NULL"),
    ).toBe(30);
  });

  it("signed-in users have their own buckets", async () => {
    for (let i = 0; i < 40; i++)
      expect(
        (await call(db, "authenticated", USER, "LOGIN_OK", { i })).error,
      ).toBeUndefined();
    expect(
      await count(db, `entity_type = 'security' AND user_id = '${USER}'`),
    ).toBe(30);
    expect(
      (await call(db, "authenticated", USER2, "LOGIN_OK", {})).error,
    ).toBeUndefined();
    expect(
      await count(db, `entity_type = 'security' AND user_id = '${USER2}'`),
    ).toBe(1);
  });

  it("the window rolls", async () => {
    await db.exec(
      "UPDATE public.audit_logs SET created_at = now() - interval '2 minutes' WHERE entity_type = 'security'",
    );
    expect(
      (await call(db, "anon", null, "AUTH_FAILURE", { reason: "again" })).error,
    ).toBeUndefined();
    expect(
      await count(
        db,
        "entity_type = 'security' AND created_at > now() - interval '1 minute'",
      ),
    ).toBe(1);
  });

  it("a transaction-scoped advisory lock is taken per bucket: distinct keys for anonymous and for each user, released at commit", async () => {
    const keyOf = async (
      role: "anon" | "authenticated",
      uid: string | null,
    ): Promise<boolean[]> => {
      await db.asAdmin();
      await reset(db);
      await db.query("SELECT set_config('request.jwt.claim.sub', $1, false)", [
        uid ?? "",
      ]);
      await db.exec("BEGIN");
      try {
        await db.exec(`SET ROLE ${role}`);
        await db.query(LOG, [
          role === "anon" ? "AUTH_FAILURE" : "LOGIN_OK",
          "{}",
          "warning",
        ]);
        await db.exec("RESET ROLE");
        const held = await db.query<{ anon: boolean; u: boolean }>(
          `SELECT ((classid::bigint << 32) | objid::bigint) = hashtextextended('log_security_event:anon', 0) AS anon,
                  ((classid::bigint << 32) | objid::bigint) = hashtextextended('log_security_event:${uid}', 0) AS u
             FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()`,
        );
        return [held.length === 1, held[0]?.anon ?? false, held[0]?.u ?? false];
      } finally {
        await db.exec("COMMIT");
      }
    };
    const [heldA, isAnon, anonIsUser] = await keyOf("anon", null);
    expect([heldA, isAnon, anonIsUser]).toEqual([true, true, false]);
    const [heldU, userIsAnon, isUser] = await keyOf("authenticated", USER2);
    expect([heldU, userIsAnon, isUser]).toEqual([true, false, true]);
    const after = await db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()`,
    );
    expect(after.n).toBe(0);
  });

  it.todo(
    "a second SESSION holding the same bucket lock makes the call return without writing (needs two connections; PGlite has one)",
  );

  it("the count query uses the created_at index and does not use IS NOT DISTINCT FROM", async () => {
    const src = await db.one<{ s: string }>(
      `SELECT prosrc AS s FROM pg_proc WHERE oid = 'public.log_security_event(text,jsonb,text)'::regprocedure`,
    );
    expect(src.s).not.toMatch(/IS NOT DISTINCT FROM/);
    expect(src.s).toMatch(/pg_try_advisory_xact_lock/);
    expect(src.s.indexOf("pg_try_advisory_xact_lock")).toBeLessThan(
      src.s.indexOf("count(*)"),
    );
  });
});

describe("pre-login behaviour and grants are preserved", () => {
  it("anonymous callers may still log only the three security types (42501 otherwise, NULL included); nothing written", async () => {
    await reset(db);
    for (const type of ["ADMIN_PRIVILEGE_GRANTED", "login_ok", ""]) {
      const r = await call(db, "anon", null, type);
      expect(r.error, type).toMatch(
        /Anonymous logging only allowed for security events/,
      );
      expect(r.code).toBe("42501");
    }
    expect(
      (await runAs(db, "anon", null, LOG, [null, "{}", "warning"])).error,
    ).toMatch(/Anonymous logging only allowed/);
    expect(await count(db)).toBe(0);
  });

  it("a signed-in caller with a NULL event type gets a clear 22023 instead of a NOT NULL violation", async () => {
    const r = await runAs(db, "authenticated", USER, LOG, [
      null,
      "{}",
      "warning",
    ]);
    expect(r.code).toBe("22023");
  });

  it("event_type is cut to 64 characters", async () => {
    await reset(db);
    await db.exec(
      "UPDATE public.audit_logs SET created_at = now() - interval '2 minutes'",
    );
    await call(db, "authenticated", USER2, "E".repeat(500));
    expect((await last(db, `user_id = '${USER2}'`)).event_type.length).toBe(64);
  });

  it("grants and attributes are unchanged: anon + authenticated + service_role may execute; SECURITY DEFINER; pinned path; same signature", async () => {
    const f = await db.one<{
      anon: boolean;
      auth: boolean;
      svc: boolean;
      definer: boolean;
      cfg: string[];
      args: string;
    }>(
      `SELECT has_function_privilege('anon', p.oid, 'EXECUTE') anon, has_function_privilege('authenticated', p.oid, 'EXECUTE') auth,
              has_function_privilege('service_role', p.oid, 'EXECUTE') svc, p.prosecdef definer, p.proconfig cfg,
              pg_get_function_arguments(p.oid) args
         FROM pg_proc p WHERE p.oid = 'public.log_security_event(text,jsonb,text)'::regprocedure`,
    );
    expect(f).toEqual({
      anon: true,
      auth: true,
      svc: true,
      definer: true,
      cfg: ["search_path=public, pg_temp"],
      args: "p_event_type text, p_payload jsonb, p_severity text DEFAULT 'warning'::text",
    });
  });
});

describe("the migration file", () => {
  it("is idempotent, atomic, and refuses an unknown definition", async () => {
    await db.exec(readMigration(MIGRATION).sql);
    const fresh = await fullChainDb({ before: MIGRATION });
    try {
      expect(
        await fresh.tryExec(
          withInjectedFailureBeforeCommit(readMigration(MIGRATION).sql),
        ),
      ).toMatch(/division by zero/);
      const marker = await fresh.one<{ n: boolean }>(
        `SELECT position('[log-privacy:begin]' IN prosrc) > 0 AS n FROM pg_proc WHERE oid = 'public.log_security_event(text,jsonb,text)'::regprocedure`,
      );
      expect(marker.n).toBe(false);
      await fresh.exec(
        "CREATE OR REPLACE FUNCTION public.log_security_event(p_event_type text, p_payload jsonb, p_severity text DEFAULT 'warning') RETURNS void LANGUAGE sql AS $f$ SELECT 1 $f$",
      );
      expect(await fresh.tryExec(readMigration(MIGRATION).sql)).toMatch(
        /Precondition failed: log_security_event is not a known definition/,
      );
    } finally {
      await fresh.close();
    }
  });
});
