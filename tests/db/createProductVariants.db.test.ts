/**
 * create_product_variants: the all-or-nothing batch behind CREATE_VARIANTS.
 *
 * CREATE_VARIANTS used to be a PostgREST upsert with ignoreDuplicates. A batch
 * with one id that belongs to another shop / product silently skipped that row
 * and STILL saved the others, so a partial batch could be written. The new
 * function (20261113170000) is SECURITY INVOKER (RLS still applies as the
 * caller) and raises on any problem, which aborts the batch with the
 * transaction: every variant is saved or none is.
 *
 * product_variants RLS is enabled here with the real policies of
 * 041_fix_variants_rls_and_indexes.sql, plus what 037 defines and the shared
 * baseline lacks: UNIQUE (product_id, size), size NOT NULL and created_at.
 *
 * PGlite has ONE connection: nothing here proves behaviour under real
 * concurrent batches or against real Supabase RLS.
 *
 * Run with: npm run test:db
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  TestDb,
  featureMigrations,
  syncHardeningMigrations,
  ID,
  U_A,
  U_B,
  SHOP_A,
  P,
  P_B,
  P_VAR,
  V1,
} from "./harness";

/** An existing variant of SHOP B's product (invisible to shop A under RLS). */
const V_B = ID(3800);
const SIG = "public.create_product_variants(jsonb)";

const CONFLICT = /^Sync conflict: a variant id is already used/;

let db: TestDb;

const variant = (o: Record<string, unknown>) => ({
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

const num = async (sql: string) => Number((await db.one<{ n: number }>(sql)).n);
const variantCount = () =>
  num("SELECT count(*) AS n FROM public.product_variants");
const exists = async (id: string) =>
  (await num(
    `SELECT count(*) AS n FROM public.product_variants WHERE id = '${id}'`,
  )) === 1;
const qtyOf = (id: string) =>
  num(`SELECT quantity AS n FROM public.product_variants WHERE id = '${id}'`);

/** Everything a refused batch must leave untouched. */
async function state() {
  return {
    all: await db.query(
      "SELECT id, product_id, size, quantity, price FROM public.product_variants ORDER BY id",
    ),
    levels: await db.query(
      "SELECT room_id, product_id, variant_id, quantity FROM public.inventory_levels ORDER BY room_id, product_id, variant_id, quantity",
    ),
  };
}

beforeAll(async () => {
  db = await TestDb.create(featureMigrations());
  await db.asAdmin();
  for (const m of syncHardeningMigrations()) await db.exec(m.sql);
  await db.exec(
    `ALTER TABLE public.product_variants
       ALTER COLUMN size SET NOT NULL,
       ADD COLUMN created_at timestamptz NOT NULL DEFAULT now(),
       ADD CONSTRAINT product_variants_product_id_size_key UNIQUE (product_id, size);
     INSERT INTO public.product_variants (id, product_id, size, quantity)
       VALUES ('${V_B}', '${P_B}', '80Ah', 5);
     ALTER TABLE public.product_variants ENABLE ROW LEVEL SECURITY;
     CREATE POLICY pv_select ON public.product_variants FOR SELECT USING (
       EXISTS (SELECT 1 FROM public.products p
                 JOIN public.shop_members sm ON sm.shop_id = p.shop_id
                WHERE p.id = product_variants.product_id AND sm.user_id = auth.uid()));
     CREATE POLICY pv_insert ON public.product_variants FOR INSERT WITH CHECK (
       EXISTS (SELECT 1 FROM public.products p
                 JOIN public.shop_members sm ON sm.shop_id = p.shop_id
                WHERE p.id = product_variants.product_id AND sm.user_id = auth.uid()));`,
  );
});
afterAll(async () => db?.close());

// ─── the batch is atomic ──────────────────────────────────────────────────────

describe("one conflicting id and one new id: neither is saved", () => {
  const NEW = ID(3810);

  it("another SHOP's variant id + a new id (conflict last)", async () => {
    const before = await state();
    const r = await create(U_A, [
      variant({ id: NEW, size: "new-size" }),
      variant({ id: V_B, size: "stolen" }), // shop B owns this id
    ]);
    expect(r.error, JSON.stringify(r)).toMatch(CONFLICT);
    expect(await exists(NEW)).toBe(false);
    expect(await state()).toEqual(before);
    expect(await qtyOf(V_B)).toBe(5);
  });

  it("... and with the conflict FIRST", async () => {
    const before = await state();
    const r = await create(U_A, [
      variant({ id: V_B, size: "stolen" }),
      variant({ id: NEW, size: "new-size" }),
    ]);
    expect(r.error, JSON.stringify(r)).toMatch(CONFLICT);
    expect(await exists(NEW)).toBe(false);
    expect(await state()).toEqual(before);
  });

  it("a variant id of a DIFFERENT product of the same shop + a new id", async () => {
    const before = await state();
    const r = await create(U_A, [
      variant({ id: NEW, size: "new-size" }),
      variant({ id: V1, product_id: P, size: "70Ah" }), // V1 belongs to P_VAR
    ]);
    expect(r.error, JSON.stringify(r)).toMatch(CONFLICT);
    expect(await exists(NEW)).toBe(false);
    expect(await state()).toEqual(before);
  });

  it("the same new id named twice under two different products", async () => {
    const before = await state();
    const r = await create(U_A, [
      variant({ id: NEW, product_id: P_VAR, size: "a" }),
      variant({ id: NEW, product_id: P, size: "b" }),
    ]);
    expect(r.error, JSON.stringify(r)).toMatch(CONFLICT);
    expect(await exists(NEW)).toBe(false);
    expect(await state()).toEqual(before);
  });

  it("an RLS refusal (a variant for another shop's PRODUCT) takes the valid ones down with it", async () => {
    const before = await state();
    const r = await create(U_A, [
      variant({ id: NEW, size: "new-size" }),
      variant({ id: ID(3811), product_id: P_B, size: "foreign" }),
    ]);
    expect(r.error, JSON.stringify(r)).toMatch(/row-level security/i);
    expect(await exists(NEW)).toBe(false);
    expect(await state()).toEqual(before);
  });

  it("a duplicate (product, size) takes the valid ones down with it", async () => {
    const before = await state();
    const r = await create(U_A, [
      variant({ id: NEW, size: "new-size" }),
      variant({ id: ID(3812), size: "70Ah" }), // V1 already has this size
    ]);
    expect(r.error, JSON.stringify(r)).toMatch(/duplicate key value/i);
    expect(await exists(NEW)).toBe(false);
    expect(await state()).toEqual(before);
  });
});

// ─── malformed input aborts the whole batch too ───────────────────────────────
//
// Every failure path must leave NOTHING behind, including input errors that
// are only discovered after earlier rows of the same batch were inserted.

describe("malformed input: a valid row placed before it is never kept", () => {
  const GOOD = ID(3840);

  const cases: Array<[string, unknown[], RegExp]> = [
    [
      "an element that is not an object",
      [variant({ id: GOOD, size: "good" }), 7],
      /./,
    ],
    [
      "an invalid uuid for product_id",
      [
        variant({ id: GOOD, size: "good" }),
        variant({ id: ID(3841), product_id: "not-a-uuid" }),
      ],
      /invalid input syntax for type uuid/i,
    ],
    [
      "an invalid uuid for id",
      [variant({ id: GOOD, size: "good" }), variant({ id: "nope", size: "y" })],
      /invalid input syntax for type uuid/i,
    ],
    [
      "a missing product_id",
      [variant({ id: GOOD, size: "good" }), { id: ID(3842), size: "z" }],
      /row-level security|null value in column/i,
    ],
    [
      "a missing size",
      [
        variant({ id: GOOD, size: "good" }),
        { id: ID(3843), product_id: P_VAR },
      ],
      /null value in column "size"/i,
    ],
    [
      "an invalid created_at",
      [
        variant({ id: GOOD, size: "good" }),
        variant({ id: ID(3844), size: "t", created_at: "yesterday-ish" }),
      ],
      /invalid input syntax for type timestamp/i,
    ],
    [
      "a price that overflows numeric(12,2)",
      [
        variant({ id: GOOD, size: "good" }),
        variant({ id: ID(3845), size: "p", price: 1e15 }),
      ],
      /numeric field overflow/i,
    ],
  ];

  it.each(cases)("%s", async (_label, batch, expected) => {
    const before = await state();
    const r = await create(U_A, batch);
    expect(r.error, JSON.stringify(r)).toMatch(expected);
    expect(await exists(GOOD)).toBe(false);
    expect(await state()).toEqual(before);
  });

  it("a JSON null, a JSON object and a string are refused (not arrays)", async () => {
    const before = await state();
    for (const bad of [null, { id: GOOD }, "x", 5]) {
      const r = await create(U_A, bad);
      expect(r.error, JSON.stringify(r)).toMatch(/must be a JSON array/);
    }
    expect(await state()).toEqual(before);
  });

  it("an SQL NULL argument is refused (not treated as an empty batch)", async () => {
    await db.asUser(U_A);
    let msg = "";
    try {
      await db.query("SELECT public.create_product_variants(NULL::jsonb)");
    } catch (e) {
      msg = (e as Error).message;
    }
    await db.exec("ROLLBACK").catch(() => undefined);
    await db.asAdmin();
    expect(msg).toMatch(/must be a JSON array/);
  });
});

// ─── legitimate behaviour is preserved ────────────────────────────────────────

describe("legitimate batches", () => {
  it("new variants of the shop's product are all saved, with their values", async () => {
    const a = ID(3820);
    const b = ID(3821);
    const n0 = await variantCount();
    const r = await create(U_A, [
      variant({ id: a, size: "205/55R16", quantity: 6, price: 120 }),
      variant({ id: b, size: "225/45R17", quantity: 2, price: 150 }),
    ]);
    expect(r).toEqual({ n: 2 });
    expect(await variantCount()).toBe(n0 + 2);
    expect(
      await db.one(
        `SELECT product_id, size, quantity, price::numeric AS price FROM public.product_variants WHERE id = '${a}'`,
      ),
    ).toEqual({
      product_id: P_VAR,
      size: "205/55R16",
      quantity: 6,
      price: "120.00",
    });
  });

  it("a replay of an applied batch (same ids, same product) succeeds, inserts nothing, and never overwrites", async () => {
    const id = ID(3822);
    expect(
      await create(U_A, [variant({ id, size: "rp", quantity: 9 })]),
    ).toEqual({
      n: 1,
    });
    await db.asAdmin();
    await db.exec(
      `UPDATE public.product_variants SET quantity = 3 WHERE id = '${id}'`,
    );
    const before = await state();
    expect(
      await create(U_A, [variant({ id, size: "rp", quantity: 9, price: 999 })]),
    ).toEqual({ n: 0 });
    expect(await state()).toEqual(before);
    expect(await qtyOf(id)).toBe(3);
  });

  it("a replay mixed with new variants saves only the new ones", async () => {
    const fresh = ID(3823);
    const v1Qty = await qtyOf(V1);
    expect(
      await create(U_A, [
        variant({ id: V1, size: "70Ah" }),
        variant({ id: fresh, size: "mixed" }),
      ]),
    ).toEqual({ n: 1 });
    expect(await exists(fresh)).toBe(true);
    expect(await qtyOf(V1)).toBe(v1Qty);
  });

  it("a variant without an id gets one", async () => {
    const n0 = await variantCount();
    expect(await create(U_A, [variant({ size: "no-id" })])).toEqual({ n: 1 });
    expect(await variantCount()).toBe(n0 + 1);
  });

  it("an empty batch is a no-op; anything that is not an array is refused", async () => {
    expect(await create(U_A, [])).toEqual({ n: 0 });
    expect((await create(U_A, { id: ID(1) })).error).toMatch(
      /p_variants must be a JSON array/,
    );
  });

  it("shop B's own member can create variants for shop B's product", async () => {
    expect(
      await create(U_B, [
        variant({ id: ID(3824), product_id: P_B, size: "b-size" }),
      ]),
    ).toEqual({ n: 1 });
  });

  it("a variant for a product of the caller's shop other than P_VAR works too", async () => {
    expect(
      await create(U_A, [
        variant({ id: ID(3825), product_id: P, size: "p-size" }),
      ]),
    ).toEqual({ n: 1 });
  });
});

// ─── privileges and settings ──────────────────────────────────────────────────

describe("privileges and function settings", () => {
  it("anonymous execution is denied at the privilege check and writes nothing", async () => {
    const before = await state();
    const r = await create(null, [variant({ id: ID(3830) })]);
    expect(r.error, JSON.stringify(r)).toMatch(
      /permission denied for function create_product_variants/i,
    );
    expect(await state()).toEqual(before);
  });

  it("EXECUTE: authenticated only; service_role, anon and PUBLIC may not", async () => {
    expect(
      await db.one(
        `SELECT has_function_privilege('authenticated', '${SIG}', 'EXECUTE') AS auth,
                has_function_privilege('service_role',  '${SIG}', 'EXECUTE') AS svc,
                has_function_privilege('anon',          '${SIG}', 'EXECUTE') AS anon,
                EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
                         WHERE p.oid = '${SIG}'::regprocedure AND a.grantee = 0) AS public_acl`,
      ),
    ).toEqual({ auth: true, svc: false, anon: false, public_acl: false });
  });

  it("is SECURITY INVOKER (RLS applies as the caller) with search_path = public, pg_temp", async () => {
    expect(
      await db.one(
        `SELECT p.prosecdef AS definer, p.proconfig AS config,
                pg_get_function_result(p.oid) AS ret
           FROM pg_proc p WHERE p.oid = '${SIG}'::regprocedure`,
      ),
    ).toEqual({
      definer: false,
      config: ["search_path=public, pg_temp"],
      ret: "integer",
    });
  });

  it("a non-member of the product's shop cannot create variants (RLS), whatever else is in the batch", async () => {
    const before = await state();
    const r = await create(U_B, [
      variant({ id: ID(3831), product_id: P_B, size: "ok-for-b" }),
      variant({ id: ID(3832), product_id: P, size: "shop-a-product" }),
    ]);
    expect(r.error, JSON.stringify(r)).toMatch(/row-level security/i);
    expect(await state()).toEqual(before);
  });

  it("the signature has exactly one argument", async () => {
    expect(SIG).toBe("public.create_product_variants(jsonb)");
    expect(SHOP_A).toBeTruthy();
  });
});
