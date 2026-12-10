/** 20261126125000_reconcile_get_shop_team_drift.sql: production's unrecognised get_shop_team. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ID, TestDb } from "./harness";
import { chainSql, fullChainDb } from "./fullChain";
import { runAs, seedUsers } from "./roleHelpers";

const RECONCILE = "20261126125000_reconcile_get_shop_team_drift.sql";
const FIX = "20261126130000_fix_get_shop_team_ambiguous_user_id.sql";
const M = ID(9701),
  OUT = ID(9702);
const SHOP = ID(9710);

// The definition found on production (from the 2026-12-10 dump): 4 columns, no membership guard.
const PROD_DEF = `
DROP FUNCTION IF EXISTS public.get_shop_team(uuid);
CREATE FUNCTION public.get_shop_team(p_shop_id uuid)
RETURNS TABLE(user_id uuid, full_name text, role text, joined_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER AS $$
begin
  return query
  select sm.user_id, coalesce(p.full_name, ''), sm.role::text, sm.created_at
  from public.shop_members sm
  left join public.profiles p on p.id = sm.user_id
  where sm.shop_id = p_shop_id
  order by case sm.role when 'owner' then 0 else 1 end, sm.created_at asc;
end;
$$;`;

const team = (db: TestDb, who: string) =>
  runAs<{ user_id: string; role: string; full_name: string }>(
    db,
    "authenticated",
    who,
    "SELECT * FROM public.get_shop_team($1)",
    [SHOP],
  );

async function seed(db: TestDb) {
  await seedUsers(db, [
    [M, "m@t.test"],
    [OUT, "out@t.test"],
  ]);
  await db.asAdmin();
  await db.query("INSERT INTO public.shops (id, name) VALUES ($1,'S')", [SHOP]);
  await db.query(
    "INSERT INTO public.shop_members (shop_id,user_id,role) VALUES ($1,$2,'owner')",
    [SHOP, M],
  );
}

describe("on a production-like database (unrecognised get_shop_team)", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await fullChainDb({ before: RECONCILE });
    await db.asAdmin();
    await db.exec(PROD_DEF);
    await seed(db);
  }, 300_000);
  afterAll(async () => db?.close());

  it("without the reconcile, the real fix refuses (this is what stopped production)", async () => {
    await db.asAdmin();
    await expect(db.exec(chainSql(FIX))).rejects.toThrow(
      /not a known definition/,
    );
  });

  it("reconcile then the real fix leave a guarded, working function", async () => {
    await db.asAdmin();
    await db.exec(chainSql(RECONCILE));
    await db.exec(chainSql(FIX));
    const ok = await team(db, M);
    expect(ok.error).toBeUndefined();
    expect(ok.rows).toHaveLength(1);
    expect(Object.keys(ok.rows![0]).sort()).toEqual([
      "full_name",
      "role",
      "user_id",
    ]);
    // The hole is closed: a signed-in user who is NOT a member is refused.
    expect((await team(db, OUT)).error).toMatch(/Not a member of this shop/);
  });

  it("keeps the grants: authenticated and service_role yes, anon and PUBLIC no", async () => {
    await db.asAdmin();
    const r = await db.query<Record<string, boolean>>(
      `SELECT has_function_privilege('authenticated','public.get_shop_team(uuid)','EXECUTE') AS a,
              has_function_privilege('service_role','public.get_shop_team(uuid)','EXECUTE') AS s,
              has_function_privilege('anon','public.get_shop_team(uuid)','EXECUTE') AS n`,
    );
    expect(r[0]).toEqual({ a: true, s: true, n: false });
  });

  it("is idempotent: running the reconcile again changes nothing", async () => {
    await db.asAdmin();
    await db.exec(chainSql(RECONCILE));
    expect((await team(db, M)).rows).toHaveLength(1);
  });
});

describe("on a database that followed the repository chain", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await fullChainDb({ before: RECONCILE });
    await seed(db);
  }, 300_000);
  afterAll(async () => db?.close());

  it("the reconcile is a no-op: the function body is untouched", async () => {
    await db.asAdmin();
    const before = await db.query<{ s: string }>(
      "SELECT md5(prosrc) s FROM pg_proc WHERE oid = to_regprocedure('public.get_shop_team(uuid)')",
    );
    await db.exec(chainSql(RECONCILE));
    const after = await db.query<{ s: string }>(
      "SELECT md5(prosrc) s FROM pg_proc WHERE oid = to_regprocedure('public.get_shop_team(uuid)')",
    );
    expect(after[0].s).toBe(before[0].s);
    await db.exec(chainSql(FIX));
    expect((await team(db, M)).rows).toHaveLength(1);
  });
});
