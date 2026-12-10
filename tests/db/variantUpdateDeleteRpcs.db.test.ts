/**
 * 20261123115000_variant_update_delete_rpcs.sql
 *
 * update_product_variant / delete_product_variant replace the two direct client
 * writes on public.product_variants (useUpdateVariant, useDeleteVariant) so that
 * 20261123120000 can revoke direct writes. Stock is never written by these
 * functions: a quantity change goes through record_inventory_movement (ledger).
 * Roles: owner and staff may change size, SKU and minimum stock; only an owner
 * may change a price or delete a size; a platform admin (profiles.is_admin) is an
 * owner of every shop, as in manage_product. Staff may create sizes only at the
 * product's own price (create_product_variants). Both RPCs are online-only.
 *
 * The database is built in the DEPLOYED shape: the real policies of 041, the
 * real immutability trigger of the ledger (as amended by 20261028181500, which
 * lets ON DELETE SET NULL unlink a deleted variant), the real audit trigger of
 * 039, the real foreign-key actions on every table that references a variant,
 * and (for the main database) BOTH this migration and the lockdown applied, so
 * every authorized path is exercised with direct writes already revoked.
 *
 * Limits: PGlite has ONE connection (no real concurrency) on PostgreSQL 16.4;
 * the function owner here is a superuser, where production's postgres has
 * BYPASSRLS but is not one. Production grants / owners still need a read-only
 * check before deploy.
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
  SHOP_B,
  R_FRONT,
  P,
  P_B,
  P_VAR,
  V1,
  SI_VAR,
  C_A,
} from "./harness";

const RPC_MIGRATION = "20261123115000_variant_update_delete_rpcs.sql";
const LOCKDOWN_MIGRATION =
  "20261123120000_revoke_direct_product_variant_writes.sql";
const UPD = "public.update_product_variant(uuid,jsonb)";
const DEL = "public.delete_product_variant(uuid)";

const U_C = ID(3); // owner of shop A
const U_X = ID(5); // member of no shop
const U_ADM = ID(6); // platform admin (profiles.is_admin), member of no shop
const V_B = ID(3800); // an existing variant of SHOP B's product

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

/** Tables the migration requires, with the REAL foreign-key actions on product_variants. */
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
-- 037: stock_movements.variant_id is ON DELETE SET NULL (the shared baseline says CASCADE)
ALTER TABLE public.stock_movements DROP CONSTRAINT stock_movements_variant_id_fkey;
ALTER TABLE public.stock_movements ADD CONSTRAINT stock_movements_variant_id_fkey
  FOREIGN KEY (variant_id) REFERENCES public.product_variants(id) ON DELETE SET NULL;
`;

async function build(opts: {
  lockdown: boolean;
  rpcs?: boolean;
  profilesOpen?: boolean;
}): Promise<TestDb> {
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
     INSERT INTO auth.users VALUES ('${U_C}'), ('${U_X}'), ('${U_ADM}');
     INSERT INTO public.shop_members VALUES ('${SHOP_A}', '${U_C}', 'owner');
     CREATE TABLE public.profiles (id uuid PRIMARY KEY, is_admin boolean DEFAULT false);
     INSERT INTO public.profiles VALUES ('${U_A}', false), ('${U_B}', false), ('${U_C}', false), ('${U_X}', false), ('${U_ADM}', true);
     -- staff may create sizes only at the product's own price
     UPDATE public.products SET price = 10 WHERE id = '${P_VAR}';
     CREATE TABLE public.shop_notifications (shop_id uuid, title text, message text);`,
  );
  await d.exec(REFERENCING_TABLES);
  // The state 20261112120000 leaves behind: nobody but the owner role (and
  // service_role) can UPDATE profiles. The migrations under test refuse to run
  // without it, because admins are treated as owners of every shop.
  if (!opts.profilesOpen)
    await d.exec(
      "REVOKE UPDATE ON public.profiles FROM PUBLIC, anon, authenticated",
    );
  // Real ledger immutability trigger, as amended by 20261028181500 (allows FK SET NULL).
  await d.exec(
    extractFn(
      "20261028181500_hard_delete_products_and_low_stock_fix.sql",
      "CREATE OR REPLACE FUNCTION public.prevent_inventory_movement_mutation()",
      "$$ LANGUAGE plpgsql SECURITY DEFINER;",
    ),
  );
  await d.exec(
    `CREATE TRIGGER trg_prevent_inventory_movement_mutation
       BEFORE UPDATE OR DELETE ON public.inventory_movements
       FOR EACH ROW EXECUTE FUNCTION public.prevent_inventory_movement_mutation();`,
  );
  // Real audit trigger for variant updates / deletes (039).
  await d.exec(
    extractFn(
      "039_audit_update_delete.sql",
      "CREATE OR REPLACE FUNCTION public.audit_variant_change()",
      "$$ LANGUAGE plpgsql SECURITY DEFINER;",
    ),
  );
  await d.exec(
    `CREATE TRIGGER on_variant_change AFTER UPDATE OR DELETE ON public.product_variants
       FOR EACH ROW EXECUTE PROCEDURE public.audit_variant_change();`,
  );
  if (opts.rpcs !== false) await d.exec(readMigration(RPC_MIGRATION).sql);
  if (opts.lockdown) await d.exec(readMigration(LOCKDOWN_MIGRATION).sql);
  return d;
}

let db: TestDb; // RPC migration + lockdown applied
beforeAll(async () => {
  db = await build({ lockdown: true });
});
afterAll(async () => db?.close());

interface Failure {
  code?: string;
  message: string;
}
type Out<T> = { value?: T; error?: Failure };

async function rpc<T = unknown>(
  d: TestDb,
  user: string | null,
  sql: string,
  params: unknown[] = [],
): Promise<Out<T>> {
  await d.asUser(user);
  try {
    const rows = await d.query<{ r: T }>(sql, params);
    return { value: rows[0]?.r };
  } catch (e) {
    await d.exec("ROLLBACK").catch(() => undefined);
    const err = e as { code?: string; message: string };
    return { error: { code: err.code, message: err.message } };
  } finally {
    await d.asAdmin();
  }
}
const update = (
  user: string | null,
  id: string | null,
  changes: unknown,
  d = db,
) =>
  rpc<Record<string, unknown>>(
    d,
    user,
    "SELECT public.update_product_variant($1::uuid, $2::jsonb) AS r",
    [id, JSON.stringify(changes)],
  );
const del = (user: string | null, id: string | null, d = db) =>
  rpc<boolean>(d, user, "SELECT public.delete_product_variant($1::uuid) AS r", [
    id,
  ]);
const create = (user: string, variants: unknown[], d = db) =>
  rpc<number>(
    d,
    user,
    "SELECT public.create_product_variants($1::jsonb) AS r",
    [JSON.stringify(variants)],
  );
const movement = (user: string, m: Record<string, unknown>, d = db) =>
  rpc<string>(
    d,
    user,
    "SELECT public.record_inventory_movement($1::jsonb) AS r",
    [JSON.stringify(m)],
  );

const num = async (d: TestDb, sql: string) =>
  Number((await d.one<{ n: number }>(sql)).n);
const one = <T>(sql: string, d = db) => d.one<T>(sql);

/** Everything a refused call must leave untouched, as one comparable value. */
async function state(d = db) {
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
      "SELECT id, variant_id FROM public.sale_items ORDER BY id",
    ),
    stockMovements: await j(
      "SELECT count(*)::int AS n FROM public.stock_movements",
    ),
    ledger: await j(
      "SELECT count(*)::int AS n FROM public.inventory_movements",
    ),
    audit: await j("SELECT count(*)::int AS n FROM public.audit_logs"),
  };
}

const variantRow = (id: string) =>
  one<{
    size: string;
    sku: string | null;
    price: string;
    quantity: number;
    min_stock: number;
  }>(
    `SELECT size, sku, price::text, quantity, min_stock FROM public.product_variants WHERE id = '${id}'`,
  );
const exists = async (id: string) =>
  (await num(
    db,
    `SELECT count(*) AS n FROM public.product_variants WHERE id = '${id}'`,
  )) === 1;
const levelSum = (id: string) =>
  num(
    db,
    `SELECT COALESCE(sum(quantity), 0) AS n FROM public.inventory_levels WHERE variant_id = '${id}'`,
  );

/** In `d`: a size of P_VAR that has a ledger row (stock added, then taken out), left at zero stock. */
async function create_in(d: TestDb, id: string): Promise<void> {
  const c = await create(
    U_A,
    [
      {
        id,
        product_id: P_VAR,
        size: `L${id.slice(-4)}`,
        price: 10,
        quantity: 2,
        min_stock: 0,
      },
    ],
    d,
  );
  expect(c.error, JSON.stringify(c)).toBeUndefined();
  const m = await movement(
    U_A,
    {
      id: ID(9100 + (Number(id.slice(-4)) % 700)),
      shop_id: SHOP_A,
      product_id: P_VAR,
      variant_id: id,
      movement_type: "ADJUSTMENT_OUT",
      quantity: 2,
      idempotency_key: `adj_${id}`,
    },
    d,
  );
  expect(m.error, JSON.stringify(m)).toBeUndefined();
}

let seq = 4100;
/** A fresh variant of P_VAR (shop A) with `qty` units, created the authorized way. */
async function freshVariant(qty = 0, size?: string): Promise<string> {
  const id = ID(seq++);
  const r = await create(U_A, [
    {
      id,
      product_id: P_VAR,
      size: size ?? `t${id.slice(-4)}`,
      sku: null,
      price: 10,
      quantity: qty,
      min_stock: 1,
    },
  ]);
  expect(r.error, JSON.stringify(r)).toBeUndefined();
  return id;
}

// ─── privileges and settings ──────────────────────────────────────────────────

describe("function settings and privileges", () => {
  for (const [sig, ret] of [
    [UPD, "jsonb"],
    [DEL, "boolean"],
  ] as const) {
    it(`${sig}: SECURITY DEFINER, fixed search_path, returns ${ret}`, async () => {
      expect(
        await one(`SELECT p.prosecdef AS definer, p.proconfig AS config, pg_get_function_result(p.oid) AS ret
                     FROM pg_proc p WHERE p.oid = '${sig}'::regprocedure`),
      ).toEqual({
        definer: true,
        config: ["search_path=public, pg_temp"],
        ret,
      });
    });

    it(`${sig}: EXECUTE for authenticated only (not PUBLIC, anon or service_role)`, async () => {
      expect(
        await one(
          `SELECT has_function_privilege('authenticated', '${sig}', 'EXECUTE') AS auth,
                  has_function_privilege('service_role',  '${sig}', 'EXECUTE') AS svc,
                  has_function_privilege('anon',          '${sig}', 'EXECUTE') AS anon,
                  EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = '${sig}'::regprocedure AND a.grantee = 0) AS public_acl`,
        ),
      ).toEqual({ auth: true, svc: false, anon: false, public_acl: false });
    });
  }

  it("anonymous callers are stopped at the privilege check and nothing changes", async () => {
    const s0 = await state();
    expect((await update(null, V1, { price: 1 })).error?.message).toMatch(
      /permission denied for function update_product_variant/i,
    );
    expect((await del(null, V1)).error?.message).toMatch(
      /permission denied for function delete_product_variant/i,
    );
    expect(await state()).toEqual(s0);
  });

  it("the lockdown is in force: direct writes are refused, so these RPCs are the only path", async () => {
    await db.asUser(U_A);
    const err = await db.tryExec(
      `UPDATE public.product_variants SET price = 1 WHERE id = '${V1}'`,
    );
    await db.asAdmin();
    expect(err).toMatch(/permission denied for table product_variants/i);
  });
});

// ─── update_product_variant ───────────────────────────────────────────────────

describe("update_product_variant: authorized workflows", () => {
  it("staff can change size, SKU and min_stock; price, quantity and stock rows are untouched", async () => {
    const id = await freshVariant(7);
    const s0 = await state();
    const r = await update(U_A, id, {
      size: "  XL  ",
      sku: " SKU-9 ",
      min_stock: 3,
    });
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    expect(r.value).toMatchObject({
      id,
      size: "XL",
      sku: "SKU-9",
      min_stock: 3,
      quantity: 7,
    });
    expect(Number(r.value!.price)).toBe(10);
    expect(await variantRow(id)).toMatchObject({
      size: "XL",
      sku: "SKU-9",
      price: "10.00",
      quantity: 7,
      min_stock: 3,
    });
    const s1 = await state();
    expect(s1.levels).toBe(s0.levels); // no silent inventory_levels write
    expect(s1.ledger).toBe(s0.ledger);
    expect(s1.stockMovements).toBe(s0.stockMovements);
  });

  it("an owner can change every detail including the price (rounded to 2 decimals)", async () => {
    const id = await freshVariant(7);
    const r = await update(U_C, id, {
      size: "  XXL  ",
      sku: " SKU-9 ",
      price: 123.456,
      min_stock: 3,
    });
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    expect(await variantRow(id)).toMatchObject({
      size: "XXL",
      sku: "SKU-9",
      price: "123.46",
      quantity: 7,
      min_stock: 3,
    });
  });

  it("an owner can update too, and a partial change touches only that column", async () => {
    const id = await freshVariant(2, "partial");
    const before = await variantRow(id);
    const r = await update(U_C, id, { price: 55 });
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    expect(await variantRow(id)).toEqual({ ...before, price: "55.00" });
  });

  it("sku: null and an empty string both clear it", async () => {
    const id = await freshVariant(0);
    await update(U_A, id, { sku: "ABC" });
    expect((await update(U_A, id, { sku: null })).error).toBeUndefined();
    expect((await variantRow(id)).sku).toBeNull();
    await update(U_A, id, { sku: "ABC" });
    expect((await update(U_A, id, { sku: "   " })).error).toBeUndefined();
    expect((await variantRow(id)).sku).toBeNull();
  });

  it("replaying the same change is a no-op (idempotent) and the structural change is audited once, as the caller", async () => {
    const id = await freshVariant(0, "audit-me");
    const a0 = await num(
      db,
      `SELECT count(*) AS n FROM public.audit_logs WHERE entity_id = '${id}'`,
    );
    expect((await update(U_C, id, { price: 77 })).error).toBeUndefined();
    expect((await update(U_C, id, { price: 77 })).error).toBeUndefined();
    const rows = await db.query<{ event_type: string; user_id: string }>(
      `SELECT event_type, user_id FROM public.audit_logs WHERE entity_id = '${id}' ORDER BY created_at`,
    );
    expect(rows.length - a0).toBe(1);
    expect(rows[rows.length - 1]).toEqual({
      event_type: "VARIANT_UPDATED",
      user_id: U_C,
    });
  });
});

describe("update_product_variant: input is validated and unsafe fields are refused", () => {
  const refused: Array<[string, unknown]> = [
    ["quantity", { quantity: 999 }],
    ["product_id (re-parent)", { product_id: P }],
    ["id", { id: ID(1) }],
    ["shop_id", { shop_id: SHOP_B }],
    ["user_id", { user_id: U_A }],
    ["created_at", { created_at: "2020-01-01" }],
    ["an unknown field", { evil: 1 }],
    ["a safe field next to a forbidden one", { price: 1, quantity: 9 }],
  ];
  for (const [label, changes] of refused) {
    it(`refuses ${label} with 22023 and changes nothing`, async () => {
      const s0 = await state();
      const r = await update(U_A, V1, changes);
      expect(r.error?.code, JSON.stringify(r)).toBe("22023");
      expect(r.error?.message).toMatch(/^Invalid change: /);
      expect(await state()).toEqual(s0);
    });
  }

  const malformed: Array<[string, unknown]> = [
    ["an empty object", {}],
    ["a JSON array", [1]],
    ["a JSON string", "x"],
    ["JSON null", null],
  ];
  for (const [label, changes] of malformed) {
    it(`refuses ${label} as p_changes`, async () => {
      const s0 = await state();
      const r = await update(U_A, V1, changes);
      expect(r.error?.code, JSON.stringify(r)).toBe("22023");
      expect(await state()).toEqual(s0);
    });
  }

  const bad: Array<[string, Record<string, unknown>, RegExp]> = [
    ["an empty size", { size: "   " }, /^Invalid size/],
    ["a 101-character size", { size: "x".repeat(101) }, /^Invalid size/],
    ["a numeric size", { size: 5 }, /^Invalid size/],
    ["a negative price", { price: -1 }, /^Invalid price/],
    ["a string price", { price: "10" }, /^Invalid price/],
    ["an overflowing price", { price: 1e10 }, /^Invalid price/],
    ["a negative min_stock", { min_stock: -1 }, /^Invalid minimum stock/],
    ["a fractional min_stock", { min_stock: 1.5 }, /^Invalid minimum stock/],
    ["a string min_stock", { min_stock: "3" }, /^Invalid minimum stock/],
    ["a 101-character SKU", { sku: "x".repeat(101) }, /^Invalid SKU/],
    ["a numeric SKU", { sku: 12 }, /^Invalid SKU/],
  ];
  for (const [label, changes, re] of bad) {
    it(`refuses ${label} and writes nothing (valid fields in the same call are not kept)`, async () => {
      const s0 = await state();
      const r = await update(U_A, V1, {
        ...changes,
        ...(changes.price === undefined ? { price: 5 } : {}),
      });
      expect(r.error?.code, JSON.stringify(r)).toBe("22023");
      expect(r.error?.message).toMatch(re);
      expect(await state()).toEqual(s0);
    });
  }

  it("a duplicate size under the same product is refused (23505, readable) and nothing changes", async () => {
    const a = await freshVariant(0, "dup-a");
    await freshVariant(0, "dup-b");
    const s0 = await state();
    const r = await update(U_A, a, { size: "dup-b", min_stock: 9 });
    expect(r.error?.code, JSON.stringify(r)).toBe("23505");
    expect(r.error?.message).toBe(
      "Invalid size: another size of this product already uses that name",
    );
    expect(await state()).toEqual(s0);
  });

  it("renaming a size to its own current name is fine", async () => {
    const a = await freshVariant(0, "same-name");
    expect((await update(U_A, a, { size: "same-name" })).error).toBeUndefined();
  });
});

describe("update_product_variant: only an owner may change a price", () => {
  it("a staff price change is refused (42501) and NOTHING in the call is applied, other fields included", async () => {
    const id = await freshVariant(3, "price-guard");
    const s0 = await state();
    const r = await update(U_A, id, {
      size: "renamed-by-staff",
      min_stock: 8,
      price: 11,
    });
    expect(r.error).toEqual({
      code: "42501",
      message: "Only owners can change prices",
    });
    expect(await state()).toEqual(s0);
    expect(await variantRow(id)).toMatchObject({
      size: "price-guard",
      min_stock: 1,
      price: "10.00",
    });
  });

  it("a staff price change alone is refused, in both directions (higher and lower, including 0)", async () => {
    const id = await freshVariant(0);
    const s0 = await state();
    for (const price of [11, 9.99, 0, 10.01]) {
      const r = await update(U_A, id, { price });
      expect(r.error, String(price)).toEqual({
        code: "42501",
        message: "Only owners can change prices",
      });
    }
    expect(await state()).toEqual(s0);
  });

  it("re-sending the CURRENT price is not a change: staff can save the whole form", async () => {
    const id = await freshVariant(0);
    const r = await update(U_A, id, {
      size: "whole-form",
      sku: "S-1",
      price: 10,
      min_stock: 4,
    });
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    expect(await variantRow(id)).toMatchObject({
      size: "whole-form",
      sku: "S-1",
      price: "10.00",
      min_stock: 4,
    });
  });

  it("the comparison is on the stored 2-decimal value (10.001 rounds to the current 10.00)", async () => {
    const id = await freshVariant(0);
    expect((await update(U_A, id, { price: 10.001 })).error).toBeUndefined();
    expect((await update(U_A, id, { price: 10.006 })).error?.message).toBe(
      "Only owners can change prices",
    );
  });

  it("an owner changes the price and it is audited under the owner", async () => {
    const id = await freshVariant(0);
    expect((await update(U_C, id, { price: 25 })).error).toBeUndefined();
    expect((await variantRow(id)).price).toBe("25.00");
    const audit = await one<{ user_id: string }>(
      `SELECT user_id FROM public.audit_logs WHERE entity_id = '${id}' AND event_type = 'VARIANT_UPDATED' ORDER BY created_at DESC LIMIT 1`,
    );
    expect(audit.user_id).toBe(U_C);
  });

  it("an owner of ANOTHER shop cannot change this shop's price (membership is checked first)", async () => {
    const id = await freshVariant(0);
    const s0 = await state();
    expect((await update(U_B, id, { price: 99 })).error).toEqual({
      code: "42501",
      message: "Variant does not belong to this shop",
    });
    expect(await state()).toEqual(s0);
  });

  it("a non-member attempting a price change learns nothing about roles: same not-in-shop error", async () => {
    const id = await freshVariant(0);
    expect((await update(U_X, id, { price: 99 })).error?.message).toBe(
      "Variant does not belong to this shop",
    );
  });

  it("an owner of shop A is still only a STAFF member of nothing else: a shop-B-only owner is no owner here", async () => {
    // U_B owns shop B only; the price rule looks at the variant's own shop.
    const s0 = await state();
    expect((await update(U_B, V1, { price: 1 })).error?.message).toBe(
      "Variant does not belong to this shop",
    );
    expect(await state()).toEqual(s0);
  });

  it("validation still comes first: a staff call with an invalid price gets 22023, not the permission error", async () => {
    expect((await update(U_A, V1, { price: -5 })).error?.code).toBe("22023");
  });
});

describe("update_product_variant: shop and caller scope", () => {
  it("a non-member is refused with the uniform 42501 message and nothing changes", async () => {
    const s0 = await state();
    const r = await update(U_X, V1, { price: 1 });
    expect(r.error).toEqual({
      code: "42501",
      message: "Variant does not belong to this shop",
    });
    expect(await state()).toEqual(s0);
  });

  it("another shop's owner cannot update this shop's variant, nor this shop's staff theirs", async () => {
    const s0 = await state();
    expect((await update(U_B, V1, { price: 1 })).error).toEqual({
      code: "42501",
      message: "Variant does not belong to this shop",
    });
    expect((await update(U_A, V_B, { price: 1 })).error).toEqual({
      code: "42501",
      message: "Variant does not belong to this shop",
    });
    expect(await state()).toEqual(s0);
  });

  it("a variant that does not exist gives the SAME error as a foreign one (no existence oracle)", async () => {
    const missing = await update(U_A, ID(4999), { price: 1 });
    const foreign = await update(U_A, V_B, { price: 1 });
    expect(missing.error).toEqual(foreign.error);
  });

  it("a null variant id is refused (22023)", async () => {
    expect((await update(U_A, null, { price: 1 })).error?.code).toBe("22023");
  });

  it("the shop is taken from the variant, never from the payload: shop_id in the payload is refused", async () => {
    expect(
      (await update(U_A, V_B, { shop_id: SHOP_A, price: 1 })).error?.code,
    ).toBe("22023");
  });
});

describe("adversarial inputs", () => {
  it("near-miss key names are refused, not silently ignored (case, whitespace, nesting)", async () => {
    const s0 = await state();
    for (const key of [
      "Size",
      "PRICE",
      "size ",
      " sku",
      "min-stock",
      "minStock",
      "quantity ",
      "Quantity",
      "price.value",
      "",
    ]) {
      const r = await update(U_C, V1, { [key]: 1 });
      expect(r.error?.code, JSON.stringify(key)).toBe("22023");
    }
    expect(await state()).toEqual(s0);
  });

  const wrongTypes: Array<[string, Record<string, unknown>, RegExp]> = [
    ["size as an object", { size: { a: 1 } }, /^Invalid size/],
    ["size as an array", { size: ["x"] }, /^Invalid size/],
    ["size as a boolean", { size: true }, /^Invalid size/],
    ["size as null", { size: null }, /^Invalid size/],
    ["sku as an object", { sku: {} }, /^Invalid SKU/],
    ["sku as a boolean", { sku: false }, /^Invalid SKU/],
    ["price as a boolean", { price: true }, /^Invalid price/],
    ["price as null", { price: null }, /^Invalid price/],
    ["price as an object", { price: { v: 1 } }, /^Invalid price/],
    ["min_stock as an array", { min_stock: [1] }, /^Invalid minimum stock/],
    ["min_stock as null", { min_stock: null }, /^Invalid minimum stock/],
    ["min_stock as a boolean", { min_stock: true }, /^Invalid minimum stock/],
  ];
  for (const [label, changes, re] of wrongTypes) {
    it(`refuses ${label} with a readable 22023 and changes nothing`, async () => {
      const s0 = await state();
      const r = await update(U_C, V1, changes);
      expect(r.error?.code, JSON.stringify(r)).toBe("22023");
      expect(r.error?.message).toMatch(re);
      expect(await state()).toEqual(s0);
    });
  }

  it("absurd numbers give a clean 22023, never a numeric-overflow crash", async () => {
    const s0 = await state();
    for (const changes of [
      { price: 1e308 },
      { price: 99999999999 },
      { min_stock: 2147483648 },
      { min_stock: 1e308 },
      { min_stock: -2147483649 },
    ]) {
      const r = await update(U_C, V1, changes);
      expect(r.error?.code, JSON.stringify(changes)).toBe("22023");
    }
    // JSON numbers that PostgreSQL parses but a JS number cannot hold
    const raw = await rpc(
      db,
      U_C,
      "SELECT public.update_product_variant($1::uuid, '{\"price\": 1e1000}'::jsonb) AS r",
      [V1],
    );
    expect(raw.error?.code).toBe("22023");
    const raw2 = await rpc(
      db,
      U_C,
      "SELECT public.update_product_variant($1::uuid, '{\"min_stock\": 1e400}'::jsonb) AS r",
      [V1],
    );
    expect(raw2.error?.code).toBe("22023");
    expect(await state()).toEqual(s0);
  });

  it("the largest valid values are accepted (price 9999999999.99, min_stock 2147483647)", async () => {
    const id = await freshVariant(0);
    const r = await update(U_C, id, {
      price: 9999999999.99,
      min_stock: 2147483647,
    });
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    expect(await variantRow(id)).toMatchObject({
      price: "9999999999.99",
      min_stock: 2147483647,
    });
  });

  it("hostile text is stored literally, never executed", async () => {
    const id = await freshVariant(0);
    const evil = `x'; DROP TABLE public.products; --`;
    expect(
      (
        await update(U_A, id, {
          size: evil,
          sku: `"); DELETE FROM public.product_variants; --`,
        })
      ).error,
    ).toBeUndefined();
    expect((await variantRow(id)).size).toBe(evil);
    expect(
      await num(
        db,
        "SELECT count(*) AS n FROM pg_tables WHERE tablename = 'products'",
      ),
    ).toBe(1);
    expect(
      await num(db, "SELECT count(*) AS n FROM public.product_variants"),
    ).toBeGreaterThan(2);
  });

  it("a payload with thousands of keys is refused promptly at the first non-allowed key", async () => {
    const big: Record<string, number> = {};
    for (let i = 0; i < 5000; i++) big[`k${i}`] = i;
    const r = await update(U_C, V1, big);
    expect(r.error?.code).toBe("22023");
  });

  it("a duplicate key in the raw JSON takes the last value (PostgreSQL jsonb), and that value is still validated", async () => {
    const r = await rpc(
      db,
      U_C,
      'SELECT public.update_product_variant($1::uuid, \'{"price": 5, "price": -1}\'::jsonb) AS r',
      [V1],
    );
    expect(r.error?.code).toBe("22023");
  });

  it("a sale of a size that was deleted fails cleanly and changes nothing", async () => {
    const id = await freshVariant(0, "gone-soon");
    expect((await del(U_C, id)).value).toBe(true);
    const s0 = await state();
    const sold = await rpc(
      db,
      U_A,
      "SELECT public.record_sale($1::jsonb, $2::jsonb) AS r",
      [
        JSON.stringify({
          id: ID(seq++),
          shop_id: SHOP_A,
          total_amount: 10,
          amount_paid: 10,
          payment_method: "cash",
        }),
        JSON.stringify([
          {
            product_id: P_VAR,
            variant_id: id,
            room_id: R_FRONT,
            quantity: 1,
            unit_price: 10,
          },
        ]),
      ],
    );
    expect(sold.error?.message).toMatch(/Variant .* not found/);
    expect(await state()).toEqual(s0);
  });

  it("after a delete the size name is free again for the same product", async () => {
    const id = await freshVariant(0, "reusable");
    expect((await del(U_C, id)).value).toBe(true);
    const again = await create(U_A, [
      {
        id: ID(seq++),
        product_id: P_VAR,
        size: "reusable",
        price: 10,
        quantity: 0,
        min_stock: 0,
      },
    ]);
    expect(again.error, JSON.stringify(again)).toBeUndefined();
  });

  it("deleting never touches another variant of the same product", async () => {
    const a = await freshVariant(2, "keep-me");
    const b = await freshVariant(0, "drop-me");
    expect((await del(U_C, b)).value).toBe(true);
    expect((await variantRow(a)).quantity).toBe(2);
    expect(await levelSum(a)).toBe(2);
  });
});

describe("platform admins are owners of every shop (as in manage_product)", () => {
  it("an admin who is a member of no shop can update details and change a price", async () => {
    const id = await freshVariant(0, "admin-edit");
    const r = await update(U_ADM, id, {
      size: "admin-renamed",
      price: 77,
      min_stock: 5,
    });
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    expect(await variantRow(id)).toMatchObject({
      size: "admin-renamed",
      price: "77.00",
      min_stock: 5,
    });
    const audit = await one<{ user_id: string }>(
      `SELECT user_id FROM public.audit_logs WHERE entity_id = '${id}' AND event_type = 'VARIANT_UPDATED' ORDER BY created_at DESC LIMIT 1`,
    );
    expect(audit.user_id).toBe(U_ADM); // the audit trail names the admin
  });

  it("an admin can delete a clean variant of any shop, including shop B's", async () => {
    const id = await freshVariant(0, "admin-delete");
    expect((await del(U_ADM, id)).value).toBe(true);
    expect(await exists(id)).toBe(false);
    // shop B's variant has stock, so the stock guard (not the role) is what stops it
    const r = await del(U_ADM, V_B);
    expect(r.error?.code).toBe("55000");
    expect(await exists(V_B)).toBe(true);
  });

  it("an admin is still bound by the stock and history guards", async () => {
    const withStock = await freshVariant(3, "admin-stock");
    expect((await del(U_ADM, withStock)).error?.code).toBe("55000");
    expect(await exists(withStock)).toBe(true);
  });

  it("the admin flag is read from the CALLER's profile, never from the payload", async () => {
    const s0 = await state();
    expect(
      (await update(U_X, V1, { is_admin: true, price: 1 })).error?.code,
    ).toBe("22023");
    expect((await update(U_X, V1, { price: 1 })).error).toEqual({
      code: "42501",
      message: "Variant does not belong to this shop",
    });
    expect((await del(U_X, V1)).value).toBe(false);
    expect(await state()).toEqual(s0);
  });

  it("a user whose is_admin is false gets no bypass (profile row present but false, and no profile row at all)", async () => {
    await db.asAdmin();
    await db.exec(
      `INSERT INTO auth.users VALUES ('${ID(7)}') ON CONFLICT DO NOTHING`,
    ); // no profiles row
    const s0 = await state();
    expect((await update(U_X, V1, { price: 1 })).error?.message).toBe(
      "Variant does not belong to this shop",
    );
    expect((await update(ID(7), V1, { price: 1 })).error?.message).toBe(
      "Variant does not belong to this shop",
    );
    expect((await del(ID(7), V1)).value).toBe(false);
    expect(await state()).toEqual(s0);
  });

  it("an admin still gets the same validation as everyone (a bad price is 22023)", async () => {
    expect((await update(U_ADM, V1, { price: -1 })).error?.code).toBe("22023");
  });

  it("an admin can create sizes for any shop's product at any price", async () => {
    const id = ID(seq++);
    const r = await create(U_ADM, [
      {
        id,
        product_id: P_B,
        size: "admin-created",
        price: 321,
        quantity: 0,
        min_stock: 0,
      },
    ]);
    expect(r, JSON.stringify(r)).toEqual({ value: 1 });
    expect((await variantRow(id)).price).toBe("321.00");
  });
});

describe("create_product_variants: prices are an owner decision (staff create at the product's price)", () => {
  const mk = (o: Record<string, unknown>) => ({
    id: ID(seq++),
    product_id: P_VAR,
    size: `p${seq}`,
    sku: null,
    quantity: 0,
    min_stock: 0,
    ...o,
  });

  it("staff can create a size at the product's own price", async () => {
    const v = mk({ price: 10 });
    expect((await create(U_A, [v])).error).toBeUndefined();
    expect((await variantRow(v.id)).price).toBe("10.00");
  });

  it("a staff size without a price takes the PRODUCT's price (it used to take 0)", async () => {
    const v = mk({});
    expect((await create(U_A, [v])).error).toBeUndefined();
    expect((await variantRow(v.id)).price).toBe("10.00");
  });

  for (const price of [0, 1, 9.99, 10.01, 999]) {
    it(`staff creating a size at ${price} (product price 10) is refused and NOTHING in the batch is saved`, async () => {
      const s0 = await state();
      const good = mk({ price: 10 });
      const r = await create(U_A, [good, mk({ price })]);
      expect(r.error, JSON.stringify(r)).toEqual({
        code: "42501",
        message:
          "Only owners can set a variant price different from the product price",
      });
      expect(await state()).toEqual(s0);
      expect(await exists(good.id)).toBe(false);
    });
  }

  it("an owner may create a size at any price, and an omitted price stays 0 for an owner (unchanged behaviour)", async () => {
    const a = mk({ price: 555 });
    const b = mk({});
    expect((await create(U_C, [a, b])).error).toBeUndefined();
    expect((await variantRow(a.id)).price).toBe("555.00");
    expect((await variantRow(b.id)).price).toBe("0.00");
  });

  it("a replay of an applied batch by staff is still an idempotent no-op even after the PRODUCT's price changed (queued offline, applied, then re-sent)", async () => {
    const v = mk({ price: 10 });
    expect((await create(U_A, [v])).error).toBeUndefined();
    await db.asAdmin();
    // since the batch was applied the owner re-priced the product and the size
    await db.exec(
      `UPDATE public.products SET price = 25 WHERE id = '${P_VAR}'`,
    );
    await db.exec(
      `UPDATE public.product_variants SET price = 99 WHERE id = '${v.id}'`,
    );
    const s0 = await state();
    expect(await create(U_A, [{ ...v, price: 10 }])).toEqual({ value: 0 }); // 10 differs from the product's 25 now: NOT re-checked
    expect(await state()).toEqual(s0);
    // ... but a NEW size at the old price is refused
    expect((await create(U_A, [mk({ price: 10 })])).error?.code).toBe("42501");
    await db.exec(
      `UPDATE public.products SET price = 10 WHERE id = '${P_VAR}'`,
    );
  });

  it("the product's price is the rule, so a product price change moves what staff may create", async () => {
    await db.asAdmin();
    await db.exec(
      `UPDATE public.products SET price = 25 WHERE id = '${P_VAR}'`,
    );
    const ok = mk({ price: 25 });
    expect((await create(U_A, [ok])).error).toBeUndefined();
    expect((await create(U_A, [mk({ price: 10 })])).error?.code).toBe("42501");
    await db.exec(
      `UPDATE public.products SET price = 10 WHERE id = '${P_VAR}'`,
    );
  });

  it("a batch spanning a shop where the caller is staff and one where they are owner applies the rule per product", async () => {
    await db.asAdmin();
    await db.exec(
      `INSERT INTO public.shop_members VALUES ('${SHOP_B}', '${U_A}', 'owner') ON CONFLICT DO NOTHING`,
    );
    const own = mk({ product_id: P_B, price: 4242 }); // owner of shop B: any price
    const bad = mk({ price: 4242 }); // staff in shop A: refused
    expect((await create(U_A, [own, bad])).error?.code).toBe("42501");
    expect((await create(U_A, [own])).error).toBeUndefined();
    await db.exec(
      `DELETE FROM public.shop_members WHERE shop_id = '${SHOP_B}' AND user_id = '${U_A}'`,
    );
  });

  it("the other creation rules are unchanged: another shop's product is still refused first", async () => {
    const r = await create(U_A, [mk({ product_id: P_B, price: 10 })]);
    expect(r.error).toEqual({
      code: "42501",
      message: "Not authorized for this product",
    });
  });
});

describe("the migrations refuse to run while any user could still promote themselves to admin", () => {
  it("the RPC migration refuses (changing nothing) while authenticated can UPDATE profiles", async () => {
    const fresh = await build({
      lockdown: false,
      rpcs: false,
      profilesOpen: true,
    });
    expect(await fresh.tryExec(readMigration(RPC_MIGRATION).sql)).toMatch(
      /can still UPDATE profiles\.is_admin/,
    );
    expect(
      await num(
        fresh,
        "SELECT count(*) AS n FROM pg_proc WHERE proname IN ('update_product_variant', 'delete_product_variant')",
      ),
    ).toBe(0);
    await fresh.close();
  });

  for (const role of ["anon", "authenticated"]) {
    it(`... and while only ${role} still holds a column-level UPDATE on is_admin`, async () => {
      const fresh = await build({ lockdown: false, rpcs: false });
      await fresh.exec(`GRANT UPDATE (is_admin) ON public.profiles TO ${role}`);
      expect(await fresh.tryExec(readMigration(RPC_MIGRATION).sql)).toMatch(
        /can still UPDATE profiles\.is_admin/,
      );
      await fresh.close();
    });
  }

  it("... and while PUBLIC holds it (an inherited grant counts)", async () => {
    const fresh = await build({ lockdown: false, rpcs: false });
    await fresh.exec("GRANT UPDATE ON public.profiles TO PUBLIC");
    expect(await fresh.tryExec(readMigration(RPC_MIGRATION).sql)).toMatch(
      /can still UPDATE profiles\.is_admin/,
    );
    await fresh.close();
  });

  it("the lockdown migration refuses too, and leaves direct writes and the old function in place", async () => {
    const fresh = await build({ lockdown: false });
    await fresh.exec("GRANT UPDATE ON public.profiles TO authenticated");
    expect(await fresh.tryExec(readMigration(LOCKDOWN_MIGRATION).sql)).toMatch(
      /profiles\.is_admin is missing or still updatable/,
    );
    expect(
      (
        await fresh.one<{ ok: boolean }>(
          `SELECT has_table_privilege('authenticated', 'public.product_variants', 'UPDATE') AS ok`,
        )
      ).ok,
    ).toBe(true);
    await fresh.close();
  });

  it("the RPC migration refuses while the ledger immutability trigger is the ORIGINAL one (it would block deleting a size that had stock)", async () => {
    const fresh = await build({ lockdown: false, rpcs: false });
    await fresh.exec(
      `CREATE OR REPLACE FUNCTION public.prevent_inventory_movement_mutation() RETURNS trigger AS $$
       BEGIN
         RAISE EXCEPTION 'inventory_movements is immutable and cannot be updated or deleted' USING ERRCODE = '42501';
       END;
       $$ LANGUAGE plpgsql SECURITY DEFINER;`,
    );
    expect(await fresh.tryExec(readMigration(RPC_MIGRATION).sql)).toMatch(
      /pre-20261028181500 version/,
    );
    expect(
      await num(
        fresh,
        "SELECT count(*) AS n FROM pg_proc WHERE proname IN ('update_product_variant', 'delete_product_variant')",
      ),
    ).toBe(0);
    await fresh.close();
  });

  it("... and that original trigger really does block the delete (so the precondition is not theoretical)", async () => {
    const fresh = await build({ lockdown: false });
    const id = ID(seq++);
    await fresh.exec(`SELECT 1`);
    await create_in(fresh, id);
    await fresh.exec(
      `CREATE OR REPLACE FUNCTION public.prevent_inventory_movement_mutation() RETURNS trigger AS $$
       BEGIN
         RAISE EXCEPTION 'inventory_movements is immutable and cannot be updated or deleted' USING ERRCODE = '42501';
       END;
       $$ LANGUAGE plpgsql SECURITY DEFINER;`,
    );
    const r = await del(U_C, id, fresh);
    expect(r.error?.message).toMatch(/inventory_movements is immutable/);
    expect(
      (
        await fresh.one<{ n: number }>(
          `SELECT count(*) AS n FROM public.product_variants WHERE id = '${id}'`,
        )
      ).n,
    ).toBe(1);
    await fresh.close();
  });

  it("the RPC migration refuses when profiles.is_admin does not exist", async () => {
    const fresh = await build({ lockdown: false, rpcs: false });
    await fresh.exec("ALTER TABLE public.profiles DROP COLUMN is_admin");
    expect(await fresh.tryExec(readMigration(RPC_MIGRATION).sql)).toMatch(
      /public\.profiles\.is_admin is missing/,
    );
    await fresh.close();
  });

  for (const tbl of [
    "customer_returns",
    "stock_transfer_items",
    "transfer_items",
    "inventory_levels",
  ]) {
    it(`the RPC migration names a missing prerequisite table (${tbl}) and creates nothing`, async () => {
      const fresh = await build({ lockdown: false, rpcs: false });
      await fresh.exec(`DROP TABLE public.${tbl} CASCADE`);
      expect(await fresh.tryExec(readMigration(RPC_MIGRATION).sql)).toMatch(
        new RegExp(`missing table\\(s\\): .*${tbl}`),
      );
      expect(
        await num(
          fresh,
          "SELECT count(*) AS n FROM pg_proc WHERE proname IN ('update_product_variant', 'delete_product_variant')",
        ),
      ).toBe(0);
      await fresh.close();
    });
  }
});

// ─── quantity goes through the ledger ─────────────────────────────────────────

describe("quantity changes use record_inventory_movement (ledger, levels and totals agree)", () => {
  const mv = (
    id: string,
    type: string,
    qty: number,
    extra: Record<string, unknown> = {},
  ) => ({
    id: ID(seq++),
    shop_id: SHOP_A,
    product_id: P_VAR,
    variant_id: id,
    movement_type: type,
    quantity: qty,
    reason: "Manual edit from the size card",
    reference_type: "variant_edit",
    idempotency_key: `adj_${ID(seq++)}`,
    ...extra,
  });

  it("an ADJUSTMENT_OUT updates the variant, its room level, the ledger and the legacy movement together", async () => {
    const id = await freshVariant(6);
    expect(await levelSum(id)).toBe(6);
    const s0 = await state();
    const m = mv(id, "ADJUSTMENT_OUT", 2);
    const r = await movement(U_A, m);
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    expect((await variantRow(id)).quantity).toBe(4);
    expect(await levelSum(id)).toBe(4);
    const led = await one<{
      quantity: number;
      quantity_before: number;
      quantity_after: number;
      performed_by: string;
    }>(
      `SELECT quantity, quantity_before, quantity_after, performed_by FROM public.inventory_movements WHERE id = '${m.id}'`,
    );
    expect(led).toEqual({
      quantity: -2,
      quantity_before: 6,
      quantity_after: 4,
      performed_by: U_A,
    });
    const s1 = await state();
    expect(JSON.parse(s1.ledger)[0].n).toBe(JSON.parse(s0.ledger)[0].n + 1);
    expect(JSON.parse(s1.stockMovements)[0].n).toBe(
      JSON.parse(s0.stockMovements)[0].n + 1,
    );
  });

  it("an ADJUSTMENT_IN raises stock and the level by the same amount", async () => {
    const id = await freshVariant(1);
    expect(
      (await movement(U_A, mv(id, "ADJUSTMENT_IN", 5))).error,
    ).toBeUndefined();
    expect((await variantRow(id)).quantity).toBe(6);
    expect(await levelSum(id)).toBe(6);
  });

  it("replaying the same movement (same id, same user) changes nothing", async () => {
    const id = await freshVariant(5);
    const m = mv(id, "ADJUSTMENT_OUT", 1);
    expect((await movement(U_A, m)).error).toBeUndefined();
    const s0 = await state();
    expect((await movement(U_A, m)).error).toBeUndefined();
    expect(await state()).toEqual(s0);
    expect((await variantRow(id)).quantity).toBe(4);
  });

  it("taking out more than is in stock is refused and nothing changes", async () => {
    const id = await freshVariant(2);
    const s0 = await state();
    const r = await movement(U_A, mv(id, "ADJUSTMENT_OUT", 3));
    expect(r.error?.message).toMatch(/Insufficient stock/);
    expect(await state()).toEqual(s0);
  });

  it("another shop's member cannot move this shop's variant stock", async () => {
    const id = await freshVariant(2);
    const s0 = await state();
    const r = await movement(
      U_B,
      mv(id, "ADJUSTMENT_OUT", 1, { shop_id: SHOP_B, product_id: P_B }),
    );
    expect(r.error, JSON.stringify(r)).toBeDefined();
    expect(await state()).toEqual(s0);
  });

  it("update_product_variant never moves stock even right after a movement: totals stay consistent", async () => {
    const id = await freshVariant(9);
    await movement(U_A, mv(id, "ADJUSTMENT_OUT", 4));
    await update(U_A, id, { size: "after-move", min_stock: 2 });
    expect((await variantRow(id)).quantity).toBe(5);
    expect(await levelSum(id)).toBe(5);
  });
});

// ─── delete_product_variant ───────────────────────────────────────────────────

describe("delete_product_variant: authorized workflow", () => {
  it("an owner deletes a clean zero-stock variant: row gone, levels gone, ledger rows kept (variant_id NULL), audited", async () => {
    const id = await freshVariant(3, "doomed");
    const m = {
      id: ID(seq++),
      shop_id: SHOP_A,
      product_id: P_VAR,
      variant_id: id,
      movement_type: "ADJUSTMENT_OUT",
      quantity: 3,
      idempotency_key: `adj_${ID(seq++)}`,
    };
    expect((await movement(U_A, m)).error).toBeUndefined(); // stock to 0 through the ledger first
    const ledgerForVariant = await num(
      db,
      `SELECT count(*) AS n FROM public.inventory_movements WHERE variant_id = '${id}'`,
    );
    expect(ledgerForVariant).toBeGreaterThan(0);
    const ledger0 = await num(
      db,
      "SELECT count(*) AS n FROM public.inventory_movements",
    );
    const movements0 = await num(
      db,
      "SELECT count(*) AS n FROM public.stock_movements",
    );

    const r = await del(U_C, id);
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    expect(r.value).toBe(true);
    expect(await exists(id)).toBe(false);
    expect(await levelSum(id)).toBe(0);
    // history preserved: no ledger or legacy movement row was deleted, only unlinked
    expect(
      await num(db, "SELECT count(*) AS n FROM public.inventory_movements"),
    ).toBe(ledger0);
    expect(
      await num(db, "SELECT count(*) AS n FROM public.stock_movements"),
    ).toBe(movements0);
    expect(
      await num(
        db,
        `SELECT count(*) AS n FROM public.inventory_movements WHERE variant_id = '${id}'`,
      ),
    ).toBe(0);
    const audit = await one<{
      event_type: string;
      user_id: string;
      size: string;
    }>(
      `SELECT event_type, user_id, payload->>'size' AS size FROM public.audit_logs WHERE entity_id = '${id}' AND event_type = 'VARIANT_DELETED'`,
    );
    expect(audit).toEqual({
      event_type: "VARIANT_DELETED",
      user_id: U_C,
      size: "doomed",
    });
  });

  it("a replay of the same delete returns false and changes nothing (idempotent)", async () => {
    const id = await freshVariant(0);
    expect((await del(U_C, id)).value).toBe(true);
    const s0 = await state();
    const r = await del(U_C, id);
    expect(r).toEqual({ value: false });
    expect(await state()).toEqual(s0);
  });

  it("deleting a product's last variant leaves the product row and its own stock total alone", async () => {
    await db.asAdmin();
    const pid = ID(seq++);
    await db.exec(
      `INSERT INTO public.products (id, shop_id, room_id, name, quantity) VALUES ('${pid}', '${SHOP_A}', '${R_FRONT}', 'Solo', 0)`,
    );
    const vid = ID(seq++);
    expect(
      (
        await create(U_A, [
          {
            id: vid,
            product_id: pid,
            size: "only",
            price: 0,
            quantity: 0,
            min_stock: 0,
          },
        ])
      ).error,
    ).toBeUndefined();
    expect((await del(U_C, vid)).value).toBe(true);
    expect(
      await num(
        db,
        `SELECT count(*) AS n FROM public.products WHERE id = '${pid}'`,
      ),
    ).toBe(1);
    expect(
      await num(
        db,
        `SELECT quantity AS n FROM public.products WHERE id = '${pid}'`,
      ),
    ).toBe(0);
  });
});

describe("delete_product_variant: authorization", () => {
  it("staff are refused (42501 'Only owners can delete sizes') and the variant stays", async () => {
    const id = await freshVariant(0);
    const s0 = await state();
    const r = await del(U_A, id);
    expect(r.error).toEqual({
      code: "42501",
      message: "Only owners can delete sizes",
    });
    expect(await state()).toEqual(s0);
  });

  it("a non-member, another shop's owner, and a missing id all get false and change nothing", async () => {
    const id = await freshVariant(0);
    const s0 = await state();
    expect(await del(U_X, id)).toEqual({ value: false });
    expect(await del(U_B, id)).toEqual({ value: false });
    expect(await del(U_C, V_B)).toEqual({ value: false }); // shop A's owner vs shop B's variant
    expect(await del(U_C, ID(4998))).toEqual({ value: false });
    expect(await state()).toEqual(s0);
    expect(await exists(id)).toBe(true);
    expect(await exists(V_B)).toBe(true);
  });

  it("a null id is refused (22023)", async () => {
    expect((await del(U_C, null)).error?.code).toBe("22023");
  });
});

describe("delete_product_variant: stock and history guards", () => {
  it("refused while the variant still has stock; after the ledger takes it to 0 the delete works", async () => {
    const id = await freshVariant(4);
    const s0 = await state();
    const r = await del(U_C, id);
    expect(r.error?.code, JSON.stringify(r)).toBe("55000");
    expect(r.error?.message).toMatch(
      /^Invalid delete: this size still has stock \(4\)\. Adjust it to 0 first$/,
    );
    expect(await state()).toEqual(s0);

    await movement(U_A, {
      id: ID(seq++),
      shop_id: SHOP_A,
      product_id: P_VAR,
      variant_id: id,
      movement_type: "ADJUSTMENT_OUT",
      quantity: 4,
      idempotency_key: `adj_${ID(seq++)}`,
    });
    expect((await del(U_C, id)).value).toBe(true);
  });

  it("refused when only an inventory_levels row still holds stock (levels are checked, not just the total)", async () => {
    const id = await freshVariant(0);
    await db.asAdmin();
    await db.exec(
      `SELECT set_config('app.skip_level_sync', 'on', false);
       INSERT INTO public.inventory_levels (shop_id, room_id, product_id, variant_id, quantity)
         VALUES ('${SHOP_A}', '${R_FRONT}', '${P_VAR}', '${id}', 2);
       SELECT set_config('app.skip_level_sync', 'off', false);`,
    );
    expect(
      await num(
        db,
        `SELECT quantity AS n FROM public.product_variants WHERE id = '${id}'`,
      ),
    ).toBe(0);
    const s0 = await state();
    const r = await del(U_C, id);
    expect(r.error?.code, JSON.stringify(r)).toBe("55000");
    expect(r.error?.message).toMatch(/still has stock \(2\)/);
    expect(await state()).toEqual(s0);
  });

  it("refused when a sale item references it (even at zero stock): the sale keeps its size, and a later void still restores the variant", async () => {
    const id = await freshVariant(2, "sold-out");
    const sale = ID(seq++);
    const sold = await rpc(
      db,
      U_A,
      "SELECT public.record_sale($1::jsonb, $2::jsonb) AS r",
      [
        JSON.stringify({
          id: sale,
          shop_id: SHOP_A,
          total_amount: 20,
          amount_paid: 20,
          payment_method: "cash",
        }),
        JSON.stringify([
          {
            product_id: P_VAR,
            variant_id: id,
            room_id: R_FRONT,
            quantity: 2,
            unit_price: 10,
          },
        ]),
      ],
    );
    expect(sold.error, JSON.stringify(sold)).toBeUndefined();
    expect((await variantRow(id)).quantity).toBe(0);
    const s0 = await state();
    const r = await del(U_C, id);
    expect(r.error?.code, JSON.stringify(r)).toBe("55000");
    expect(r.error?.message).toMatch(/sales, return or transfer history/);
    expect(await state()).toEqual(s0);
    expect(
      await num(
        db,
        `SELECT count(*) AS n FROM public.sale_items WHERE variant_id = '${id}'`,
      ),
    ).toBe(1);
    const voided = await rpc(
      db,
      U_C,
      "SELECT public.void_sale($1::uuid, $2::uuid) AS r",
      [sale, SHOP_A],
    );
    expect(voided.error, JSON.stringify(voided)).toBeUndefined();
    expect((await variantRow(id)).quantity).toBe(2);
    expect(await levelSum(id)).toBe(2);
  });

  it("the fixture variant V1 (sold in the seed sale) still points at its sale item", async () => {
    expect(
      (
        await one<{ v: string }>(
          `SELECT variant_id AS v FROM public.sale_items WHERE id = '${SI_VAR}'`,
        )
      ).v,
    ).toBe(V1);
  });

  const refs: Array<[string, (id: string) => string]> = [
    [
      "a customer return",
      (id) =>
        `INSERT INTO public.customer_returns (id, shop_id, product_id, variant_id, quantity, refund_method) VALUES (gen_random_uuid(), '${SHOP_A}', '${P_VAR}', '${id}', 1, 'credit')`,
    ],
    [
      "a stock transfer item",
      (id) =>
        `WITH t AS (INSERT INTO public.stock_transfers DEFAULT VALUES RETURNING id) INSERT INTO public.stock_transfer_items (transfer_id, product_id, variant_id, quantity) SELECT id, '${P_VAR}', '${id}', 1 FROM t`,
    ],
    [
      "a legacy transfer item",
      (id) =>
        `WITH t AS (INSERT INTO public.transfers DEFAULT VALUES RETURNING id) INSERT INTO public.transfer_items (transfer_id, product_id, variant_id, quantity) SELECT id, '${P_VAR}', '${id}', 1 FROM t`,
    ],
  ];
  for (const [label, insertSql] of refs) {
    it(`refused when ${label} references it`, async () => {
      const id = await freshVariant(0);
      await db.asAdmin();
      await db.exec(insertSql(id));
      const s0 = await state();
      const r = await del(U_C, id);
      expect(r.error?.code, JSON.stringify(r)).toBe("55000");
      expect(await state()).toEqual(s0);
      expect(await exists(id)).toBe(true);
    });
  }
});

// ─── compatibility with the existing flows ────────────────────────────────────

describe("existing flows keep working with the new RPCs and the lockdown", () => {
  it("create_product_variants still creates variants (and levels) for staff", async () => {
    const id = ID(seq++);
    const r = await create(U_A, [
      {
        id,
        product_id: P_VAR,
        size: "compat",
        price: 10,
        quantity: 3,
        min_stock: 0,
      },
    ]);
    expect(r).toEqual({ value: 1 });
    expect(await levelSum(id)).toBe(3);
  });

  it("record_sale and void_sale on a renamed variant: identity is kept, stock goes out and comes back", async () => {
    const id = await freshVariant(5, "before-rename");
    expect(
      (await update(U_C, id, { size: "after-rename", price: 40 })).error,
    ).toBeUndefined();
    const sale = ID(seq++);
    const sold = await rpc(
      db,
      U_A,
      "SELECT public.record_sale($1::jsonb, $2::jsonb) AS r",
      [
        JSON.stringify({
          id: sale,
          shop_id: SHOP_A,
          total_amount: 80,
          amount_paid: 80,
          payment_method: "cash",
        }),
        JSON.stringify([
          {
            product_id: P_VAR,
            variant_id: id,
            room_id: R_FRONT,
            quantity: 2,
            unit_price: 40,
          },
        ]),
      ],
    );
    expect(sold.error, JSON.stringify(sold)).toBeUndefined();
    expect((await variantRow(id)).quantity).toBe(3);
    expect(await levelSum(id)).toBe(3);
    // the sold size can no longer be deleted ...
    await movement(U_A, {
      id: ID(seq++),
      shop_id: SHOP_A,
      product_id: P_VAR,
      variant_id: id,
      movement_type: "ADJUSTMENT_OUT",
      quantity: 3,
      idempotency_key: `adj_${ID(seq++)}`,
    });
    expect((await del(U_C, id)).error?.code).toBe("55000");
    // ... and a void still restores it
    const voided = await rpc(
      db,
      U_C,
      "SELECT public.void_sale($1::uuid, $2::uuid) AS r",
      [sale, SHOP_A],
    );
    expect(voided.error, JSON.stringify(voided)).toBeUndefined();
    expect((await variantRow(id)).quantity).toBe(2);
    expect(await levelSum(id)).toBe(2);
  });

  it("a customer exists in the fixture (sanity for the references above)", async () => {
    expect(
      await num(
        db,
        `SELECT count(*) AS n FROM public.customers WHERE id = '${C_A}'`,
      ),
    ).toBe(1);
  });
});

// ─── the migration files ──────────────────────────────────────────────────────

describe("the RPC migration file", () => {
  const sql = () => readMigration(RPC_MIGRATION).sql;

  async function others(d: TestDb) {
    await d.asAdmin();
    return JSON.stringify({
      functions: await d.query(
        `SELECT p.oid::regprocedure::text AS sig, md5(p.prosrc) AS body, p.prosecdef, p.proconfig::text AS cfg, p.proacl::text AS acl
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'public' AND p.proname NOT IN ('update_product_variant', 'delete_product_variant') ORDER BY 1`,
      ),
      tables: await d.query(
        `SELECT c.relname, c.relacl::text AS acl, c.relrowsecurity AS rls FROM pg_class c
          WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' ORDER BY 1`,
      ),
      policies: await d.query(
        "SELECT tablename, policyname, cmd, qual, with_check FROM pg_policies ORDER BY 1, 2",
      ),
      triggers: await d.query(
        "SELECT tgname, tgrelid::regclass::text AS tbl FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1, 2",
      ),
    });
  }

  it("only adds the two functions: no table, policy, trigger or other function moves", async () => {
    const fresh = await build({ lockdown: false, rpcs: false });
    const o0 = await others(fresh);
    await fresh.exec(sql());
    expect(await others(fresh)).toBe(o0);
    expect(
      await num(
        fresh,
        "SELECT count(*) AS n FROM pg_proc WHERE proname IN ('update_product_variant', 'delete_product_variant')",
      ),
    ).toBe(2);
    await fresh.close();
  });

  it("is safe to run twice", async () => {
    const fresh = await build({ lockdown: false });
    const snap = async () =>
      JSON.stringify(
        await fresh.query(
          `SELECT proname, md5(prosrc) AS h, proacl::text AS acl FROM pg_proc WHERE proname IN ('update_product_variant', 'delete_product_variant') ORDER BY 1`,
        ),
      );
    const a = await snap();
    await fresh.exec(sql());
    expect(await snap()).toBe(a);
    await fresh.close();
  });

  it("is atomic: a failure just before COMMIT leaves neither function behind", async () => {
    const fresh = await build({ lockdown: false, rpcs: false });
    expect(await fresh.tryExec(withInjectedFailureBeforeCommit(sql()))).toMatch(
      /division by zero/i,
    );
    expect(
      await num(
        fresh,
        "SELECT count(*) AS n FROM pg_proc WHERE proname IN ('update_product_variant', 'delete_product_variant')",
      ),
    ).toBe(0);
    await fresh.close();
  });

  it("refuses to run (changing nothing) when a required table is missing", async () => {
    const fresh = await build({ lockdown: false, rpcs: false });
    await fresh.exec("DROP TABLE public.transfer_items");
    expect(await fresh.tryExec(sql())).toMatch(
      /missing table\(s\): transfer_items/,
    );
    expect(
      await num(
        fresh,
        "SELECT count(*) AS n FROM pg_proc WHERE proname IN ('update_product_variant', 'delete_product_variant')",
      ),
    ).toBe(0);
    await fresh.close();
  });

  it("sets a 5s lock_timeout inside the transaction, before any DDL, without leaking it", async () => {
    const NL = String.fromCharCode(10);
    const text = sql().replace(/\r\n/g, NL);
    const lock = text.indexOf("SET LOCAL lock_timeout = '5s';");
    expect(text.indexOf(NL + "BEGIN;")).toBeGreaterThan(-1);
    expect(lock).toBeGreaterThan(text.indexOf(NL + "BEGIN;"));
    expect(lock).toBeLessThan(text.indexOf(NL + "CREATE OR REPLACE FUNCTION"));
    const fresh = await build({ lockdown: false, rpcs: false });
    const before = await fresh.one<{ lock_timeout: string }>(
      "SHOW lock_timeout",
    );
    await fresh.exec(sql());
    expect(
      await fresh.one<{ lock_timeout: string }>("SHOW lock_timeout"),
    ).toEqual(before);
    await fresh.close();
  });

  it("contains no destructive statement outside the function bodies", () => {
    const code = sql()
      .split(/\r?\n/)
      .filter((l) => !/^\s*--/.test(l))
      .join("\n");
    expect(code).not.toMatch(/^\s*(DROP|TRUNCATE|ALTER)\b/im);
  });
});

describe("the lockdown now depends on the RPCs", () => {
  const lockdown = () => readMigration(LOCKDOWN_MIGRATION).sql;

  it("refuses to run (changing nothing) while update_product_variant is missing", async () => {
    const fresh = await build({ lockdown: false });
    await fresh.exec(`DROP FUNCTION ${UPD}`);
    expect(await fresh.tryExec(lockdown())).toMatch(
      /update_product_variant \/ delete_product_variant are missing/,
    );
    expect(
      (
        await fresh.one<{ ok: boolean }>(
          `SELECT has_table_privilege('authenticated', 'public.product_variants', 'UPDATE') AS ok`,
        )
      ).ok,
    ).toBe(true);
    await fresh.close();
  });

  it("refuses to run (changing nothing) while delete_product_variant is missing", async () => {
    const fresh = await build({ lockdown: false });
    await fresh.exec(`DROP FUNCTION ${DEL}`);
    expect(await fresh.tryExec(lockdown())).toMatch(
      /update_product_variant \/ delete_product_variant are missing/,
    );
    expect(
      (
        await fresh.one<{ ok: boolean }>(
          `SELECT has_table_privilege('authenticated', 'public.product_variants', 'DELETE') AS ok`,
        )
      ).ok,
    ).toBe(true);
    await fresh.close();
  });

  it("before the lockdown the RPCs already work for the same callers", async () => {
    const fresh = await build({ lockdown: false });
    expect(
      (await update(U_A, V1, { min_stock: 2 }, fresh)).error,
    ).toBeUndefined();
    await fresh.close();
  });
});
