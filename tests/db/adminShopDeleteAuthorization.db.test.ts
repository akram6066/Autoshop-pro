/**
 * 20261209160000_shop_delete_platform_roles.sql, on the FULL chain (final function bodies).
 * Authority = platform_admins.role; profiles.is_admin alone grants nothing.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ID, TestDb } from "./harness";
import { fullChainDb } from "./fullChain";
import { runAs, seedUsers } from "./roleHelpers";

const U = {
  super: ID(9951),
  support: ID(9952),
  billing: ID(9953),
  technical: ID(9954),
  plain: ID(9955),
  flagOnly: ID(9956),
  roleNoFlag: ID(9957),
  owner: ID(9958),
};
let db: TestDb;
let n = 0;

async function owner(sql: string, params: unknown[] = []) {
  await db.asAdmin();
  return db.query<Record<string, unknown>>(sql, params);
}
async function newShop(trashed = false): Promise<string> {
  const id = ID(9960000 + n++);
  await owner("INSERT INTO public.shops (id, name) VALUES ($1, $2)", [
    id,
    "Shop-" + id.slice(-5),
  ]);
  await owner(
    "INSERT INTO public.shop_members (shop_id, user_id, role) VALUES ($1, $2, 'owner')",
    [id, U.owner],
  );
  if (trashed)
    await owner("UPDATE public.shops SET deleted_at = now() WHERE id = $1", [
      id,
    ]);
  return id;
}
const call = (
  fn: "admin_soft_delete_shop" | "admin_permanently_delete_shop",
  shop: string,
  who: string | null,
  role: "service_role" | "authenticated" | "anon" = "service_role",
) =>
  runAs<{ r: Record<string, unknown> }>(
    db,
    role,
    null,
    `SELECT public.${fn}($1, $2) AS r`,
    [shop, who],
  );
const shopRow = async (id: string) =>
  (await owner("SELECT deleted_at FROM public.shops WHERE id = $1", [id]))[0];

beforeAll(async () => {
  db = await fullChainDb();
  await seedUsers(
    db,
    Object.entries(U).map(
      ([k, v]) => [v, `${k}@auth.test`] as [string, string],
    ),
  );
  for (const [k, role] of [
    ["super", "super_admin"],
    ["support", "support_admin"],
    ["billing", "billing_admin"],
    ["technical", "technical_admin"],
    ["roleNoFlag", "super_admin"],
  ] as const) {
    await owner(
      "INSERT INTO public.platform_admins (user_id, role) VALUES ($1, $2)",
      [U[k], role],
    );
  }
  // Legacy mirror: forged true with no role; and cleared false while the role remains.
  await owner("UPDATE public.profiles SET is_admin = true WHERE id = $1", [
    U.flagOnly,
  ]);
  await owner("UPDATE public.profiles SET is_admin = false WHERE id = $1", [
    U.roleNoFlag,
  ]);
}, 300_000);
afterAll(async () => {
  await db?.close();
});

describe("soft delete (move to trash)", () => {
  it("super_admin can", async () => {
    const s = await newShop();
    const r = await call("admin_soft_delete_shop", s, U.super);
    expect(r.error).toBeUndefined();
    expect((await shopRow(s)).deleted_at).not.toBeNull();
  });

  it.each(["support", "billing", "technical", "plain", "flagOnly"] as const)(
    "%s cannot, and nothing changes",
    async (who) => {
      const s = await newShop();
      const r = await call("admin_soft_delete_shop", s, U[who]);
      expect(r.error).toMatch(/Forbidden|42501|requires one of the roles/i);
      expect((await shopRow(s)).deleted_at).toBeNull();
    },
  );

  it("a super_admin whose legacy flag is false still can (role is the authority)", async () => {
    const s = await newShop();
    expect(
      (await call("admin_soft_delete_shop", s, U.roleNoFlag)).error,
    ).toBeUndefined();
    expect((await shopRow(s)).deleted_at).not.toBeNull();
  });
});

describe("permanent delete", () => {
  it("super_admin can", async () => {
    const s = await newShop(true);
    const r = await call("admin_permanently_delete_shop", s, U.super);
    expect(r.error).toBeUndefined();
    expect(await shopRow(s)).toBeUndefined();
  });

  it("a super_admin with a false legacy flag still can", async () => {
    const s = await newShop(true);
    expect(
      (await call("admin_permanently_delete_shop", s, U.roleNoFlag)).error,
    ).toBeUndefined();
    expect(await shopRow(s)).toBeUndefined();
  });

  it.each(["support", "billing", "technical", "plain", "flagOnly"] as const)(
    "%s cannot, and the business is untouched",
    async (who) => {
      const s = await newShop(true);
      const r = await call("admin_permanently_delete_shop", s, U[who]);
      expect(r.error).toMatch(/Forbidden|42501|requires one of the roles/i);
      expect(await shopRow(s)).toBeDefined();
      expect(
        (
          await owner("SELECT 1 FROM public.shop_members WHERE shop_id = $1", [
            s,
          ])
        ).length,
      ).toBe(1);
    },
  );

  it("a missing admin id is refused", async () => {
    const s = await newShop(true);
    expect(
      (await call("admin_permanently_delete_shop", s, null)).error,
    ).toMatch(/required|42501/i);
    expect(await shopRow(s)).toBeDefined();
  });

  it("the existing safeguard still holds: a business not in the trash is refused", async () => {
    const s = await newShop(false);
    expect(
      (await call("admin_permanently_delete_shop", s, U.super)).error,
    ).toMatch(/not in the trash/i);
    expect(await shopRow(s)).toBeDefined();
  });
});

describe("direct invocation by non-service roles", () => {
  it.each(["authenticated", "anon"] as const)(
    "%s cannot execute either function, even with a super_admin id",
    async (role) => {
      const s = await newShop(true);
      for (const fn of [
        "admin_soft_delete_shop",
        "admin_permanently_delete_shop",
      ] as const) {
        const r = await call(fn, s, U.super, role);
        expect(r.error, `${role} ${fn}`).toMatch(/permission denied/i);
      }
      expect(await shopRow(s)).toBeDefined();
    },
  );

  it("the role-check helper is not callable by any API role", async () => {
    for (const role of ["service_role", "authenticated", "anon"] as const) {
      const r = await runAs(
        db,
        role,
        null,
        "SELECT public._assert_platform_role($1, ARRAY['super_admin'], 'x')",
        [U.super],
      );
      expect(r.error, role).toMatch(/permission denied/i);
    }
  });
});
