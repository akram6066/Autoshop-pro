/**
 * 20261204110000_reject_negative_movement_quantities.sql (PGlite, PostgreSQL 16).
 *
 * record_inventory_movement used ABS() on the quantity, so a RESTOCK of -50 ADDED 50.
 * The input quantity is now a positive whole number; the direction comes from the type only.
 *
 * Proved here, on ONE database, in this order:
 *   1. BEFORE the migration (the deployed 20261130180000 body): -5 on a RESTOCK adds 5 (the
 *      finding), and a negative movement is recorded in the ledger.
 *   2. AFTER the migration:
 *      - new negative / zero / NULL / fractional / non-numeric quantities are refused, nothing moves;
 *      - positive quantities behave exactly as before for every client type (direction by type);
 *      - the replay of the movement recorded under the OLD behaviour still succeeds (creator),
 *        and moves nothing; another user's replay is still the sync conflict;
 *      - the refusal is raised AFTER the replay check: a replay of a recorded movement with
 *        a negative quantity in the payload is a success, a fresh id is a refusal;
 *      - the legacy record_stock_movement wrapper inherits the rule.
 *
 * Limits: PGlite, one connection. The same checks on PostgreSQL 17 with real separate sessions are in
 * tests/docker/movementQuantity.docker.test.ts.
 *
 * Run with: npm run test:db
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ID,
  P,
  R_BACK,
  SHOP_A,
  TestDb,
  U_A,
  U_B,
  SHOP_B,
  featureMigrations,
  readMigration,
  SYNC_HARDENING_MIGRATIONS,
} from "./harness";

const NEW = "20261204110000_reject_negative_movement_quantities.sql";
const NEW_MSG =
  "Invalid movement: quantity must be a whole number greater than 0";
const U_C = ID(3); // second member of shop A

let db: TestDb;
let n = 5000;
const nid = () => ID(n++);

type Res = { id?: string; error?: string; code?: string };
async function rpc(
  user: string | null,
  movement: Record<string, unknown>,
  fn = "record_inventory_movement",
): Promise<Res> {
  await db.asUser(user);
  try {
    const rows = await db.query<{ id: string }>(
      `SELECT public.${fn}($1::jsonb) AS id`,
      [JSON.stringify(movement)],
    );
    return { id: rows[0]?.id };
  } catch (e) {
    await db.exec("ROLLBACK").catch(() => undefined);
    const err = e as Error & { code?: string };
    return { error: err.message, code: err.code };
  } finally {
    await db.asAdmin();
  }
}
const mv = (o: Record<string, unknown>, user: string | null = U_A) => {
  const id = (o.id as string) ?? nid();
  return rpc(user, {
    id,
    shop_id: SHOP_A,
    product_id: P,
    location_id: R_BACK,
    movement_type: "RESTOCK",
    quantity: 1,
    idempotency_key: `adj_${id}`,
    ...o,
  });
};
const num = async (sql: string) => Number((await db.one<{ n: number }>(sql)).n);
const total = () =>
  num(`SELECT quantity AS n FROM public.products WHERE id = '${P}'`);
const level = () =>
  num(
    `SELECT COALESCE(sum(quantity),0) AS n FROM public.inventory_levels WHERE product_id = '${P}' AND room_id = '${R_BACK}'`,
  );
const ledger = () =>
  num("SELECT count(*) AS n FROM public.inventory_movements");
const state = async () => ({
  total: await total(),
  level: await level(),
  ledger: await ledger(),
});

beforeAll(async () => {
  db = await TestDb.create(featureMigrations());
  await db.asAdmin();
  // Only what comes BEFORE this migration (later ones, such as the fingerprints, are built on it).
  for (const f of SYNC_HARDENING_MIGRATIONS.slice(
    0,
    SYNC_HARDENING_MIGRATIONS.indexOf(NEW),
  )) {
    await db.exec(readMigration(f).sql);
  }
  await db.exec(
    `INSERT INTO auth.users VALUES ('${U_C}');
     INSERT INTO public.shop_members VALUES ('${SHOP_A}', '${U_C}', 'owner');`,
  );
}, 300_000);
afterAll(async () => db?.close());

const OLD_NEG = ID(9001);
const OLD_NEG_KEY = "adj_old_negative";

describe("before the migration: the finding", () => {
  it("a RESTOCK of -5 is ACCEPTED and ADDS 5 (ABS), and the ledger records a negative-quantity row", async () => {
    const s0 = await state();
    const r = await mv({
      id: OLD_NEG,
      idempotency_key: OLD_NEG_KEY,
      quantity: -5,
    });
    expect(r, JSON.stringify(r)).toEqual({ id: OLD_NEG });
    const s1 = await state();
    expect(s1.total).toBe(s0.total + 5);
    expect(s1.level).toBe(s0.level + 5);
    expect(s1.ledger).toBe(s0.ledger + 1);
  });
});

describe("after the migration", () => {
  beforeAll(async () => {
    await db.asAdmin();
    await db.exec(readMigration(NEW).sql);
  });

  it("is the same function: signature, SECURITY DEFINER, search_path, grants", async () => {
    const r = await db.one<Record<string, unknown>>(
      `SELECT p.prosecdef AS definer, p.proconfig AS config, pg_get_function_identity_arguments(p.oid) AS args,
              has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth,
              has_function_privilege('anon', p.oid, 'EXECUTE') AS anon
         FROM pg_proc p WHERE p.oid = 'public.record_inventory_movement(jsonb)'::regprocedure`,
    );
    expect(r).toEqual({
      definer: true,
      config: ["search_path=public, pg_temp"],
      args: "p_movement jsonb",
      auth: true,
      anon: false,
    });
  });

  it.each([
    ["RESTOCK", -50],
    ["RECEIVE", -1],
    ["ADJUSTMENT_IN", -3],
    ["ADJUSTMENT_OUT", -2],
    ["DAMAGE", -1],
    ["LOSS", -4],
  ])(
    "a NEW %s with quantity %i is refused and moves nothing",
    async (movement_type, quantity) => {
      const s0 = await state();
      const r = await mv({ movement_type, quantity });
      expect(r.error, JSON.stringify(r)).toBe(NEW_MSG);
      expect(r.code).toBe("22023");
      expect(await state()).toEqual(s0);
    },
  );

  it.each([
    ["fractional 2.5", 2.5],
    ["fractional string '2.5'", "2.5"],
    ["non-numeric 'abc'", "abc"],
    ["out of bigint range", "99999999999999999999999"],
  ])(
    "%s is refused cleanly (no raw cast error) and moves nothing",
    async (_l, quantity) => {
      const s0 = await state();
      const r = await mv({ quantity });
      expect(r.error, JSON.stringify(r)).toBe(NEW_MSG);
      expect(await state()).toEqual(s0);
    },
  );

  it("zero and missing keep their existing message (before the replay path)", async () => {
    const s0 = await state();
    expect((await mv({ quantity: 0 })).error).toBe(
      "Movement quantity must be greater than zero",
    );
    expect((await mv({ quantity: undefined })).error).toBe(
      "Movement quantity must be greater than zero",
    );
    expect((await mv({ quantity: null })).error).toBe(
      "Movement quantity must be greater than zero",
    );
    expect(await state()).toEqual(s0);
  });

  it("positive quantities keep their semantics: inbound types add, outbound types remove", async () => {
    for (const [t, sign] of [
      ["RESTOCK", 1],
      ["RECEIVE", 1],
      ["ADJUSTMENT_IN", 1],
      ["ADJUSTMENT_OUT", -1],
      ["DAMAGE", -1],
      ["LOSS", -1],
    ] as const) {
      const s0 = await state();
      const id = nid();
      const r = await mv({ id, movement_type: t, quantity: 2 });
      expect(r, `${t} ${JSON.stringify(r)}`).toEqual({ id });
      const s1 = await state();
      expect(s1.total, t).toBe(s0.total + sign * 2);
      expect(s1.level, t).toBe(s0.level + sign * 2);
      const row = await db.one<{ quantity: number }>(
        `SELECT quantity FROM public.inventory_movements WHERE id = '${id}'`,
      );
      expect(Number(row.quantity), t).toBe(sign * 2); // the ledger still stores the signed value
    }
  });

  it("a numeric string '3' and a JSON 3.0 that are whole numbers still work", async () => {
    const s0 = await state();
    expect((await mv({ quantity: "3" })).error).toBeUndefined();
    expect((await mv({ quantity: 3.0 })).error).toBeUndefined();
    expect((await state()).total).toBe(s0.total + 6);
  });

  it("REPLAY of the movement recorded under the old behaviour still succeeds, moves nothing", async () => {
    const s0 = await state();
    const r = await mv({
      id: OLD_NEG,
      idempotency_key: OLD_NEG_KEY,
      quantity: -5,
    });
    expect(r, JSON.stringify(r)).toEqual({ id: OLD_NEG });
    // and with the payload the offline client would resend after normalizing
    expect(
      await mv({ id: OLD_NEG, idempotency_key: OLD_NEG_KEY, quantity: 5 }),
    ).toEqual({ id: OLD_NEG });
    expect(await state()).toEqual(s0);
  });

  it("the refusal comes AFTER the replay check: the same negative payload with a FRESH id is refused", async () => {
    const s0 = await state();
    const r = await mv({ id: nid(), quantity: -5 });
    expect(r.error).toBe(NEW_MSG);
    expect(await state()).toEqual(s0);
  });

  it("another user's replay of the old negative movement is still the sync conflict, not a success", async () => {
    const r = await mv(
      { id: OLD_NEG, idempotency_key: OLD_NEG_KEY, quantity: -5 },
      U_C,
    );
    expect(r.code, JSON.stringify(r)).toBe("23505");
    expect(r.error).toMatch(/^Sync conflict:/);
  });

  it("a non-member still gets 'Not authorized' before the quantity rule matters", async () => {
    const r = await mv({ quantity: -5 }, U_B);
    expect(r.error, JSON.stringify(r)).toMatch(/Not authorized/);
    expect(SHOP_B).toBeTruthy();
  });

  it("the legacy record_stock_movement wrapper inherits the rule (negative delta refused, positive unchanged)", async () => {
    const legacy = (o: Record<string, unknown>) => ({
      shop_id: SHOP_A,
      product_id: P,
      type: "IN",
      delta: 1,
      reason: "restock",
      location_id: R_BACK,
      ...o,
    });
    const s0 = await state();
    const bad = await rpc(
      U_A,
      legacy({ id: nid(), delta: -3 }),
      "record_stock_movement",
    );
    expect(bad.error, JSON.stringify(bad)).toBe(NEW_MSG);
    const badOut = await rpc(
      U_A,
      legacy({ id: nid(), type: "OUT", delta: -3, reason: "loss" }),
      "record_stock_movement",
    );
    expect(badOut.error, JSON.stringify(badOut)).toBe(NEW_MSG);
    expect(await state()).toEqual(s0);
    const id = nid();
    expect(
      await rpc(U_A, legacy({ id, delta: 3 }), "record_stock_movement"),
    ).toEqual({ id });
    expect((await state()).total).toBe(s0.total + 3);
  });
});
