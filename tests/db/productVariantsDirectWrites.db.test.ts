/**
 * 20261123120000_revoke_direct_product_variant_writes.sql
 *
 * Before it, any shop member (staff included) could INSERT / UPDATE / DELETE
 * public.product_variants straight through the REST API: 019 revoked direct
 * writes on sales, sale_items, stock_movements and products but not on
 * product_variants, and the pv_* policies check membership only. A quantity
 * edit even propagated to inventory_levels (SECURITY DEFINER trigger) with no
 * ledger row.
 *
 * It runs AFTER 20261123115000_variant_update_delete_rpcs.sql (update / delete RPCs,
 * tested in variantUpdateDeleteRpcs.db.test.ts) and refuses to run without it.
 *
 * The migration (a) turns create_product_variants, which was SECURITY INVOKER
 * ON PURPOSE and therefore needed the INSERT privilege, into SECURITY DEFINER
 * with an explicit "caller is a member of the product's shop" check, and
 * (b) revokes all six privileges (INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES,
 * TRIGGER) on the table from authenticated and anon. service_role's table
 * privileges are untouched.
 *
 * Proves:
 *   * BEFORE: the hole is real (staff can invent / erase / delete variant
 *     stock and it reaches inventory_levels), so the AFTER tests are not
 *     vacuous;
 *   * AFTER: direct insert / update / upsert / delete are refused for staff,
 *     owners and cross-shop callers, and a refused write changes nothing
 *     (variants, inventory_levels, products, sale_items, stock_movements,
 *     inventory_movements);
 *   * the authorized writers still work: create_product_variants (batch,
 *     replay, conflicts, membership), record_sale and void_sale on a variant;
 *   * create_product_variants keeps its signature, search_path and EXECUTE
 *     list; nothing else in the schema moves;
 *   * the file is atomic, refuses an unexpected create_product_variants and is
 *     safe to run twice;
 *   * TRUNCATE (ignores RLS), REFERENCES and TRIGGER are revoked too, from
 *     authenticated AND anon: neither can wipe the table or attach a trigger to
 *     it (anon keeps only SELECT, which RLS reduces to zero rows); service_role
 *     is untouched;
 *   * hard-deleting a parent product still cascades to its variants (the foreign
 *     key's ON DELETE CASCADE runs as the table owner, not as the caller).
 *
 * Limits: PGlite has ONE connection (no real concurrency) and reproduces
 * Supabase's default privileges only as the harness baseline does; the real
 * project's effective grants still need a read-only check before deploy.
 *
 * Run with: npm run test:db
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  TestDb,
  featureMigrations,
  readMigration,
  syncHardeningMigrations,
  withInjectedFailureBeforeCommit,
  ID,
  U_A,
  U_B,
  SHOP_A,
  R_FRONT,
  P,
  P_B,
  P_VAR,
  V1,
  SI_VAR,
} from "./harness";

const MIGRATION = "20261123120000_revoke_direct_product_variant_writes.sql";
const RPC_MIGRATION = "20261123115000_variant_update_delete_rpcs.sql";
const REFERENCING_TABLES = `
CREATE TABLE public.stock_transfers (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
CREATE TABLE public.stock_transfer_items (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transfer_id uuid NOT NULL REFERENCES public.stock_transfers(id) ON DELETE CASCADE,
  product_id  uuid REFERENCES public.products(id) ON DELETE SET NULL,
  variant_id  uuid REFERENCES public.product_variants(id) ON DELETE SET NULL,
  quantity    integer NOT NULL CHECK (quantity > 0)
);
CREATE TABLE public.transfers (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
CREATE TABLE public.transfer_items (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transfer_id uuid NOT NULL REFERENCES public.transfers(id) ON DELETE CASCADE,
  product_id  uuid NOT NULL REFERENCES public.products(id) ON DELETE RESTRICT,
  variant_id  uuid REFERENCES public.product_variants(id) ON DELETE RESTRICT,
  quantity    integer NOT NULL CHECK (quantity > 0)
);
`;
const SIG = "public.create_product_variants(jsonb)";
const U_C = ID(3); // owner of shop A (void_sale is owner-only)
const V_B = ID(3800); // an existing variant of SHOP B's product
const V_NEW = ID(3900);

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

function extractFn(file: string, header: string, endMarker: string): string {
  const src = readMigration(file).sql.replace(/\r\n/g, "\n");
  const start = src.indexOf(header);
  const end = src.indexOf(endMarker, start);
  if (start < 0 || end < 0) throw new Error(`${header} not found in ${file}`);
  return src.slice(start, end + endMarker.length);
}

/** The four REAL policies of 041_fix_variants_rls_and_indexes.sql. */
function realVariantPolicies(): string {
  const src = readMigration("041_fix_variants_rls_and_indexes.sql").sql.replace(
    /\r\n/g,
    "\n",
  );
  const start = src.indexOf(
    'DROP POLICY IF EXISTS "shop members can view product variants"',
  );
  const end = src.indexOf("-- ─── 2. Partial indexes");
  if (start < 0 || end <= start)
    throw new Error("041 policy section not found");
  return src.slice(start, end);
}

/** A database in the deployed shape; the migration under test is applied only when asked. */
async function build(applyMigration: boolean): Promise<TestDb> {
  const d = await TestDb.create(featureMigrations());
  await d.asAdmin();
  await d.exec(SCHEMA_FOR_SYNC_RPCS);
  await d.exec(
    extractFn(
      "018_rpc_security_refactor.sql",
      "CREATE OR REPLACE FUNCTION public.record_customer_payment(",
      "$$ LANGUAGE plpgsql SECURITY DEFINER;",
    ),
  );
  await d.exec(
    readMigration("20261027161500_fix_record_inventory_movement_type_cast.sql")
      .sql,
  );
  for (const m of syncHardeningMigrations()) await d.exec(m.sql);
  await d.exec(
    `ALTER TABLE public.product_variants
       ALTER COLUMN size SET NOT NULL,
       ADD COLUMN created_at timestamptz NOT NULL DEFAULT now(),
       ADD CONSTRAINT product_variants_product_id_size_key UNIQUE (product_id, size);
     ALTER TABLE public.product_variants ENABLE ROW LEVEL SECURITY;
     ${realVariantPolicies()}
     INSERT INTO public.product_variants (id, product_id, size, quantity)
       VALUES ('${V_B}', '${P_B}', '80Ah', 5);
     INSERT INTO auth.users VALUES ('${U_C}');
     INSERT INTO public.shop_members VALUES ('${SHOP_A}', '${U_C}', 'owner');
     CREATE TABLE public.profiles (id uuid PRIMARY KEY, is_admin boolean DEFAULT false);
     INSERT INTO public.profiles VALUES ('${U_A}', false), ('${U_B}', false), ('${U_C}', false);
     -- the state 20261112120000 leaves behind (the migrations under test refuse to run
     -- while anyone can UPDATE profiles.is_admin: admins are treated as owners of every shop)
     REVOKE UPDATE ON public.profiles FROM PUBLIC, anon, authenticated;
     -- staff may create sizes only at the product's own price
     UPDATE public.products SET price = 100 WHERE id IN ('${P_VAR}', '${P}');
     CREATE TABLE public.shop_notifications (shop_id uuid, title text, message text);`,
  );
  // The lockdown now refuses to run without the RPCs that replace the direct
  // UPDATE / DELETE (20261123115000), which in turn need these tables (with the
  // real foreign-key actions on product_variants).
  await d.exec(REFERENCING_TABLES);
  await d.exec(readMigration(RPC_MIGRATION).sql);
  if (applyMigration) await d.exec(readMigration(MIGRATION).sql);
  return d;
}

let before: TestDb; // migration NOT applied: proves the hole
let db: TestDb; // migration applied

beforeAll(async () => {
  before = await build(false);
  db = await build(true);
});
afterAll(async () => {
  await before?.close();
  await db?.close();
});

/** Run `sql` as `user` (null = anon). Returns the error message or null. */
async function asTry(
  d: TestDb,
  user: string | null,
  sql: string,
): Promise<string | null> {
  await d.asUser(user);
  try {
    return await d.tryExec(sql);
  } finally {
    await d.asAdmin();
  }
}

/** Everything a refused direct write must leave untouched. */
async function state(d: TestDb) {
  await d.asAdmin();
  const j = async (sql: string) => JSON.stringify(await d.query(sql));
  return {
    variants: await j(
      "SELECT id, product_id, size, sku, price, quantity, min_stock FROM public.product_variants ORDER BY id",
    ),
    levels: await j(
      "SELECT room_id, product_id, variant_id, quantity FROM public.inventory_levels ORDER BY room_id, product_id, variant_id, quantity",
    ),
    products: await j("SELECT id, quantity FROM public.products ORDER BY id"),
    saleItems: await j(
      "SELECT id, sale_id, product_id, variant_id, quantity FROM public.sale_items ORDER BY id",
    ),
    stockMovements: await j(
      "SELECT count(*)::int AS n FROM public.stock_movements",
    ),
    ledger: await j(
      "SELECT count(*)::int AS n FROM public.inventory_movements",
    ),
  };
}

const priv = (d: TestDb, role: string, p: string) =>
  d
    .one<{
      ok: boolean;
    }>(`SELECT has_table_privilege('${role}', 'public.product_variants', '${p}') AS ok`)
    .then((r) => r.ok);

const num = async (d: TestDb, sql: string) =>
  Number((await d.one<{ n: number }>(sql)).n);
const variantQty = (d: TestDb, id: string) =>
  num(
    d,
    `SELECT quantity AS n FROM public.product_variants WHERE id = '${id}'`,
  );
const levelQty = (d: TestDb, id: string) =>
  num(
    d,
    `SELECT COALESCE(sum(quantity), 0) AS n FROM public.inventory_levels WHERE variant_id = '${id}'`,
  );

// ─── 1. BEFORE: the hole is real ──────────────────────────────────────────────

describe("before the migration (the hole is real)", () => {
  it("authenticated holds INSERT / UPDATE / DELETE on product_variants", async () => {
    for (const p of ["INSERT", "UPDATE", "DELETE"])
      expect(await priv(before, "authenticated", p)).toBe(true);
  });

  it("staff can invent variant stock directly, and it reaches inventory_levels with no ledger row", async () => {
    const s0 = await state(before);
    const err = await asTry(
      before,
      U_A,
      `UPDATE public.product_variants SET quantity = 999 WHERE id = '${V1}'`,
    );
    expect(err).toBeNull();
    expect(await variantQty(before, V1)).toBe(999);
    expect(await levelQty(before, V1)).toBe(999);
    expect((await state(before)).ledger).toBe(s0.ledger); // untracked
    expect((await state(before)).stockMovements).toBe(s0.stockMovements);
  });

  it("staff can insert a variant with arbitrary stock and delete one (nulling sale_items.variant_id)", async () => {
    expect(
      await asTry(
        before,
        U_A,
        `INSERT INTO public.product_variants (id, product_id, size, quantity) VALUES ('${V_NEW}', '${P_VAR}', 'ghost', 500)`,
      ),
    ).toBeNull();
    expect(await variantQty(before, V_NEW)).toBe(500);
    expect(
      await asTry(
        before,
        U_A,
        `DELETE FROM public.product_variants WHERE id = '${V1}'`,
      ),
    ).toBeNull();
    expect(
      (
        await before.one<{ v: string | null }>(
          `SELECT variant_id AS v FROM public.sale_items WHERE id = '${SI_VAR}'`,
        )
      ).v,
    ).toBeNull();
  });
});

describe("before the migration: the extra privileges are real too", () => {
  it("authenticated holds TRUNCATE, REFERENCES and TRIGGER on product_variants (an actual TRUNCATE is also gated by the dependents' privileges, e.g. customer_returns, so only the grant is asserted here)", async () => {
    for (const p of ["TRUNCATE", "REFERENCES", "TRIGGER"])
      expect(await priv(before, "authenticated", p), p).toBe(true);
  });

  it("anon holds all six privileges (RLS only limits DML; TRUNCATE / REFERENCES / TRIGGER are not subject to it)", async () => {
    for (const p of [
      "INSERT",
      "UPDATE",
      "DELETE",
      "TRUNCATE",
      "REFERENCES",
      "TRIGGER",
    ])
      expect(await priv(before, "anon", p), p).toBe(true);
  });

  it("staff can attach a trigger to the table, shown inside a rolled-back transaction", async () => {
    const err = await asTry(
      before,
      U_A,
      "BEGIN; CREATE TRIGGER zz_probe AFTER UPDATE ON public.product_variants FOR EACH ROW EXECUTE FUNCTION public.trg_variants_to_levels(); ROLLBACK;",
    );
    expect(err).toBeNull();
  });
});

// ─── 2. AFTER: direct writes are closed ───────────────────────────────────────

describe("after the migration: privileges", () => {
  it("authenticated lost INSERT / UPDATE / DELETE / TRUNCATE / REFERENCES / TRIGGER but keeps SELECT", async () => {
    for (const p of [
      "INSERT",
      "UPDATE",
      "DELETE",
      "TRUNCATE",
      "REFERENCES",
      "TRIGGER",
    ]) {
      expect(await priv(db, "authenticated", p), p).toBe(false);
    }
    expect(await priv(db, "authenticated", "SELECT")).toBe(true);
    for (const c of ["quantity", "price", "product_id"]) {
      for (const p of ["UPDATE", "INSERT", "REFERENCES"]) {
        expect(
          (
            await db.one<{ ok: boolean }>(
              `SELECT has_column_privilege('authenticated', 'public.product_variants', '${c}', '${p}') AS ok`,
            )
          ).ok,
          `column ${c} ${p}`,
        ).toBe(false);
      }
    }
  });

  it("anon lost all six privileges (effective check, incl. inherited and PUBLIC grants) and keeps only SELECT", async () => {
    for (const p of [
      "INSERT",
      "UPDATE",
      "DELETE",
      "TRUNCATE",
      "REFERENCES",
      "TRIGGER",
    ]) {
      expect(await priv(db, "anon", p), p).toBe(false);
    }
    expect(await priv(db, "anon", "SELECT")).toBe(true);
    for (const p of ["INSERT", "UPDATE", "REFERENCES"]) {
      expect(
        (
          await db.one<{ ok: boolean }>(
            `SELECT has_any_column_privilege('anon', 'public.product_variants', '${p}') AS ok`,
          )
        ).ok,
        `any column ${p}`,
      ).toBe(false);
    }
    for (const c of ["quantity", "price", "product_id"]) {
      for (const p of ["UPDATE", "INSERT", "REFERENCES"]) {
        expect(
          (
            await db.one<{ ok: boolean }>(
              `SELECT has_column_privilege('anon', 'public.product_variants', '${c}', '${p}') AS ok`,
            )
          ).ok,
          `anon column ${c} ${p}`,
        ).toBe(false);
      }
    }
  });

  it("authenticated has no column-level route either (any column)", async () => {
    for (const p of ["INSERT", "UPDATE", "REFERENCES"]) {
      expect(
        (
          await db.one<{ ok: boolean }>(
            `SELECT has_any_column_privilege('authenticated', 'public.product_variants', '${p}') AS ok`,
          )
        ).ok,
        `any column ${p}`,
      ).toBe(false);
    }
  });

  it("no role-wide route remains: PUBLIC holds nothing on the table", async () => {
    expect(
      await db.one(
        `SELECT EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) a
                         WHERE c.oid = 'public.product_variants'::regclass AND a.grantee = 0) AS public_acl`,
      ),
    ).toEqual({ public_acl: false });
  });

  it("service_role keeps full access (migrations / admin tooling are unaffected)", async () => {
    for (const p of [
      "SELECT",
      "INSERT",
      "UPDATE",
      "DELETE",
      "TRUNCATE",
      "REFERENCES",
      "TRIGGER",
    ]) {
      expect(await priv(db, "service_role", p), p).toBe(true);
    }
  });

  it("service_role can still write the table in practice (BYPASSRLS), shown inside a rolled-back transaction", async () => {
    const s0 = await state(db);
    await db.asAdmin();
    await db.exec("SET ROLE service_role");
    const err = await db.tryExec(
      `BEGIN;
       UPDATE public.product_variants SET quantity = quantity WHERE id = '${V1}';
       INSERT INTO public.product_variants (id, product_id, size, quantity) VALUES ('${V_NEW}', '${P_VAR}', 'svc-probe', 1);
       DELETE FROM public.product_variants WHERE id = '${V_NEW}';
       ROLLBACK;`,
    );
    await db.asAdmin();
    expect(err, String(err)).toBeNull();
    expect(await state(db)).toEqual(s0);
  });

  it("authenticated keeps reading the table (SELECT) after the migration", async () => {
    await db.asUser(U_A);
    const rows = await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM public.product_variants",
    );
    await db.asAdmin();
    expect(rows[0].n).toBeGreaterThan(0);
  });

  it("the RLS policies are left in place (defence in depth)", async () => {
    const names = (
      await db.query<{ policyname: string }>(
        "SELECT policyname FROM pg_policies WHERE tablename = 'product_variants' ORDER BY 1",
      )
    ).map((r) => r.policyname);
    expect(names).toEqual(["pv_delete", "pv_insert", "pv_select", "pv_update"]);
  });
});

describe("after the migration: direct writes are refused and change nothing", () => {
  const writes: Array<[string, string]> = [
    [
      "INSERT a variant with invented stock",
      `INSERT INTO public.product_variants (id, product_id, size, quantity) VALUES ('${V_NEW}', '${P_VAR}', 'ghost', 1000)`,
    ],
    [
      "UPDATE quantity",
      `UPDATE public.product_variants SET quantity = 999 WHERE id = '${V1}'`,
    ],
    [
      "UPDATE price",
      `UPDATE public.product_variants SET price = 0 WHERE id = '${V1}'`,
    ],
    [
      "UPDATE product_id (re-parent)",
      `UPDATE public.product_variants SET product_id = '${P}' WHERE id = '${V1}'`,
    ],
    [
      "upsert (INSERT ... ON CONFLICT DO UPDATE)",
      `INSERT INTO public.product_variants (id, product_id, size, quantity) VALUES ('${V1}', '${P_VAR}', '70Ah', 888) ON CONFLICT (id) DO UPDATE SET quantity = EXCLUDED.quantity`,
    ],
    [
      "upsert (INSERT ... ON CONFLICT DO NOTHING)",
      `INSERT INTO public.product_variants (id, product_id, size, quantity) VALUES ('${V1}', '${P_VAR}', '70Ah', 1) ON CONFLICT DO NOTHING`,
    ],
    [
      "DELETE a variant",
      `DELETE FROM public.product_variants WHERE id = '${V1}'`,
    ],
    ["DELETE every variant", "DELETE FROM public.product_variants"],
  ];

  for (const [label, sql] of writes) {
    it(`staff: ${label}`, async () => {
      const s0 = await state(db);
      const err = await asTry(db, U_A, sql);
      expect(err, label).toMatch(
        /permission denied for table product_variants/i,
      );
      expect(await state(db)).toEqual(s0);
    });
  }

  it("staff: TRUNCATE (plain, CASCADE, ONLY) is refused and nothing is removed", async () => {
    const s0 = await state(db);
    for (const sql of [
      "TRUNCATE public.product_variants",
      "TRUNCATE public.product_variants CASCADE",
      "TRUNCATE TABLE ONLY public.product_variants",
    ]) {
      expect(await asTry(db, U_A, sql), sql).toMatch(
        /permission denied for table product_variants/i,
      );
    }
    expect(await state(db)).toEqual(s0);
  });

  it("an OWNER cannot TRUNCATE the table either", async () => {
    const s0 = await state(db);
    expect(
      await asTry(db, U_C, "TRUNCATE public.product_variants CASCADE"),
    ).toMatch(/permission denied for table product_variants/i);
    expect(await state(db)).toEqual(s0);
  });

  it("staff: attaching a trigger to the table is refused and no trigger appears", async () => {
    const q =
      "SELECT count(*) AS n FROM pg_trigger WHERE tgrelid = 'public.product_variants'::regclass AND NOT tgisinternal";
    const t0 = await num(db, q);
    const err = await asTry(
      db,
      U_A,
      "CREATE TRIGGER zz_probe AFTER UPDATE ON public.product_variants FOR EACH ROW EXECUTE FUNCTION public.trg_variants_to_levels()",
    );
    expect(err).toMatch(/permission denied for table product_variants/i);
    expect(await num(db, q)).toBe(t0);
  });

  it("the existing level-sync trigger is still enabled (revoking TRIGGER does not disable triggers)", async () => {
    expect(
      await num(
        db,
        "SELECT count(*) AS n FROM pg_trigger WHERE tgrelid = 'public.product_variants'::regclass AND tgname = 'trg_variants_to_levels' AND tgenabled = 'O'",
      ),
    ).toBe(1);
  });

  it("an OWNER cannot write the table directly either (RPCs are the only path)", async () => {
    const s0 = await state(db);
    for (const sql of [
      `UPDATE public.product_variants SET quantity = 1 WHERE id = '${V_B}'`,
      `DELETE FROM public.product_variants WHERE id = '${V_B}'`,
      `INSERT INTO public.product_variants (id, product_id, size, quantity) VALUES ('${V_NEW}', '${P_B}', 'x', 1)`,
    ]) {
      expect(await asTry(db, U_B, sql), sql).toMatch(
        /permission denied for table product_variants/i,
      );
    }
    expect(await state(db)).toEqual(s0);
  });

  it("cross-shop: shop A's staff cannot touch shop B's variant", async () => {
    const s0 = await state(db);
    for (const sql of [
      `UPDATE public.product_variants SET quantity = 0 WHERE id = '${V_B}'`,
      `DELETE FROM public.product_variants WHERE id = '${V_B}'`,
    ]) {
      expect(await asTry(db, U_A, sql), sql).toMatch(
        /permission denied for table product_variants/i,
      );
    }
    expect(await state(db)).toEqual(s0);
  });

  it("anon: INSERT, UPDATE, DELETE and TRUNCATE are all refused at the privilege check and change nothing", async () => {
    const s0 = await state(db);
    for (const sql of [
      `INSERT INTO public.product_variants (id, product_id, size, quantity) VALUES ('${V_NEW}', '${P_VAR}', 'anon', 5)`,
      `UPDATE public.product_variants SET quantity = 999 WHERE id = '${V1}'`,
      `DELETE FROM public.product_variants WHERE id = '${V1}'`,
      "TRUNCATE public.product_variants",
      "TRUNCATE public.product_variants CASCADE",
      `INSERT INTO public.product_variants (id, product_id, size, quantity) VALUES ('${V1}', '${P_VAR}', '70Ah', 1) ON CONFLICT (id) DO UPDATE SET quantity = EXCLUDED.quantity`,
    ]) {
      expect(await asTry(db, null, sql), sql).toMatch(
        /permission denied for table product_variants/i,
      );
    }
    expect(await state(db)).toEqual(s0);
  });

  it("anon cannot attach a trigger to the table and no trigger appears", async () => {
    const q =
      "SELECT count(*) AS n FROM pg_trigger WHERE tgrelid = 'public.product_variants'::regclass AND NOT tgisinternal";
    const t0 = await num(db, q);
    const err = await asTry(
      db,
      null,
      "CREATE TRIGGER zz_probe AFTER UPDATE ON public.product_variants FOR EACH ROW EXECUTE FUNCTION public.trg_variants_to_levels()",
    );
    expect(err).toMatch(/permission denied/i);
    expect(await num(db, q)).toBe(t0);
  });

  it("anon still reads nothing: SELECT is kept but the RLS policy needs auth.uid()", async () => {
    await db.asUser(null);
    const rows = await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM public.product_variants",
    );
    await db.asAdmin();
    expect(rows[0].n).toBe(0);
  });

  it("a refused write inside an explicit transaction leaves inventory_levels and every ledger table untouched", async () => {
    const s0 = await state(db);
    await db.asUser(U_A);
    const err = await db.tryExec(
      `BEGIN; UPDATE public.product_variants SET quantity = 999 WHERE id = '${V1}'; COMMIT;`,
    );
    await db.asAdmin();
    expect(err).toMatch(/permission denied/i);
    const s1 = await state(db);
    expect(s1).toEqual(s0);
    expect(await levelQty(db, V1)).toBe(await variantQty(db, V1)); // totals and levels still agree
  });

  it("reads still work: members see their own shop's variants and only those", async () => {
    await db.asUser(U_A);
    const rows = await db.query<{ id: string }>(
      "SELECT id FROM public.product_variants ORDER BY id",
    );
    await db.asAdmin();
    expect(rows.map((r) => r.id)).toEqual([V1]);
  });
});

// ─── 3. AFTER: the authorized paths still work ────────────────────────────────

describe("after the migration: create_product_variants (the authorized INSERT path)", () => {
  const variant = (o: Record<string, unknown> = {}) => ({
    product_id: P_VAR,
    size: "x",
    sku: null,
    price: 100,
    quantity: 4,
    min_stock: 1,
    created_at: "2026-11-13T08:00:00.000Z",
    ...o,
  });
  async function create(
    user: string | null,
    variants: unknown,
  ): Promise<{ n?: number; error?: string }> {
    await db.asUser(user);
    try {
      const rows = await db.query<{ n: number }>(
        "SELECT public.create_product_variants($1::jsonb) AS n",
        [JSON.stringify(variants)],
      );
      return { n: rows[0].n };
    } catch (e) {
      await db.exec("ROLLBACK").catch(() => undefined);
      return { error: (e as Error).message };
    } finally {
      await db.asAdmin();
    }
  }

  it("is SECURITY DEFINER with search_path = public, pg_temp, one integer-returning jsonb argument", async () => {
    expect(
      await db.one(`SELECT p.prosecdef AS definer, p.proconfig AS config, pg_get_function_result(p.oid) AS ret,
                           pg_get_function_identity_arguments(p.oid) AS args
                      FROM pg_proc p WHERE p.oid = '${SIG}'::regprocedure`),
    ).toEqual({
      definer: true,
      config: ["search_path=public, pg_temp"],
      ret: "integer",
      args: "p_variants jsonb",
    });
  });

  it("EXECUTE: authenticated only; service_role, anon and PUBLIC may not", async () => {
    expect(
      await db.one(
        `SELECT has_function_privilege('authenticated', '${SIG}', 'EXECUTE') AS auth,
                has_function_privilege('service_role',  '${SIG}', 'EXECUTE') AS svc,
                has_function_privilege('anon',          '${SIG}', 'EXECUTE') AS anon,
                EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = '${SIG}'::regprocedure AND a.grantee = 0) AS public_acl`,
      ),
    ).toEqual({ auth: true, svc: false, anon: false, public_acl: false });
  });

  it("a staff member of the product's shop can create variants; the level trigger still runs", async () => {
    const r = await create(U_A, [
      variant({ id: ID(3901), size: "s1", quantity: 4 }),
      variant({ id: ID(3902), size: "s2", quantity: 6 }),
    ]);
    expect(r, JSON.stringify(r)).toEqual({ n: 2 });
    expect(await variantQty(db, ID(3901))).toBe(4);
    expect(await variantQty(db, ID(3902))).toBe(6);
    // trg_variants_to_levels (SECURITY DEFINER) put the stock in the product's room
    expect(await levelQty(db, ID(3901))).toBe(4);
    expect(await levelQty(db, ID(3902))).toBe(6);
  });

  it("a replay of an applied batch inserts nothing and never overwrites", async () => {
    await db.exec(`SELECT 1`); // keep admin context
    const s0 = await state(db);
    const r = await create(U_A, [
      variant({ id: ID(3901), size: "s1", quantity: 777, price: 1 }),
    ]);
    expect(r).toEqual({ n: 0 });
    expect(await state(db)).toEqual(s0);
  });

  it("a variant without an id gets one; an empty batch is a no-op", async () => {
    const r = await create(U_A, [variant({ size: "noid" })]);
    expect(r).toEqual({ n: 1 });
    expect(await create(U_A, [])).toEqual({ n: 0 });
  });

  it("another shop's product is refused (42501) and a valid row in the same batch is not kept", async () => {
    const s0 = await state(db);
    const r = await create(U_A, [
      variant({ id: ID(3910), size: "mine" }),
      variant({ id: ID(3911), product_id: P_B, size: "theirs" }),
    ]);
    expect(r.error, JSON.stringify(r)).toMatch(
      /^Not authorized for this product$/,
    );
    expect(await state(db)).toEqual(s0);
  });

  it("a non-member of the shop cannot create variants for it", async () => {
    const s0 = await state(db);
    const r = await create(U_B, [
      variant({ id: ID(3912), product_id: P_VAR, size: "intruder" }),
    ]);
    expect(r.error, JSON.stringify(r)).toMatch(
      /^Not authorized for this product$/,
    );
    expect(await state(db)).toEqual(s0);
  });

  it("shop B's own member can create variants for shop B's product", async () => {
    const r = await create(U_B, [
      variant({ id: ID(3913), product_id: P_B, size: "b-size" }),
    ]);
    expect(r, JSON.stringify(r)).toEqual({ n: 1 });
  });

  it("an id owned by another shop's variant is a permanent sync_conflict, and nothing is written", async () => {
    const s0 = await state(db);
    const r = await create(U_A, [
      variant({ id: ID(3914), size: "new-ok" }),
      variant({ id: V_B, size: "stolen-id" }),
    ]);
    expect(r.error, JSON.stringify(r)).toMatch(
      /^Sync conflict: a variant id is already used by another product or shop/,
    );
    expect(await state(db)).toEqual(s0);
  });

  it("a duplicate (product, size) takes the whole batch down", async () => {
    const s0 = await state(db);
    const r = await create(U_A, [
      variant({ id: ID(3915), size: "fresh" }),
      variant({ id: ID(3916), size: "70Ah" }),
    ]);
    expect(r.error, JSON.stringify(r)).toMatch(/duplicate key|unique/i);
    expect(await state(db)).toEqual(s0);
  });

  it("a variant without a product_id still fails on NOT NULL (as before), with a valid row before it not kept", async () => {
    const s0 = await state(db);
    const r = await create(U_A, [
      variant({ id: ID(3918), size: "ok-first" }),
      variant({ id: ID(3919), size: "orphan", product_id: null }),
    ]);
    expect(r.error, JSON.stringify(r)).toMatch(
      /null value in column "product_id"/i,
    );
    expect(await state(db)).toEqual(s0);
  });

  it("anonymous callers are stopped at the privilege check", async () => {
    const s0 = await state(db);
    const r = await create(null, [variant({ id: ID(3917), size: "anon" })]);
    expect(r.error, JSON.stringify(r)).toMatch(
      /permission denied for function create_product_variants/i,
    );
    expect(await state(db)).toEqual(s0);
  });

  it("malformed input is refused with 22023 and writes nothing", async () => {
    const s0 = await state(db);
    for (const bad of [{ a: 1 }, "x", null]) {
      const r = await create(U_A, bad);
      expect(r.error, JSON.stringify(bad)).toMatch(
        /must be a JSON array|permission/i,
      );
    }
    expect(await state(db)).toEqual(s0);
  });
});

describe("after the migration: the other writers are unaffected (record_sale / void_sale on a variant)", () => {
  const SALE = ID(3950);
  it("record_sale (SECURITY DEFINER) still decrements the variant and its room level, and writes the ledger", async () => {
    const q0 = await variantQty(db, V1);
    const l0 = await levelQty(db, V1);
    const ledger0 = await num(
      db,
      "SELECT count(*) AS n FROM public.inventory_movements",
    );
    await db.asUser(U_A);
    let err: string | null = null;
    try {
      await db.query("SELECT public.record_sale($1::jsonb, $2::jsonb)", [
        JSON.stringify({
          id: SALE,
          shop_id: SHOP_A,
          total_amount: 100,
          amount_paid: 100,
          payment_method: "cash",
        }),
        JSON.stringify([
          {
            product_id: P_VAR,
            variant_id: V1,
            room_id: R_FRONT,
            quantity: 2,
            unit_price: 50,
          },
        ]),
      ]);
    } catch (e) {
      err = (e as Error).message;
      await db.exec("ROLLBACK").catch(() => undefined);
    } finally {
      await db.asAdmin();
    }
    expect(err).toBeNull();
    expect(await variantQty(db, V1)).toBe(q0 - 2);
    expect(await levelQty(db, V1)).toBe(l0 - 2);
    expect(
      await num(db, "SELECT count(*) AS n FROM public.inventory_movements"),
    ).toBe(ledger0 + 1);
  });

  it("void_sale (SECURITY DEFINER, owner only) restores the variant and its level", async () => {
    const q0 = await variantQty(db, V1);
    const l0 = await levelQty(db, V1);
    const err = await asTry(
      db,
      U_C,
      `SELECT public.void_sale('${SALE}', '${SHOP_A}')`,
    );
    expect(err).toBeNull();
    expect(await variantQty(db, V1)).toBe(q0 + 2);
    expect(await levelQty(db, V1)).toBe(l0 + 2);
  });
});

// ─── 3b. Hard-deleting a parent product still removes its variants ────────────

describe("after the migration: deleting a parent product still cascades to its variants", () => {
  const PX = ID(3960);
  const PY = ID(3970);

  async function seedProductWithVariants(pid: string, ids: string[]) {
    await db.asAdmin();
    await db.exec(
      `INSERT INTO public.products (id, shop_id, room_id, name, quantity) VALUES ('${pid}', '${SHOP_A}', '${R_FRONT}', 'Cascade ${pid.slice(-4)}', 0)`,
    );
    await db.asUser(U_A);
    await db.query("SELECT public.create_product_variants($1::jsonb) AS n", [
      JSON.stringify(
        ids.map((id, i) => ({
          id,
          product_id: pid,
          size: `c${i}`,
          price: 0,
          quantity: 3 + i,
          min_stock: 0,
        })),
      ),
    ]);
    await db.asAdmin();
  }
  const variantsOf = (pid: string) =>
    num(
      db,
      `SELECT count(*) AS n FROM public.product_variants WHERE product_id = '${pid}'`,
    );
  const levelsOf = (pid: string) =>
    num(
      db,
      `SELECT count(*) AS n FROM public.inventory_levels WHERE product_id = '${pid}'`,
    );

  it("manage_product DELETE (the app's hard delete, owner only) removes the product, its variants and their levels", async () => {
    await seedProductWithVariants(PX, [ID(3961), ID(3962)]);
    expect(await variantsOf(PX)).toBe(2);
    expect(await levelsOf(PX)).toBeGreaterThan(0);
    const other = await variantQty(db, V1);

    const err = await asTry(
      db,
      U_C,
      `SELECT public.manage_product('DELETE', '{"id":"${PX}","shop_id":"${SHOP_A}"}'::jsonb)`,
    );
    expect(err, String(err)).toBeNull();
    expect(
      await num(
        db,
        `SELECT count(*) AS n FROM public.products WHERE id = '${PX}'`,
      ),
    ).toBe(0);
    expect(await variantsOf(PX)).toBe(0); // the cascade ran although authenticated cannot DELETE variants
    expect(await levelsOf(PX)).toBe(0);
    expect(await variantQty(db, V1)).toBe(other); // an unrelated product's variants are untouched
  });

  it("staff cannot hard-delete (owner only), and a refused delete leaves the variants alone", async () => {
    await seedProductWithVariants(PY, [ID(3971)]);
    const err = await asTry(
      db,
      U_A,
      `SELECT public.manage_product('DELETE', '{"id":"${PY}","shop_id":"${SHOP_A}"}'::jsonb)`,
    );
    expect(err).toMatch(/Only owners can delete products/);
    expect(await variantsOf(PY)).toBe(1);
  });

  it("the cascade is independent of the caller's privileges: a role with DELETE on products but none on product_variants still cascades", async () => {
    const PZ = ID(3980);
    await seedProductWithVariants(PZ, [ID(3981), ID(3982)]);
    await db.asAdmin();
    await db.exec(
      `CREATE ROLE cascade_probe NOLOGIN;
       GRANT USAGE ON SCHEMA public TO cascade_probe;
       GRANT SELECT, DELETE ON public.products TO cascade_probe;
       GRANT SELECT ON public.product_variants TO cascade_probe;`,
    );
    expect(await priv(db, "cascade_probe", "DELETE")).toBe(false);
    await db.exec("SET ROLE cascade_probe");
    const direct = await db.tryExec(
      `DELETE FROM public.product_variants WHERE product_id = '${PZ}'`,
    );
    const parent = await db.tryExec(
      `DELETE FROM public.products WHERE id = '${PZ}'`,
    );
    await db.asAdmin();
    expect(direct).toMatch(/permission denied for table product_variants/i);
    expect(parent, String(parent)).toBeNull();
    expect(await variantsOf(PZ)).toBe(0);
  });
});

// ─── 4. The migration file itself ─────────────────────────────────────────────

describe("the migration file", () => {
  const sql = () => readMigration(MIGRATION).sql;

  /** Everything the migration must NOT touch, as one comparable value. */
  async function others(d: TestDb) {
    await d.asAdmin();
    return JSON.stringify({
      functions: await d.query(
        `SELECT p.oid::regprocedure::text AS sig, md5(p.prosrc) AS body, p.prosecdef, p.proconfig::text AS cfg, p.proacl::text AS acl
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'public' AND p.proname <> 'create_product_variants' ORDER BY 1`,
      ),
      tables: await d.query(
        `SELECT c.relname, c.relacl::text AS acl, c.relrowsecurity AS rls FROM pg_class c
          WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND c.relname <> 'product_variants' ORDER BY 1`,
      ),
      policies: await d.query(
        "SELECT tablename, policyname, cmd, qual, with_check FROM pg_policies ORDER BY 1, 2",
      ),
      triggers: await d.query(
        "SELECT tgname, tgrelid::regclass::text AS tbl FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1, 2",
      ),
    });
  }

  it("changes only product_variants grants and create_product_variants: nothing else moves", async () => {
    const fresh = await build(false);
    const o0 = await others(fresh);
    await fresh.exec(sql());
    expect(await others(fresh)).toBe(o0);
    await fresh.close();
  });

  it("sets a 5s lock_timeout inside the transaction (as 20261120000000) before any DDL, and it does not leak into the session", async () => {
    const NL = String.fromCharCode(10);
    const text = sql().replace(/\r\n/g, "\n");
    const begin = text.indexOf("\nBEGIN;");
    const lock = text.indexOf("SET LOCAL lock_timeout = '5s';");
    expect(begin).toBeGreaterThan(-1);
    expect(lock).toBeGreaterThan(begin);
    // statements, not the header comment: match at the start of a line
    expect(lock).toBeLessThan(text.indexOf(NL + "CREATE OR REPLACE FUNCTION"));
    expect(lock).toBeLessThan(text.indexOf(NL + "REVOKE INSERT"));
    const fresh = await build(false);
    const before = await fresh.one<{ lock_timeout: string }>(
      "SHOW lock_timeout",
    );
    await fresh.exec(sql());
    expect(
      await fresh.one<{ lock_timeout: string }>("SHOW lock_timeout"),
    ).toEqual(before); // SET LOCAL reverted at COMMIT
    await fresh.close();
  });

  it("is safe to run twice (the second run changes nothing)", async () => {
    const fresh = await build(true);
    const a = JSON.stringify([
      await fresh.query(
        `SELECT md5(prosrc) AS h, proacl::text AS acl FROM pg_proc WHERE oid = '${SIG}'::regprocedure`,
      ),
      await fresh.query(
        "SELECT relacl::text AS acl FROM pg_class WHERE relname = 'product_variants'",
      ),
    ]);
    await fresh.exec(sql());
    const b = JSON.stringify([
      await fresh.query(
        `SELECT md5(prosrc) AS h, proacl::text AS acl FROM pg_proc WHERE oid = '${SIG}'::regprocedure`,
      ),
      await fresh.query(
        "SELECT relacl::text AS acl FROM pg_class WHERE relname = 'product_variants'",
      ),
    ]);
    expect(b).toBe(a);
    await fresh.close();
  });

  it("is atomic: a failure just before COMMIT leaves the function INVOKER and the grants intact", async () => {
    const fresh = await build(false);
    const err = await fresh.tryExec(withInjectedFailureBeforeCommit(sql()));
    expect(err).toMatch(/division by zero/i);
    expect(await priv(fresh, "authenticated", "UPDATE")).toBe(true);
    expect(
      (
        await fresh.one<{ d: boolean }>(
          `SELECT prosecdef AS d FROM pg_proc WHERE oid = '${SIG}'::regprocedure`,
        )
      ).d,
    ).toBe(false);
    await fresh.close();
  });

  it("refuses to run (changing nothing) when create_product_variants is missing", async () => {
    const fresh = await build(false);
    await fresh.exec(`DROP FUNCTION ${SIG}`);
    const err = await fresh.tryExec(sql());
    expect(err).toMatch(
      /expected exactly one public\.create_product_variants, found 0/,
    );
    expect(await priv(fresh, "authenticated", "INSERT")).toBe(true);
    await fresh.close();
  });

  it("refuses to run (changing nothing) when create_product_variants is not the 20261113170000 definition", async () => {
    const fresh = await build(false);
    await fresh.exec(
      `CREATE OR REPLACE FUNCTION ${SIG.replace("(jsonb)", "(p_variants jsonb)")} RETURNS integer LANGUAGE sql SECURITY INVOKER AS $$ SELECT 0 $$`,
    );
    const err = await fresh.tryExec(sql());
    expect(err).toMatch(/is not the 20261113170000 definition/);
    expect(await priv(fresh, "authenticated", "UPDATE")).toBe(true);
    await fresh.close();
  });

  it("refuses to run when product_variants does not exist", async () => {
    const fresh = await build(false);
    await fresh.exec("DROP TABLE public.product_variants CASCADE");
    expect(await fresh.tryExec(sql())).toMatch(
      /public\.product_variants does not exist/,
    );
    await fresh.close();
  });
});
