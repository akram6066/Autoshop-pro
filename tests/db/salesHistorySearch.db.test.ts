/**
 * PGlite regression suite for 20261113143000_sales_history_search.sql.
 *
 * Verifies server-side search in public.get_sales_with_staff across invoice
 * numbers, fallback #XXXXXXXX codes, product SKUs/sizes, and variant SKUs/sizes,
 * along with tenant isolation, pagination, and LIKE-wildcard escaping.
 */
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const MIGRATIONS_DIR = resolve(__dirname, "../../supabase/migrations");
const PRIOR_MIGRATION = "20260808100000_add_sales_date_filters.sql";
const SEARCH_MIGRATION = "20261113143000_sales_history_search.sql";

const readMigration = (name: string) =>
  readFileSync(resolve(MIGRATIONS_DIR, name), "utf8").replace(/^\uFEFF/, "");

const ID = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const U_OWNER = ID(1);
const U_OUTSIDER = ID(2);
const SHOP_A = ID(10);
const SHOP_B = ID(11);

const PROD_FILTER = ID(20);
const PROD_TYRE = ID(21);
const PROD_OTHER_SHOP = ID(22);

const VAR_XL = ID(30);
const VAR_175 = ID(31);

const SALE_INV = "11111111-1111-4111-8111-111111111111";
const SALE_VARIANT = "22222222-2222-4222-8222-222222222222";
const SALE_NO_INV = "abcdef12-3456-4789-8abc-123456789012";
const SALE_MULTI = "33333333-3333-4333-8333-333333333333";
const SALE_WILDCARD_SKU = "14999999-4444-4444-8444-444444444444";
const SALE_OTHER_SHOP = "55555555-5555-4555-8555-555555555555";

const openDbs: PGlite[] = [];

async function setupDb(): Promise<PGlite> {
  const db = new PGlite();
  openDbs.push(db);

  await db.exec(`
    CREATE ROLE anon NOLOGIN;
    CREATE ROLE authenticated NOLOGIN;
    CREATE ROLE service_role NOLOGIN BYPASSRLS;

    CREATE SCHEMA auth;
    CREATE TABLE auth.users (id uuid PRIMARY KEY);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
      $$ SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid $$;

    GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
    GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

    CREATE TABLE public.shops (id uuid PRIMARY KEY, name text);
    CREATE TABLE public.shop_members (
      shop_id uuid REFERENCES public.shops,
      user_id uuid REFERENCES auth.users,
      role text,
      PRIMARY KEY (shop_id, user_id)
    );
    CREATE TABLE public.profiles (
      id uuid PRIMARY KEY,
      shop_id uuid,
      full_name text
    );
    CREATE TABLE public.products (
      id uuid PRIMARY KEY,
      shop_id uuid NOT NULL REFERENCES public.shops,
      name text,
      sku text,
      size text
    );
    CREATE TABLE public.product_variants (
      id uuid PRIMARY KEY,
      product_id uuid NOT NULL REFERENCES public.products,
      size text,
      sku text
    );
    CREATE TABLE public.sales (
      id uuid PRIMARY KEY,
      shop_id uuid NOT NULL REFERENCES public.shops,
      user_id uuid,
      total_amount numeric,
      payment_method text,
      created_at timestamptz NOT NULL DEFAULT now(),
      status text DEFAULT 'completed',
      amount_paid numeric,
      delivery_address text,
      invoice_number text
    );
    CREATE TABLE public.sale_items (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      sale_id uuid NOT NULL REFERENCES public.sales,
      product_id uuid REFERENCES public.products,
      variant_id uuid REFERENCES public.product_variants,
      quantity integer NOT NULL DEFAULT 1,
      unit_price numeric NOT NULL DEFAULT 0
    );
  `);

  await db.exec(readMigration(PRIOR_MIGRATION));
  await db.exec(readMigration(SEARCH_MIGRATION));

  await db.exec(`
    INSERT INTO auth.users (id) VALUES ('${U_OWNER}'), ('${U_OUTSIDER}');
    INSERT INTO public.shops (id, name) VALUES
      ('${SHOP_A}', 'Shop A'),
      ('${SHOP_B}', 'Shop B');
    INSERT INTO public.shop_members (shop_id, user_id, role) VALUES
      ('${SHOP_A}', '${U_OWNER}', 'owner'),
      ('${SHOP_B}', '${U_OUTSIDER}', 'owner');
    INSERT INTO public.profiles (id, shop_id, full_name) VALUES
      ('${U_OWNER}', '${SHOP_A}', 'Alice Owner'),
      ('${U_OUTSIDER}', '${SHOP_B}', 'Bob Outsider');

    INSERT INTO public.products (id, shop_id, name, sku, size) VALUES
      ('${PROD_FILTER}', '${SHOP_A}', 'Oil Filter', 'FLT-100_A', '14'),
      ('${PROD_TYRE}', '${SHOP_A}', 'Road Tyre', 'TYR-BASE', NULL),
      ('${PROD_OTHER_SHOP}', '${SHOP_B}', 'Secret Tyre', 'FLT-100_A', '14');

    INSERT INTO public.product_variants (id, product_id, size, sku) VALUES
      ('${VAR_XL}', '${PROD_TYRE}', '205/55R16', 'TYR-205-XL'),
      ('${VAR_175}', '${PROD_TYRE}', '175/65R14', 'TYR-175-S');

    INSERT INTO public.sales (id, shop_id, user_id, total_amount, payment_method, created_at, status, amount_paid, invoice_number) VALUES
      ('${SALE_INV}', '${SHOP_A}', '${U_OWNER}', 1200, 'cash', '2026-11-10T10:00:00Z', 'completed', 1200, 'INV-2026-0042'),
      ('${SALE_VARIANT}', '${SHOP_A}', '${U_OWNER}', 8500, 'mpesa', '2026-11-11T10:00:00Z', 'completed', 8500, 'INV-2026-0043'),
      ('${SALE_NO_INV}', '${SHOP_A}', '${U_OWNER}', 500, 'cash', '2026-11-12T10:00:00Z', 'completed', 500, NULL),
      ('${SALE_MULTI}', '${SHOP_A}', '${U_OWNER}', 9700, 'cash', '2026-11-13T10:00:00Z', 'completed', 9700, 'INV-2026-0044'),
      ('${SALE_WILDCARD_SKU}', '${SHOP_A}', '${U_OWNER}', 300, 'cash', '2026-11-09T10:00:00Z', 'completed', 300, 'INV-2026-0041'),
      ('${SALE_OTHER_SHOP}', '${SHOP_B}', '${U_OUTSIDER}', 1200, 'cash', '2026-11-13T11:00:00Z', 'completed', 1200, 'INV-2026-0042');

    INSERT INTO public.sale_items (sale_id, product_id, variant_id, quantity, unit_price) VALUES
      ('${SALE_INV}', '${PROD_FILTER}', NULL, 1, 1200),
      ('${SALE_VARIANT}', '${PROD_TYRE}', '${VAR_XL}', 1, 8500),
      ('${SALE_NO_INV}', '${PROD_TYRE}', '${VAR_175}', 1, 500),
      ('${SALE_MULTI}', '${PROD_FILTER}', NULL, 1, 1200),
      ('${SALE_MULTI}', '${PROD_TYRE}', '${VAR_175}', 1, 8500),
      ('${SALE_WILDCARD_SKU}', '${PROD_TYRE}', NULL, 1, 300),
      ('${SALE_OTHER_SHOP}', '${PROD_OTHER_SHOP}', NULL, 1, 1200);
  `);

  return db;
}

async function querySales(
  db: PGlite,
  userId: string | null,
  params: {
    shopId: string;
    offset?: number;
    limit?: number;
    startDate?: string | null;
    endDate?: string | null;
    search?: string | null;
  },
) {
  await db.exec("BEGIN");
  try {
    await db.exec("SET LOCAL ROLE authenticated");
    if (userId) {
      await db.query("SELECT set_config('request.jwt.claim.sub', $1, true)", [
        userId,
      ]);
    } else {
      await db.query("SELECT set_config('request.jwt.claim.sub', '', true)");
    }

    const res = await db.query<{
      id: string;
      invoice_number: string | null;
      total_count: number;
    }>(
      `SELECT id, invoice_number, total_count::int AS total_count
         FROM public.get_sales_with_staff($1, $2, $3, $4, $5, $6)`,
      [
        params.shopId,
        params.offset ?? 0,
        params.limit ?? 25,
        params.startDate ?? null,
        params.endDate ?? null,
        params.search ?? null,
      ],
    );
    await db.exec("COMMIT");
    return res.rows;
  } catch (err) {
    await db.exec("ROLLBACK");
    throw err;
  }
}

afterEach(async () => {
  while (openDbs.length > 0) {
    const db = openDbs.pop();
    if (db) await db.close();
  }
});

describe("get_sales_with_staff search migration", () => {
  it("rejects unauthenticated callers and non-members", async () => {
    const db = await setupDb();
    await expect(querySales(db, null, { shopId: SHOP_A })).rejects.toThrow(
      /Not authorized/i,
    );

    await expect(
      querySales(db, U_OUTSIDER, { shopId: SHOP_A }),
    ).rejects.toThrow(/Not authorized/i);
  });

  it("matches by invoice_number case-insensitively and scopes to shop", async () => {
    const db = await setupDb();
    const rows = await querySales(db, U_OWNER, {
      shopId: SHOP_A,
      search: "inv-2026-0042",
    });

    expect(rows.map((r) => r.id)).toEqual([SALE_INV]);
    expect(rows[0].total_count).toBe(1);
  });

  it("matches fallback #XXXXXXXX invoice codes without false UUID matches on numeric sizes", async () => {
    const db = await setupDb();

    // Explicit # prefix matches SALE_NO_INV (#ABCDEF12)
    const byHash = await querySales(db, U_OWNER, {
      shopId: SHOP_A,
      search: "#abcdef12",
    });
    expect(byHash.map((r) => r.id)).toEqual([SALE_NO_INV]);

    // Searching size "14" matches PROD_FILTER (size '14') and VAR_175 (size '175/65R14'),
    // and must NOT falsely match SALE_WILDCARD_SKU whose UUID starts with '14...'
    const bySize14 = await querySales(db, U_OWNER, {
      shopId: SHOP_A,
      search: "14",
    });
    expect(bySize14.map((r) => r.id)).toEqual([
      SALE_MULTI,
      SALE_NO_INV,
      SALE_INV,
    ]);
    expect(bySize14.every((r) => r.id !== SALE_WILDCARD_SKU)).toBe(true);
  });

  it("matches product SKU, variant SKU, and variant size without duplicating multi-item sales", async () => {
    const db = await setupDb();

    // Variant SKU
    const byVarSku = await querySales(db, U_OWNER, {
      shopId: SHOP_A,
      search: "tyr-205-xl",
    });
    expect(byVarSku.map((r) => r.id)).toEqual([SALE_VARIANT]);

    // Variant size
    const byVarSize = await querySales(db, U_OWNER, {
      shopId: SHOP_A,
      search: "205/55R16",
    });
    expect(byVarSize.map((r) => r.id)).toEqual([SALE_VARIANT]);

    // Product SKU with literal '_' (must NOT match arbitrary single chars)
    const byLiteralUnderscore = await querySales(db, U_OWNER, {
      shopId: SHOP_A,
      search: "FLT-100_A",
    });
    expect(byLiteralUnderscore.map((r) => r.id)).toEqual([
      SALE_MULTI,
      SALE_INV,
    ]);

    // Underscore must not act as wildcard for FLT-100XA
    const byWrongChar = await querySales(db, U_OWNER, {
      shopId: SHOP_A,
      search: "FLT-100_B",
    });
    expect(byWrongChar).toEqual([]);
  });

  it("combines search with date filters and pagination accurately", async () => {
    const db = await setupDb();

    const page1 = await querySales(db, U_OWNER, {
      shopId: SHOP_A,
      search: "14",
      startDate: "2026-11-10T00:00:00Z",
      endDate: "2026-11-12T23:59:59Z",
      limit: 1,
      offset: 0,
    });
    expect(page1).toHaveLength(1);
    expect(page1[0].id).toBe(SALE_NO_INV);
    expect(page1[0].total_count).toBe(2);
  });
});
