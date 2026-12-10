/** 20261209150000_audit_hardening.sql */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ID, TestDb } from "./harness";
import { fullChainDb } from "./fullChain";
import { runAs } from "./roleHelpers";

const ADMIN = ID(9941);
let db: TestDb;

async function svc(sql: string, params: unknown[] = []) {
  const r = await runAs(db, "service_role", null, sql, params);
  return r;
}

beforeAll(async () => {
  db = await fullChainDb();
}, 300_000);
afterAll(async () => {
  await db?.close();
});

describe("service_role on admin_audit_log", () => {
  it("can append and read", async () => {
    const ins = await svc(
      "INSERT INTO public.admin_audit_log (admin_id, action) VALUES ($1, 'test.append') RETURNING id",
      [ADMIN],
    );
    expect(ins.error).toBeUndefined();
    const sel = await svc(
      "SELECT count(*)::int AS n FROM public.admin_audit_log WHERE action = 'test.append'",
    );
    expect(sel.rows?.[0]).toMatchObject({ n: 1 });
  });

  it("can no longer UPDATE, DELETE or TRUNCATE (privilege removed, not only trigger-blocked)", async () => {
    for (const sql of [
      "UPDATE public.admin_audit_log SET reason = 'tamper'",
      "DELETE FROM public.admin_audit_log",
      "TRUNCATE public.admin_audit_log",
    ]) {
      const r = await svc(sql);
      expect(r.error, sql).toMatch(/permission denied/i);
    }
  });

  it("cannot disable the immutability triggers", async () => {
    const r = await svc(
      "ALTER TABLE public.admin_audit_log DISABLE TRIGGER ALL",
    );
    expect(r.error).toBeTruthy();
  });

  it("signed-in users and anonymous callers still have no access at all", async () => {
    for (const role of ["authenticated", "anon"] as const) {
      expect(
        (await runAs(db, role, ADMIN, "SELECT 1 FROM public.admin_audit_log"))
          .error,
      ).toMatch(/permission denied/i);
      expect(
        (
          await runAs(
            db,
            role,
            ADMIN,
            "INSERT INTO public.admin_audit_log (action) VALUES ('x')",
          )
        ).error,
      ).toMatch(/permission denied/i);
    }
  });
});

describe("sign-in and denied-access events cannot flood the trail", () => {
  const insert = (action: string, target: string) =>
    svc(
      "INSERT INTO public.admin_audit_log (admin_id, action, target_id) VALUES ($1, $2, $3)",
      [ADMIN, action, target],
    );

  it("the same sign-in is recorded once; a new sign-in is recorded again", async () => {
    expect(
      (await insert("admin.login", "2026-12-09T10:00:00Z")).error,
    ).toBeUndefined();
    expect((await insert("admin.login", "2026-12-09T10:00:00Z")).code).toBe(
      "23505",
    );
    expect(
      (await insert("admin.login", "2026-12-09T11:30:00Z")).error,
    ).toBeUndefined();
  });

  it("denied access is recorded once per permission per hour", async () => {
    expect(
      (await insert("admin.access_denied", "billing.manage@2026-12-09T10"))
        .error,
    ).toBeUndefined();
    expect(
      (await insert("admin.access_denied", "billing.manage@2026-12-09T10"))
        .code,
    ).toBe("23505");
    expect(
      (await insert("admin.access_denied", "billing.manage@2026-12-09T11"))
        .error,
    ).toBeUndefined();
    expect(
      (await insert("admin.access_denied", "users.delete@2026-12-09T10")).error,
    ).toBeUndefined();
  });

  it("every other action is unconstrained (the same action may be audited repeatedly)", async () => {
    for (let i = 0; i < 3; i++) {
      expect(
        (await insert("subscription.plan_activated", "user-1")).error,
      ).toBeUndefined();
    }
  });
});
