/**
 * 20261117120000 must change record_sale ONLY by the documented addition: the
 * item-id conflict check. This applies 160000 + 170000 + 180000 + 190000,
 * snapshots record_sale, applies 20261117120000, snapshots again, and proves:
 *
 *   * nothing is removed except the statement terminator of the sale_items
 *     insert (`);` becomes `)` + `ON CONFLICT (id) DO NOTHING;`);
 *   * the additions are exactly the declaration, the ON CONFLICT clause, the
 *     ROW_COUNT check and its sync_conflict raise;
 *   * SECURITY DEFINER, search_path, arguments, return type and EXECUTE grants
 *     (incl. the PUBLIC / anon revoke of 20261113190000) are identical;
 *   * authorization, ownership and ledger statements are all still present and
 *     the new check sits right after the sale_items insert.
 *
 * Run with: npm run test:db
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TestDb, featureMigrations, readMigration } from "./harness";

const PRIOR = [
  "20261113160000_scope_sync_idempotency_to_shop.sql",
  "20261113170000_scope_sync_idempotency_to_creator.sql",
  "20261113180000_reserve_system_ledger_idempotency_keys.sql",
  "20261113190000_revoke_public_execute_sale_and_payment.sql",
];
const NEW = "20261117120000_sale_item_id_conflict.sql";
const SALE = "public.record_sale(jsonb,jsonb)";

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

async function snap(): Promise<Snap> {
  await db.asAdmin();
  const grantees = (
    await db.query<{ g: string }>(
      `SELECT COALESCE(r.rolname, 'PUBLIC') AS g
         FROM pg_proc p
         CROSS JOIN LATERAL aclexplode(
           COALESCE(p.proacl, acldefault('f', p.proowner))) a
         LEFT JOIN pg_roles r ON r.oid = a.grantee
        WHERE p.oid = '${SALE}'::regprocedure AND a.privilege_type = 'EXECUTE'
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
        WHERE p.oid = '${SALE}'::regprocedure`,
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

let before: Snap;
let after: Snap;

beforeAll(async () => {
  db = await TestDb.create(featureMigrations());
  await db.asAdmin();
  await db.exec(SCHEMA_FOR_SYNC_RPCS);
  await db.exec(
    readMigration("20261027161500_fix_record_inventory_movement_type_cast.sql")
      .sql,
  );
  for (const m of PRIOR) await db.exec(readMigration(m).sql);
  before = await snap();
  await db.exec(readMigration(NEW).sql);
  after = await snap();
});
afterAll(async () => db?.close());

describe("catalog properties are identical before and after", () => {
  it("keeps SECURITY DEFINER, search_path, signature, language, volatility", () => {
    expect({
      definer: after.definer,
      config: after.config,
      args: after.args,
      result: after.result,
      language: after.language,
      volatility: after.volatility,
    }).toEqual({
      definer: before.definer,
      config: before.config,
      args: before.args,
      result: before.result,
      language: before.language,
      volatility: before.volatility,
    });
    expect(after.definer).toBe(true);
    expect(after.config).toEqual(["search_path=public"]);
  });

  it("keeps exactly the same EXECUTE grants (PUBLIC / anon stay revoked)", () => {
    expect(after.grantees).toEqual(before.grantees);
    expect(after.grantees).not.toContain("PUBLIC");
    expect(after.grantees).not.toContain("anon");
    expect(after.grantees).toEqual(
      expect.arrayContaining(["authenticated", "service_role"]),
    );
  });
});

describe("the body differs only by the documented addition", () => {
  it("nothing removed but the insert terminator; added = declaration + ON CONFLICT + ROW_COUNT check", () => {
    const { added, removed } = lineDiff(before.src, after.src);
    expect(removed.map((l) => l.trim())).toEqual([");"]);
    const code = added.filter((l) => l.trim() && !l.trim().startsWith("--"));
    expect(code.map((l) => l.trim()).sort()).toEqual(
      [
        "v_item_rows          integer;",
        ")",
        "ON CONFLICT (id) DO NOTHING;",
        "GET DIAGNOSTICS v_item_rows = ROW_COUNT;",
        "IF v_item_rows = 0 THEN",
        "RAISE EXCEPTION 'Sync conflict: this sale item id is already used by another sale. The sale was not recorded.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';",
        "END IF;",
      ].sort(),
    );
  });
});

describe("authorization, ownership and ledger statements are all still there", () => {
  it("record_sale keeps every earlier guard, in order, and the new check follows the item insert", () => {
    for (const s of [
      "IF auth.uid() IS NULL THEN",
      "FROM public.shop_members",
      "Not authorized for this shop",
      "v_existing_shop = v_shop_id AND v_existing_user = auth.uid()",
      "is already used by another shop or user",
      "Customer does not belong to this shop",
      "FOR UPDATE",
      "WHERE id = v_product_id AND shop_id = v_shop_id",
      "ON CONFLICT (shop_id, idempotency_key)",
      "GET DIAGNOSTICS v_ledger_rows = ROW_COUNT",
      "this sale line''s ledger key is already used by another operation",
    ]) {
      expect(after.src, s).toContain(s);
    }
    const s = after.src;
    expect(s.indexOf("Not authorized for this shop")).toBeLessThan(
      s.indexOf("v_existing_shop = v_shop_id AND v_existing_user = auth.uid()"),
    );
    const insert = s.indexOf("INSERT INTO public.sale_items");
    const onConflict = s.indexOf("ON CONFLICT (id) DO NOTHING;");
    const check = s.indexOf("GET DIAGNOSTICS v_item_rows = ROW_COUNT");
    expect(insert).toBeGreaterThan(-1);
    expect(onConflict).toBeGreaterThan(insert);
    expect(check).toBeGreaterThan(onConflict);
    // before any stock is touched for that line
    expect(check).toBeLessThan(s.indexOf("UPDATE public.products"));
  });
});
