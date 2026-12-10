/**
 * record_stock_movement: pinned search_path, explicit EXECUTE list, unchanged
 * forwarding.
 *
 * It is the legacy wrapper that maps {type, delta, reason} onto
 * record_inventory_movement. Before 20261113170000 it was SECURITY DEFINER with
 * NO search_path, an unqualified movement_type cast, and EXECUTE granted only to
 * authenticated while PUBLIC (hence anon, through Supabase's default function
 * privileges) kept the default EXECUTE. It never reached stock as an
 * unauthenticated caller (the inner function refuses), but the privilege and
 * search_path hygiene were missing.
 *
 * Definitions under test: featureMigrations(), then the two hardening
 * migrations (assertSyncHardeningLoaded proves the final bodies are loaded).
 *
 * Run with: npm run test:db
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  TestDb,
  featureMigrations,
  syncHardeningMigrations,
  assertSyncHardeningLoaded,
  ID,
  U_A,
  U_B,
  SHOP_A,
  R_FRONT,
  R_BACK,
  R_B,
  P,
  P_B,
} from "./harness";

const U_C = ID(3); // a second member of shop A
const SIG = "public.record_stock_movement(jsonb)";
const CALL = "SELECT public.record_stock_movement($1::jsonb) AS id";

let db: TestDb;

const legacy = (o: Record<string, unknown>) =>
  JSON.stringify({
    shop_id: SHOP_A,
    product_id: P,
    type: "IN",
    delta: 1,
    reason: "adjustment",
    ...o,
  });

async function call(
  user: string | null,
  payload: string,
): Promise<{ id?: string; error?: string }> {
  await db.asUser(user);
  try {
    const rows = await db.query<{ id: string }>(CALL, [payload]);
    return { id: rows[0]?.id };
  } catch (e) {
    await db.exec("ROLLBACK").catch(() => undefined);
    return { error: (e as Error).message };
  } finally {
    await db.asAdmin();
  }
}

const num = async (sql: string) => Number((await db.one<{ n: number }>(sql)).n);
const productQty = (p: string) =>
  num(`SELECT quantity AS n FROM public.products WHERE id = '${p}'`);
const levelQty = (p: string, room: string) =>
  num(
    `SELECT COALESCE(sum(quantity), 0) AS n FROM public.inventory_levels
      WHERE product_id = '${p}' AND room_id = '${room}'`,
  );
const ledger = () =>
  num("SELECT count(*) AS n FROM public.inventory_movements");
const ledgerType = async (id: string) =>
  (
    await db.one<{ movement_type: string }>(
      `SELECT movement_type FROM public.inventory_movements WHERE id = '${id}'`,
    )
  ).movement_type;

beforeAll(async () => {
  db = await TestDb.create(featureMigrations());
  await db.asAdmin();
  for (const m of syncHardeningMigrations()) await db.exec(m.sql);
  await assertSyncHardeningLoaded(db);
  await db.exec(
    `INSERT INTO auth.users VALUES ('${U_C}');
     INSERT INTO public.shop_members VALUES ('${SHOP_A}', '${U_C}', 'owner');`,
  );
});
afterAll(async () => db?.close());

describe("EXECUTE privileges and function settings", () => {
  it("authenticated and service_role may execute it; anon and PUBLIC may not", async () => {
    const r = await db.one<{
      auth: boolean;
      svc: boolean;
      anon: boolean;
      public_acl: boolean;
    }>(
      `SELECT has_function_privilege('authenticated', '${SIG}', 'EXECUTE') AS auth,
              has_function_privilege('service_role',  '${SIG}', 'EXECUTE') AS svc,
              has_function_privilege('anon',          '${SIG}', 'EXECUTE') AS anon,
              EXISTS (
                SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
                 WHERE p.oid = '${SIG}'::regprocedure AND a.grantee = 0
              ) AS public_acl`,
    );
    expect(r).toEqual({
      auth: true,
      svc: true,
      anon: false,
      public_acl: false,
    });
  });

  it("is SECURITY DEFINER with search_path = public, pg_temp; signature and return type unchanged", async () => {
    expect(
      await db.one(
        `SELECT p.prosecdef AS definer, p.proconfig AS config,
                pg_get_function_identity_arguments(p.oid) AS args,
                pg_get_function_result(p.oid) AS ret
           FROM pg_proc p WHERE p.oid = '${SIG}'::regprocedure`,
      ),
    ).toEqual({
      definer: true,
      config: ["search_path=public, pg_temp"],
      args: "p_movement jsonb",
      ret: "uuid",
    });
  });

  it("anonymous execution is denied at the privilege check and moves nothing", async () => {
    const n = await ledger();
    const qty = await productQty(P);
    const r = await call(null, legacy({}));
    expect(r.error, JSON.stringify(r)).toMatch(
      /permission denied for function record_stock_movement/i,
    );
    expect(await ledger()).toBe(n);
    expect(await productQty(P)).toBe(qty);
  });
});

describe("forwarding to record_inventory_movement is unchanged", () => {
  it("restock IN into a room of the shop: RESTOCK ledger row, product total, room level and the legacy stock_movements row", async () => {
    const id = ID(3700);
    const qty = await productQty(P);
    const back = await levelQty(P, R_BACK);
    expect(
      await call(
        U_A,
        legacy({ id, delta: 3, reason: "restock", location_id: R_BACK }),
      ),
    ).toEqual({ id });
    expect(await ledgerType(id)).toBe("RESTOCK");
    expect(await productQty(P)).toBe(qty + 3);
    expect(await levelQty(P, R_BACK)).toBe(back + 3);
    expect(
      await num(
        `SELECT count(*) AS n FROM public.stock_movements WHERE id = '${id}'`,
      ),
    ).toBe(1);
  });

  it.each([
    ["damage", "DAMAGE"],
    ["loss", "LOSS"],
    ["adjustment", "ADJUSTMENT_OUT"],
  ])("OUT with reason '%s' is recorded as %s", async (reason, expected) => {
    const id = ID(3710 + expected.length);
    const qty = await productQty(P);
    expect(
      await call(
        U_A,
        legacy({ id, type: "OUT", delta: 1, reason, location_id: R_FRONT }),
      ),
    ).toEqual({ id });
    expect(await ledgerType(id)).toBe(expected);
    expect(await productQty(P)).toBe(qty - 1);
  });

  it("an unknown type is rejected by the (schema-qualified) enum cast", async () => {
    const r = await call(U_A, legacy({ type: "SIDEWAYS" }));
    expect(r.error, JSON.stringify(r)).toMatch(/invalid input value for enum/i);
  });
});

describe("the shop-scope and idempotency rules still apply through the wrapper", () => {
  const snapshot = async () => ({
    pA: await productQty(P),
    pB: await productQty(P_B),
    ledger: await ledger(),
    levelInB: await levelQty(P, R_B),
  });

  it("another shop's room is refused", async () => {
    const before = await snapshot();
    const r = await call(U_A, legacy({ location_id: R_B, delta: 2 }));
    expect(r.error, JSON.stringify(r)).toBe(
      "Location does not belong to this shop",
    );
    expect(await snapshot()).toEqual(before);
  });

  it("another shop's product is refused without disclosing its stock", async () => {
    const before = await snapshot();
    const r = await call(
      U_A,
      legacy({
        product_id: P_B,
        location_id: R_B,
        type: "OUT",
        delta: 99,
        reason: "loss",
      }),
    );
    expect(r.error, JSON.stringify(r)).toBe("Product not found");
    expect(await snapshot()).toEqual(before);
  });

  it("a non-member is 'Not authorized'", async () => {
    const r = await call(U_B, legacy({}));
    expect(r.error, JSON.stringify(r)).toMatch(/Not authorized/);
  });

  it("the creator's replay returns the original id once; another member is a conflict", async () => {
    const id = ID(3720);
    const m = legacy({
      id,
      location_id: R_FRONT,
      idempotency_key: "wrapper-key",
    });
    const qty = await productQty(P);
    expect(await call(U_A, m)).toEqual({ id });
    expect(await call(U_A, m)).toEqual({ id });
    expect(await productQty(P)).toBe(qty + 1);
    const other = await call(U_C, m);
    expect(other.error, JSON.stringify(other)).toMatch(/^Sync conflict: /);
    expect(await productQty(P)).toBe(qty + 1);
  });
});
