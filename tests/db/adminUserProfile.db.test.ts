/* eslint-disable @typescript-eslint/no-explicit-any */
/** 20261209180000_admin_user_profile.sql */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ID, TestDb } from "./harness";
import { fullChainDb } from "./fullChain";
import { runAs, seedUsers } from "./roleHelpers";

const ADMIN = ID(9971),
  SUPPORT = ID(9972),
  PERSON = ID(9973),
  BANNED = ID(9974),
  STRANGER = ID(9975);
let db: TestDb;
let live: string, trashed: string, other: string;

const profile = async (
  as: string,
  who: string,
  role: "service_role" | "authenticated" | "anon" = "service_role",
) =>
  runAs<{ o: any }>(
    db,
    role,
    null,
    "SELECT public.admin_user_profile($1, $2) AS o",
    [as, who],
  );

beforeAll(async () => {
  db = await fullChainDb();
  await seedUsers(db, [
    [ADMIN, "a@t.test"],
    [SUPPORT, "support@t.test"],
    [PERSON, "person@t.test"],
    [BANNED, "banned@t.test"],
    [STRANGER, "stranger@t.test"],
  ]);
  await db.asAdmin();
  await db.query(
    "INSERT INTO public.platform_admins (user_id, role) VALUES ($1,'super_admin'),($2,'support_admin')",
    [ADMIN, SUPPORT],
  );
  const mk = async (name: string) =>
    (
      await db.query<{ id: string }>(
        "INSERT INTO public.shops (name, billing_owner_id) VALUES ($1,$2) RETURNING id",
        [name, PERSON],
      )
    )[0].id;
  live = await mk("Live Shop");
  trashed = await mk("Trashed Shop");
  other = (
    await db.query<{ id: string }>(
      "INSERT INTO public.shops (name) VALUES ('Other') RETURNING id",
    )
  )[0].id;
  await db.query(
    "INSERT INTO public.shop_members (shop_id,user_id,role) VALUES ($1,$2,'owner'),($3,$2,'staff'),($4,$2,'staff')",
    [live, PERSON, trashed, other],
  );
  await db.query("UPDATE public.shops SET deleted_at = now() WHERE id = $1", [
    trashed,
  ]);
  await db.query(
    "UPDATE public.shops SET suspended_at = now(), suspended_reason = 'x' WHERE id = $1",
    [other],
  );
  await db.query(
    "UPDATE auth.users SET last_sign_in_at = now() - interval '3 days' WHERE id = $1",
    [PERSON],
  );
  await db.query(
    "UPDATE auth.users SET banned_until = now() + interval '10 years' WHERE id = $1",
    [BANNED],
  );
  await db.query(
    "INSERT INTO public.admin_audit_log (admin_id, admin_role, action, target_type, target_id, reason) VALUES ($1,'super_admin','user.suspended','user',$2,'testing')",
    [ADMIN, BANNED],
  );
}, 300_000);
afterAll(async () => {
  await db?.close();
});

describe("admin_user_profile", () => {
  it("returns account facts, all businesses (live first) with their state, and the subscription", async () => {
    const r = await profile(ADMIN, PERSON);
    expect(r.error).toBeUndefined();
    const o = r.rows![0].o;
    expect(o.user).toMatchObject({ email: "person@t.test", suspended: false });
    expect(o.user.lastSignInAt).not.toBeNull();
    expect(o.adminRole).toBeNull();
    const byName = Object.fromEntries(
      o.businesses.map((b: any) => [b.name, b]),
    );
    expect(Object.keys(byName).sort()).toEqual([
      "Live Shop",
      "Other",
      "Trashed Shop",
    ]);
    expect(byName["Live Shop"]).toMatchObject({
      role: "owner",
      billed_to_user: true,
      deleted_at: null,
    });
    expect(byName["Trashed Shop"].deleted_at).not.toBeNull();
    expect(byName["Other"]).toMatchObject({
      role: "staff",
      billed_to_user: false,
    });
    expect(byName["Other"].suspended_at).not.toBeNull();
    expect(o.businesses[o.businesses.length - 1].name).toBe("Trashed Shop"); // trashed sorts last
    expect(o.subscription).not.toBeNull();
  });

  it("shows platform role, suspension and the admin actions that targeted the account", async () => {
    const admin = (await profile(ADMIN, SUPPORT)).rows![0].o;
    expect(admin.adminRole).toMatchObject({ role: "support_admin" });
    const banned = (await profile(SUPPORT, BANNED)).rows![0].o;
    expect(banned.user.suspended).toBe(true);
    expect(banned.history[0]).toMatchObject({
      action: "user.suspended",
      reason: "testing",
      admin_role: "super_admin",
    });
  });

  it("any platform admin may read; a non-admin is refused", async () => {
    expect((await profile(SUPPORT, PERSON)).error).toBeUndefined();
    expect((await profile(STRANGER, PERSON)).error).toMatch(
      /platform admin|Forbidden/i,
    );
  });

  it("an unknown user is P0002", async () => {
    expect((await profile(ADMIN, ID(1))).error).toMatch(/not found/i);
  });

  it("only service_role can execute it", async () => {
    for (const role of ["authenticated", "anon"] as const) {
      expect((await profile(ADMIN, PERSON, role)).error, role).toMatch(
        /permission denied/i,
      );
    }
  });
});
