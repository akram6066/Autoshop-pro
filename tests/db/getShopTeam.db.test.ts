/**
 * get_shop_team(uuid) regression (20261126130000_fix_get_shop_team_ambiguous_user_id.sql).
 *
 * Before: ERROR 42702 "column reference "user_id" is ambiguous" for EVERY caller,
 * because RETURNS TABLE (user_id, ...) makes user_id an OUT variable that the
 * unqualified guard column collides with. After: same contract, working.
 *
 * Contract preserved (consumed by src/hooks/useTeam.ts -> TeamMember):
 *   columns (user_id uuid, role text, full_name text); members only; everyone
 *   else gets 'Not a member of this shop'.
 *
 * Runs on the FULL migration chain (PGlite). Not a production check.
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

const MIGRATION = "20261126130000_fix_get_shop_team_ambiguous_user_id.sql";
const OWNER = ID(9501),
  STAFF = ID(9502),
  OTHER_OWNER = ID(9503),
  ADMIN = ID(9504),
  OUTSIDER = ID(9505),
  SOLO = ID(9506);
const SHOP = ID(9510),
  OTHER_SHOP = ID(9511),
  SOLO_SHOP = ID(9512),
  EMPTY_SHOP = ID(9513);
const CALL = `SELECT user_id::text AS user_id, role, full_name FROM public.get_shop_team($1)`;

let db: TestDb;
let beforeErrors: Array<string | undefined> = [];
let aclBefore: string;

beforeAll(async () => {
  db = await fullChainDb({ before: MIGRATION });
  await seedUsers(db, [
    [OWNER, "owner@example.test"],
    [STAFF, "staff@example.test"],
    [OTHER_OWNER, "o2@example.test"],
    [ADMIN, "admin@example.test"],
    [OUTSIDER, "out@example.test"],
    [SOLO, "solo@example.test"],
  ]);
  await db.exec(`
    UPDATE public.profiles SET full_name = 'Olive Owner' WHERE id = '${OWNER}';
    UPDATE public.profiles SET full_name = 'Sam Staff'   WHERE id = '${STAFF}';
    UPDATE public.profiles SET is_admin = true           WHERE id = '${ADMIN}';
    INSERT INTO public.shops (id, name) VALUES ('${SHOP}', 'Shop'), ('${OTHER_SHOP}', 'Other'), ('${SOLO_SHOP}', 'Solo'), ('${EMPTY_SHOP}', 'Empty');
    INSERT INTO public.shop_members (shop_id, user_id, role) VALUES
      ('${SHOP}', '${OWNER}', 'owner'), ('${SHOP}', '${STAFF}', 'staff'),
      ('${OTHER_SHOP}', '${OTHER_OWNER}', 'owner'), ('${SOLO_SHOP}', '${SOLO}', 'owner');`);
  beforeErrors = [
    (await runAs(db, "authenticated", OWNER, CALL, [SHOP])).error,
    (await runAs(db, "authenticated", STAFF, CALL, [SHOP])).error,
    (await runAs(db, "authenticated", OUTSIDER, CALL, [SHOP])).error,
  ];
  aclBefore = (
    await db.one<{ a: string }>(
      `SELECT string_agg(r.rolname, ',' ORDER BY r.rolname) a FROM pg_proc p, aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x
       JOIN pg_roles r ON r.oid = x.grantee WHERE p.oid = 'public.get_shop_team(uuid)'::regprocedure AND x.privilege_type = 'EXECUTE'`,
    )
  ).a;
  await db.exec(readMigration(MIGRATION).sql);
}, 120_000);
afterAll(async () => db?.close());

describe("before the migration", () => {
  it("every caller, even a legitimate member, got the ambiguous-column error", () => {
    for (const e of beforeErrors)
      expect(e).toMatch(/column reference "user_id" is ambiguous/);
  });
});

describe("after the migration", () => {
  it("shop owner: gets the whole team in the documented shape", async () => {
    const r = await runAs<{ user_id: string; role: string; full_name: string }>(
      db,
      "authenticated",
      OWNER,
      CALL,
      [SHOP],
    );
    expect(r.error).toBeUndefined();
    expect(r.rows!.map((x) => x.user_id).sort()).toEqual([OWNER, STAFF].sort());
    const byId = Object.fromEntries(r.rows!.map((x) => [x.user_id, x]));
    expect(byId[OWNER]).toEqual({
      user_id: OWNER,
      role: "owner",
      full_name: "Olive Owner",
    });
    expect(byId[STAFF]).toEqual({
      user_id: STAFF,
      role: "staff",
      full_name: "Sam Staff",
    });
  });

  it("staff member: also reads the team (membership is the rule, not ownership)", async () => {
    const r = await runAs(db, "authenticated", STAFF, CALL, [SHOP]);
    expect(r.error).toBeUndefined();
    expect(r.rows!.length).toBe(2);
  });

  it("result columns and types are exactly (user_id uuid, role text, full_name text)", async () => {
    const t = await db.one<{ r: string }>(
      `SELECT pg_get_function_result('public.get_shop_team(uuid)'::regprocedure) AS r`,
    );
    expect(t.r).toBe("TABLE(user_id uuid, role text, full_name text)");
  });

  it("platform admin who is not a member: refused (the RPC never had an admin override)", async () => {
    expect(
      (await runAs(db, "authenticated", ADMIN, CALL, [SHOP])).error,
    ).toMatch(/Not a member of this shop/);
  });

  it("signed-in outsider and a member of ANOTHER shop: refused, no rows", async () => {
    for (const uid of [OUTSIDER, OTHER_OWNER]) {
      const r = await runAs(db, "authenticated", uid, CALL, [SHOP]);
      expect(r.error, uid).toMatch(/Not a member of this shop/);
      expect(r.rows).toBeUndefined();
    }
  });

  it("anonymous: refused by the privilege (anon has no EXECUTE)", async () => {
    expect((await runAs(db, "anon", null, CALL, [SHOP])).error).toMatch(
      /permission denied for function get_shop_team/,
    );
  });

  it("empty / single-member teams: a sole owner sees exactly themselves; a shop with no members refuses everyone", async () => {
    const solo = await runAs<{ user_id: string }>(
      db,
      "authenticated",
      SOLO,
      CALL,
      [SOLO_SHOP],
    );
    expect(solo.rows!.map((x) => x.user_id)).toEqual([SOLO]);
    for (const uid of [OWNER, SOLO, ADMIN]) {
      expect(
        (await runAs(db, "authenticated", uid, CALL, [EMPTY_SHOP])).error,
        uid,
      ).toMatch(/Not a member of this shop/);
    }
    expect(
      (await runAs(db, "authenticated", OWNER, CALL, [ID(9999)])).error,
    ).toMatch(/Not a member of this shop/);
  });

  it("a member whose profile row is missing is not listed (same inner join as before)", async () => {
    await db.exec(`DELETE FROM public.profiles WHERE id = '${STAFF}'`);
    const r = await runAs<{ user_id: string }>(
      db,
      "authenticated",
      OWNER,
      CALL,
      [SHOP],
    );
    expect(r.rows!.map((x) => x.user_id)).toEqual([OWNER]);
    await db.exec(
      `INSERT INTO public.profiles (id, full_name, role) VALUES ('${STAFF}', 'Sam Staff', 'staff')`,
    );
  });

  it("security attributes and grants are preserved", async () => {
    const f = await db.one<{ definer: boolean; cfg: string[]; acl: string }>(
      `SELECT prosecdef AS definer, proconfig AS cfg,
              (SELECT string_agg(r.rolname, ',' ORDER BY r.rolname) FROM aclexplode(COALESCE(proacl, acldefault('f', proowner))) x
                 JOIN pg_roles r ON r.oid = x.grantee WHERE x.privilege_type = 'EXECUTE') AS acl
         FROM pg_proc WHERE oid = 'public.get_shop_team(uuid)'::regprocedure`,
    );
    expect(f.definer).toBe(true);
    expect(f.cfg).toEqual(["search_path=public, pg_temp"]);
    expect(f.acl).toBe(aclBefore);
    expect(f.acl).not.toMatch(/anon/);
  });
});

describe("the migration file", () => {
  it("is idempotent", async () => {
    await db.exec(readMigration(MIGRATION).sql);
    expect(
      (await runAs(db, "authenticated", OWNER, CALL, [SHOP])).error,
    ).toBeUndefined();
  });

  it("is atomic and refuses an unknown definition", async () => {
    const fresh = await fullChainDb({ before: MIGRATION });
    try {
      expect(
        await fresh.tryExec(
          withInjectedFailureBeforeCommit(readMigration(MIGRATION).sql),
        ),
      ).toMatch(/division by zero/);
      const src = await fresh.one<{ ambiguous: boolean }>(
        `SELECT position('[team-qualified]' IN prosrc) = 0 AS ambiguous FROM pg_proc WHERE oid = 'public.get_shop_team(uuid)'::regprocedure`,
      );
      expect(src.ambiguous).toBe(true);
      await fresh.exec(`CREATE OR REPLACE FUNCTION public.get_shop_team(p_shop_id uuid) RETURNS TABLE (user_id uuid, role text, full_name text)
                         LANGUAGE sql AS $$ SELECT NULL::uuid, NULL::text, NULL::text WHERE false $$`);
      expect(await fresh.tryExec(readMigration(MIGRATION).sql)).toMatch(
        /Precondition failed: get_shop_team is not a known definition/,
      );
    } finally {
      await fresh.close();
    }
  });
});
