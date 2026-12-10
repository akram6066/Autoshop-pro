/**
 * 20261113180000 must change record_sale and record_inventory_movement ONLY by
 * the two documented additions. This applies 160000 + 170000, snapshots both
 * functions, applies 180000, snapshots again, and proves that:
 *
 *   * nothing is removed from either body (line multiset diff = additions only);
 *   * the additions are exactly the declared variable, the reserved-key guard
 *     and the ROW_COUNT check;
 *   * SECURITY DEFINER, search_path, arguments, return type and EXECUTE grants
 *     are identical before and after;
 *   * the authorization and ownership statements are all still present, and
 *     the guard / check sit where they must (after membership, before the
 *     idempotency lookup / right after the derived-key insert).
 *
 * 20261113190000 (privileges only) is deliberately NOT applied here: it is
 * covered by revokePublicExecute.db.test.ts.
 *
 * Run with: npm run test:db
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TestDb, featureMigrations, readMigration } from "./harness";

const M160 = "20261113160000_scope_sync_idempotency_to_shop.sql";
const M170 = "20261113170000_scope_sync_idempotency_to_creator.sql";
const M180 = "20261113180000_reserve_system_ledger_idempotency_keys.sql";
const SALE = "public.record_sale(jsonb,jsonb)";
const MOVE = "public.record_inventory_movement(jsonb)";

const SCHEMA_FOR_SYNC_RPCS = `
ALTER TABLE public.sales
  ADD COLUMN IF NOT EXISTS payment_method   text,
  ADD COLUMN IF NOT EXISTS delivery_address text,
  ADD COLUMN IF NOT EXISTS synced           boolean,
  ADD COLUMN IF NOT EXISTS created_at       timestamptz DEFAULT now(),
  ADD COLUMN IF NOT EXISTS idempotency_key  text UNIQUE,
  ADD COLUMN IF NOT EXISTS invoice_number   text;
ALTER TABLE public.sale_items
  ADD COLUMN IF NOT EXISTS original_price  numeric,
  ADD COLUMN IF NOT EXISTS override_reason text;
ALTER TABLE public.customer_payments
  ADD COLUMN IF NOT EXISTS note       text,
  ADD COLUMN IF NOT EXISTS user_id    uuid,
  ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT now();
`;

interface Snap {
  src: string;
  definer: boolean;
  config: string[] | null;
  args: string;
  result: string;
  language: string;
  volatility: string;
  grantees: string[];
}

let db: TestDb;

async function snap(sig: string): Promise<Snap> {
  await db.asAdmin();
  const grantees = (
    await db.query<{ g: string }>(
      `SELECT COALESCE(r.rolname, 'PUBLIC') AS g
         FROM pg_proc p
         CROSS JOIN LATERAL aclexplode(
           COALESCE(p.proacl, acldefault('f', p.proowner))) a
         LEFT JOIN pg_roles r ON r.oid = a.grantee
        WHERE p.oid = '${sig}'::regprocedure AND a.privilege_type = 'EXECUTE'
        ORDER BY 1`,
    )
  ).map((r) => r.g);
  const f = (
    await db.query<Omit<Snap, "grantees">>(
      `SELECT p.prosrc AS src, p.prosecdef AS definer, p.proconfig AS config,
              pg_get_function_arguments(p.oid) AS args,
              pg_get_function_result(p.oid) AS result,
              l.lanname AS language, p.provolatile AS volatility
         FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
        WHERE p.oid = '${sig}'::regprocedure`,
    )
  )[0];
  return { ...f, grantees };
}

/** Line multiset difference: lines added / removed going from `a` to `b`. */
function lineDiff(a: string, b: string) {
  const count = (s: string) => {
    const m = new Map<string, number>();
    for (const l of s.split("\n")) m.set(l, (m.get(l) ?? 0) + 1);
    return m;
  };
  const ca = count(a);
  const cb = count(b);
  const added: string[] = [];
  const removed: string[] = [];
  for (const [l, n] of cb) {
    for (let i = 0; i < n - (ca.get(l) ?? 0); i++) added.push(l);
  }
  for (const [l, n] of ca) {
    for (let i = 0; i < n - (cb.get(l) ?? 0); i++) removed.push(l);
  }
  return { added, removed };
}

let before: Record<string, Snap>;
let after: Record<string, Snap>;

beforeAll(async () => {
  db = await TestDb.create(featureMigrations());
  await db.asAdmin();
  await db.exec(SCHEMA_FOR_SYNC_RPCS);
  // record_inventory_movement exists from 20261027161500 in production.
  await db.exec(
    readMigration("20261027161500_fix_record_inventory_movement_type_cast.sql")
      .sql,
  );
  await db.exec(readMigration(M160).sql);
  await db.exec(readMigration(M170).sql);
  before = { [SALE]: await snap(SALE), [MOVE]: await snap(MOVE) };
  await db.exec(readMigration(M180).sql);
  after = { [SALE]: await snap(SALE), [MOVE]: await snap(MOVE) };
});
afterAll(async () => db?.close());

describe("catalog properties are identical before and after", () => {
  it.each([SALE, MOVE])(
    "%s keeps SECURITY DEFINER, search_path, signature, language, volatility",
    (sig) => {
      const b = before[sig];
      const a = after[sig];
      expect({
        definer: a.definer,
        config: a.config,
        args: a.args,
        result: a.result,
        language: a.language,
        volatility: a.volatility,
      }).toEqual({
        definer: b.definer,
        config: b.config,
        args: b.args,
        result: b.result,
        language: b.language,
        volatility: b.volatility,
      });
      expect(a.definer).toBe(true);
    },
  );

  it("search_path stays pinned exactly as before", () => {
    expect(after[SALE].config).toEqual(["search_path=public"]);
    expect(after[MOVE].config).toEqual(["search_path=public, pg_temp"]);
  });

  it.each([SALE, MOVE])("%s keeps exactly the same EXECUTE grants", (sig) => {
    expect(after[sig].grantees).toEqual(before[sig].grantees);
  });

  it("record_inventory_movement is still revoked from PUBLIC and anon", () => {
    expect(after[MOVE].grantees).not.toContain("PUBLIC");
    expect(after[MOVE].grantees).not.toContain("anon");
    expect(after[MOVE].grantees).toEqual(
      expect.arrayContaining(["authenticated", "service_role"]),
    );
  });
});

describe("the bodies differ only by the two documented additions", () => {
  it("record_sale: nothing removed; added = one declaration + the ROW_COUNT check", () => {
    const { added, removed } = lineDiff(before[SALE].src, after[SALE].src);
    expect(removed).toEqual([]);
    const code = added.filter((l) => l.trim() && !l.trim().startsWith("--"));
    expect(code.map((l) => l.trim()).sort()).toEqual(
      [
        "v_ledger_rows        integer;",
        "GET DIAGNOSTICS v_ledger_rows = ROW_COUNT;",
        "IF v_ledger_rows = 0 THEN",
        "RAISE EXCEPTION 'Sync conflict: this sale line''s ledger key is already used by another operation. The sale was not recorded.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';",
        "END IF;",
      ].sort(),
    );
  });

  it("record_inventory_movement: nothing removed; added = the reserved-key guard only", () => {
    const { added, removed } = lineDiff(before[MOVE].src, after[MOVE].src);
    expect(removed).toEqual([]);
    const code = added.filter((l) => l.trim() && !l.trim().startsWith("--"));
    expect(code.map((l) => l.trim()).sort()).toEqual(
      [
        "IF v_idempotency_key IS NOT NULL AND (",
        "v_idempotency_key ~* '^(void|return|transfer_out|transfer_in):'",
        "OR v_idempotency_key ~* ':item:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'",
        "OR v_idempotency_key ~* ':ord:[0-9]+$'",
        ") THEN",
        "RAISE EXCEPTION 'Invalid idempotency_key: this form is reserved for system-generated ledger entries.' USING ERRCODE = '22023';",
        "END IF;",
      ].sort(),
    );
  });
});

describe("authorization, ownership and idempotency statements are all still there", () => {
  const has = (sig: string, s: string) =>
    expect(after[sig].src, s).toContain(s);

  it("record_sale: auth, membership first, same shop AND same creator, conflicts", () => {
    for (const s of [
      "IF auth.uid() IS NULL THEN",
      "FROM public.shop_members",
      "Not authorized for this shop",
      "v_existing_shop = v_shop_id AND v_existing_user = auth.uid()",
      "is already used by another shop or user",
      "Customer does not belong to this shop",
      "FOR UPDATE",
      "WHERE id = v_product_id AND shop_id = v_shop_id",
    ]) {
      has(SALE, s);
    }
    const s = after[SALE].src;
    expect(s.indexOf("Not authorized for this shop")).toBeLessThan(
      s.indexOf("v_existing_shop = v_shop_id AND v_existing_user = auth.uid()"),
    );
    // the loud check comes right after the derived-key insert
    expect(s.indexOf("ON CONFLICT (shop_id, idempotency_key)")).toBeLessThan(
      s.indexOf("GET DIAGNOSTICS v_ledger_rows = ROW_COUNT"),
    );
  });

  it("record_inventory_movement: auth, membership, shop-scoped refs, creator rule; guard in between", () => {
    for (const s of [
      "IF v_user IS NULL THEN",
      "Not authorized",
      "v_existing_shop = v_shop_id AND v_existing_user = v_user",
      "performed_by",
      "is already used by another shop or user",
      "is already used by another user",
      "Product not found",
      "Location does not belong to this shop",
      "WHERE shop_id = v_shop_id\n        AND room_id = v_location_id",
    ]) {
      has(MOVE, s);
    }
    const s = after[MOVE].src;
    const membership = s.indexOf("RAISE EXCEPTION 'Not authorized'");
    const guard = s.indexOf("reserved for system-generated ledger entries");
    const idemLookup = s.indexOf(
      "FROM public.inventory_movements WHERE id = v_movement_id",
    );
    expect(membership).toBeGreaterThan(-1);
    expect(guard).toBeGreaterThan(membership); // after authorization
    expect(guard).toBeLessThan(idemLookup); // before any id / key lookup
  });
});
