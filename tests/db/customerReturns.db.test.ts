/**
 * Executes the real customer-returns and room-aware POS migrations on
 * PostgreSQL 16 (PGlite) and verifies the pre-staging fixes.
 *
 * Run with: npm run test:db
 */
import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
} from "vitest";
import {
  TestDb,
  type Migration,
  featureMigrations,
  hardenedFeatureMigrations,
  assertSyncHardeningLoaded,
  originalDraft,
  readMigration,
  withInjectedFailureBeforeCommit,
  callReturn,
  ret,
  snapshot,
  RETURNS_MIGRATION,
  ROOM_MIGRATION,
  CAP_MIGRATION,
  ID,
  U_A,
  SHOP_A,
  SHOP_B,
  R_FRONT,
  R_BACK,
  R_B,
  P,
  P_B,
  P_VAR,
  P_NOROOM,
  V1,
  C_A,
  C_B,
  S_A,
  S_B,
  SI_B,
  SI_VAR,
  S_CAP,
  SI_NOROOM,
} from "./harness";

/** The deployed history: feature migrations + sync hardening (Phase 1 + 1b). */
const fixedMigrations = (): Migration[] => hardenedFeatureMigrations();
/**
 * Same ordered list, with 140000 swapped for the defective original draft —
 * i.e. an environment where the draft was already applied before the fix and
 * only the later migrations (190000, 200000) run on top of it.
 */
const draftHistory = (): Migration[] =>
  featureMigrations().map((m) =>
    m.name === RETURNS_MIGRATION ? originalDraft() : m,
  );
/** The defective draft on its own. */
const draftOnly = (): Migration[] => [originalDraft()];

const str = (v: unknown) => JSON.stringify(v);

// ─── Migration discovery ──────────────────────────────────────────────────────

describe("migration discovery", () => {
  it("applies the feature migrations from supabase/migrations in timestamp order", () => {
    expect(featureMigrations().map((m) => m.name)).toEqual([
      RETURNS_MIGRATION,
      ROOM_MIGRATION,
      CAP_MIGRATION,
    ]);
  });

  it("swaps only 20261107140000 for the original draft in the regression run", () => {
    const names = draftHistory().map((m) => m.name);
    expect(names).toEqual([
      `${RETURNS_MIGRATION} (ORIGINAL DRAFT)`,
      ROOM_MIGRATION,
      CAP_MIGRATION,
    ]);
  });
});

// ─── Regression matrix: every defect check passes on the fix, FAILS on the draft

type Check = (db: TestDb) => Promise<{ ok: boolean; detail: unknown }>;

const defectChecks: Array<[string, Check]> = [
  [
    "defect 1: a room-specific return keeps room levels equal to the total",
    async (db) => {
      await db.asUser(U_A);
      const r = await callReturn(db, ret({ id: ID(500), room_id: R_BACK }));
      const s = await snapshot(db);
      return {
        ok: !r.error && s.total === 12 && s.level_sum === 12 && s.back === 6,
        detail: { r, s },
      };
    },
  ],
  [
    "defect 1: idempotency-key replay returns the original return id",
    async (db) => {
      await db.asUser(U_A);
      const a = await callReturn(
        db,
        ret({
          id: ID(501),
          quantity: 1,
          room_id: R_FRONT,
          idempotency_key: "k-1",
        }),
      );
      await db.asUser(U_A);
      const b = await callReturn(
        db,
        ret({
          id: ID(502),
          quantity: 1,
          room_id: R_FRONT,
          idempotency_key: "k-1",
        }),
      );
      return { ok: a.id === ID(501) && b.id === ID(501), detail: { a, b } };
    },
  ],
  [
    "defect 2: a product with returns can be hard-deleted and the return is kept",
    async (db) => {
      await db.asUser(U_A);
      await callReturn(db, ret({ id: ID(503), room_id: R_FRONT, quantity: 1 }));
      await db.asAdmin();
      const err = await db.tryExec(
        `DELETE FROM public.inventory_movements WHERE product_id = '${P}';
         DELETE FROM public.stock_movements WHERE product_id = '${P}';
         DELETE FROM public.products WHERE id = '${P}'`,
      );
      const kept = await db.one<{ n: number }>(
        `SELECT count(*)::int AS n FROM public.customer_returns WHERE id = '${ID(503)}' AND product_id IS NULL`,
      );
      return { ok: err === null && kept.n === 1, detail: { err, kept } };
    },
  ],
  ...(["INSERT", "UPDATE", "DELETE"] as const).map((op): [string, Check] => [
    `defect 3: authenticated ${op} directly on customer_returns is denied`,
    async (db) => {
      await db.asAdmin();
      await db.exec(
        `INSERT INTO public.customer_returns (id, shop_id, product_id, quantity) VALUES ('${ID(504)}', '${SHOP_A}', '${P}', 1)`,
      );
      const sql = {
        INSERT: `INSERT INTO public.customer_returns (shop_id, product_id, quantity) VALUES ('${SHOP_A}', '${P}', 1)`,
        UPDATE: `UPDATE public.customer_returns SET refund_amount = 99999`,
        DELETE: `DELETE FROM public.customer_returns`,
      }[op];
      await db.asUser(U_A);
      const err = await db.tryExec(sql);
      return {
        ok: /permission denied/i.test(err ?? ""),
        detail: err ?? "statement succeeded",
      };
    },
  ]),
  ...(
    [
      [
        "room",
        ret({ id: ID(505), room_id: R_B, sale_item_id: null, sale_id: null }),
      ],
      [
        "customer",
        ret({
          id: ID(506),
          customer_id: C_B,
          sale_item_id: null,
          sale_id: null,
        }),
      ],
      ["sale", ret({ id: ID(507), sale_id: S_B, sale_item_id: null })],
      ["sale item", ret({ id: ID(508), sale_id: null, sale_item_id: SI_B })],
    ] as const
  ).map(([what, payload]): [string, Check] => [
    `defect 4: a ${what} from another shop is rejected with no stock change`,
    async (db) => {
      const before = await snapshot(db);
      await db.asUser(U_A);
      const r = await callReturn(db, payload);
      const after = await snapshot(db);
      return {
        ok: !!r.error && str(before) === str(after),
        detail: { r, before, after },
      };
    },
  ]),
  [
    "defect 5: both SECURITY DEFINER RPCs pin search_path = public, pg_temp",
    async (db) => {
      const rows = await db.query<{
        proname: string;
        prosecdef: boolean;
        proconfig: string[] | null;
      }>(
        `SELECT proname, prosecdef, proconfig FROM pg_proc
          WHERE proname IN ('process_customer_return', 'manage_customer') ORDER BY proname`,
      );
      const ok =
        rows.length === 2 &&
        rows.every(
          (f) =>
            f.prosecdef &&
            (f.proconfig ?? []).some((c) =>
              /^search_path=public, ?pg_temp$/.test(c),
            ),
        );
      return { ok, detail: rows };
    },
  ],
];

describe.each([
  ["fixed migration history", fixedMigrations, true],
  ["ORIGINAL DRAFT alone (must fail)", draftOnly, false],
  [
    "draft already applied, then 190000 + 200000 (must converge)",
    draftHistory,
    true,
  ],
] as const)("regression matrix — %s", (_label, migrations, expectPass) => {
  let db: TestDb;
  beforeEach(async () => {
    db = await TestDb.create(migrations());
  });
  afterEach(async () => {
    await db.close();
  });

  it.each(defectChecks)("%s", async (_name, check) => {
    const { ok, detail } = await check(db);
    expect(ok, str(detail)).toBe(expectPass);
  });
});

// ─── Baseline: the original draft reproduces the defects ─────────────────────

describe("baseline — original draft reproduces the defects", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await TestDb.create([originalDraft()]);
  });
  afterAll(async () => {
    await db.close();
  });

  it("defect #1 reproduces: room levels sum to total + qty", async () => {
    await db.asUser(U_A);
    const r = await callReturn(db, ret({ id: ID(900), room_id: R_BACK }));
    const s = await snapshot(db);
    expect(
      !r.error && s.total === 12 && s.level_sum === 14,
      str({ r, s }),
    ).toBe(true);
  });

  it("defect #2 reproduces: product with a return cannot be deleted", async () => {
    await db.asAdmin();
    const err = await db.tryExec(
      `DELETE FROM public.stock_movements WHERE product_id='${P}'; DELETE FROM public.products WHERE id = '${P}'`,
    );
    expect(err ?? "").toMatch(/foreign key/i);
  });

  it("defect #3 reproduces: member can write customer_returns directly", async () => {
    await db.asUser(U_A);
    expect(
      await db.tryExec(
        `UPDATE public.customer_returns SET refund_amount = 99999`,
      ),
    ).toBeNull();
  });

  it("defect #4 reproduces: other shop's room accepted", async () => {
    await db.asUser(U_A);
    const x = await callReturn(
      db,
      ret({ id: ID(901), room_id: R_B, sale_item_id: null }),
    );
    expect(x.error, str(x)).toBeUndefined();
  });
});

// ─── Fixed migration: full behaviour (sequential, shared state) ──────────────

describe("fixed migration history — process_customer_return, RLS, manage_customer, hard delete", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await TestDb.create(hardenedFeatureMigrations());
    await assertSyncHardeningLoaded(db);
  });
  afterAll(async () => {
    await db.close();
  });

  describe("#1 exactly-once stock restoration", () => {
    let before: Awaited<ReturnType<typeof snapshot>>;
    let s1: Awaited<ReturnType<typeof snapshot>>;
    let r1: Awaited<ReturnType<typeof callReturn>>;

    beforeAll(async () => {
      before = await snapshot(db);
      await db.asUser(U_A);
      r1 = await callReturn(db, ret({ id: ID(100), room_id: R_BACK }));
      s1 = await snapshot(db);
    });

    it("return to Back succeeds", () => expect(r1.id, str(r1)).toBe(ID(100)));
    it("total restored once (10 -> 12)", () =>
      expect(s1.total, str(s1)).toBe(12));
    it("room levels sum equals total (no double count)", () =>
      expect(s1.level_sum, str(s1)).toBe(s1.total));
    it("stock lands in the chosen room only (Front 6, Back 4 -> 6)", () =>
      expect([s1.front, s1.back], str(s1)).toEqual([6, 6]));
    it("store credit applied once (-500 -> -200)", () =>
      expect(Number(s1.balance)).toBe(-200));
    it("one return row, one stock movement, one ledger row", () => {
      expect(
        [
          s1.returns - before.returns,
          s1.stock_mv - before.stock_mv,
          s1.ledger - before.ledger,
        ],
        str({ before, s1 }),
      ).toEqual([1, 1, 1]);
    });
    it("app.skip_level_sync is reset after the call", async () => {
      const f = await db.one<{ v: string | null }>(
        "SELECT current_setting('app.skip_level_sync', true) AS v",
      );
      expect(f.v).not.toBe("on");
    });

    it("retry with same id returns the original id and changes nothing", async () => {
      await db.asUser(U_A);
      const r2 = await callReturn(db, ret({ id: ID(100), room_id: R_BACK }));
      const s2 = await snapshot(db);
      expect(r2.id, "retry with same id returns the original id").toBe(ID(100));
      expect(str(s2), "retry with same id changes nothing").toBe(str(s1));
    });

    it("idempotency_key replay returns the ORIGINAL id and changes nothing", async () => {
      await db.asUser(U_A);
      const k1 = await callReturn(
        db,
        ret({
          id: ID(101),
          room_id: R_FRONT,
          quantity: 1,
          idempotency_key: "dev-1:ret-1",
        }),
      );
      const sk1 = await snapshot(db);
      await db.asUser(U_A);
      const k2 = await callReturn(
        db,
        ret({
          id: ID(102),
          room_id: R_FRONT,
          quantity: 1,
          idempotency_key: "dev-1:ret-1",
        }),
      );
      const sk2 = await snapshot(db);
      expect(
        [k1.id, k2.id],
        "idempotency_key replay returns the ORIGINAL id",
      ).toEqual([ID(101), ID(101)]);
      expect(str(sk2), "idempotency_key replay changes nothing").toBe(str(sk1));
    });

    it("claim gate: an id already used by another shop's row changes no stock/credit/ledger", async () => {
      await db.asAdmin();
      await db.exec(
        `INSERT INTO public.customer_returns (id, shop_id, product_id, quantity) VALUES ('${ID(103)}', '${SHOP_B}', '${P_B}', 1)`,
      );
      const a = await snapshot(db);
      await db.asUser(U_A);
      const g = await callReturn(
        db,
        ret({ id: ID(103), room_id: R_FRONT, quantity: 1 }),
      );
      const b = await snapshot(db);
      const { returns: _ra, ...aRest } = a;
      const { returns: _rb, ...bRest } = b;
      expect(str(bRest), str({ g })).toBe(str(aRest));
    });

    it("variant return: variant total 5 -> 6, its room levels sum to 6, no stray product-level row", async () => {
      await db.asUser(U_A);
      const v = await callReturn(
        db,
        ret({
          id: ID(104),
          product_id: P_VAR,
          variant_id: V1,
          sale_item_id: SI_VAR,
          quantity: 1,
          unit_price: 90,
          room_id: R_BACK,
        }),
      );
      const vs = await db.one<{ vq: number; vsum: number; stray: number }>(
        `SELECT (SELECT quantity FROM public.product_variants WHERE id='${V1}') AS vq,
                (SELECT COALESCE(sum(quantity),0)::int FROM public.inventory_levels WHERE variant_id='${V1}') AS vsum,
                (SELECT count(*)::int FROM public.inventory_levels WHERE product_id='${P_VAR}' AND variant_id IS NULL) AS stray`,
      );
      expect(v.error, str(v)).toBeUndefined();
      expect(
        [vs.vq, vs.vsum],
        "variant total 5 -> 6 and its room levels sum to 6",
      ).toEqual([6, 6]);
      expect(vs.stray, "no stray product-level row created").toBe(0);
    });

    it("no-room return: total 3 -> 5 and levels sum to 5 (counted once via trigger)", async () => {
      await db.asUser(U_A);
      const nr = await callReturn(db, {
        id: ID(105),
        shop_id: SHOP_A,
        product_id: P_NOROOM,
        quantity: 2,
        unit_price: 10,
        refund_method: "cash",
        sale_id: S_A,
        sale_item_id: SI_NOROOM,
      });
      const s = await snapshot(db, P_NOROOM);
      expect(nr.error, str(nr)).toBeUndefined();
      expect([s.total, s.level_sum]).toEqual([5, 5]);
    });
  });

  describe("#4 tenant validation — rejected with no side effects", () => {
    const rejects: Array<[string, Record<string, unknown>, RegExp]> = [
      [
        "room from another shop",
        ret({ id: ID(110), room_id: R_B }),
        /location does not belong/i,
      ],
      [
        "customer from another shop",
        ret({ id: ID(111), customer_id: C_B }),
        /customer does not belong/i,
      ],
      [
        "sale from another shop",
        ret({ id: ID(112), sale_id: S_B }),
        /sale does not belong/i,
      ],
      [
        "sale item from another shop",
        ret({ id: ID(113), sale_item_id: SI_B }),
        /sale item does not belong to the selected sale/i,
      ],
      [
        "sale item not in the given sale",
        ret({ id: ID(114), sale_id: S_CAP, sale_item_id: SI_VAR }),
        /sale item does not belong to the selected sale/i,
      ],
      [
        "product not matching the sale item",
        ret({ id: ID(115), product_id: P, sale_item_id: SI_VAR }),
        /does not match/i,
      ],
      [
        "product from another shop",
        ret({ id: ID(116), product_id: P_B }),
        /does not match/i,
      ],
      [
        "variant of a different product",
        ret({ id: ID(117), product_id: P, variant_id: V1 }),
        /does not match/i,
      ],
      [
        "variant product without a variant",
        ret({ id: ID(118), product_id: P_VAR, sale_item_id: SI_VAR }),
        /does not match/i,
      ],
      [
        "shop the user is not a member of",
        ret({
          id: ID(119),
          shop_id: SHOP_B,
          product_id: P_B,
          sale_id: S_B,
          sale_item_id: SI_B,
          customer_id: null,
        }),
        /not authorized/i,
      ],
      [
        "zero quantity",
        ret({ id: ID(120), quantity: 0 }),
        /greater than zero/i,
      ],
    ];

    for (const [name, payload, re] of rejects) {
      describe(name, () => {
        let r: Awaited<ReturnType<typeof callReturn>>;
        let b: Awaited<ReturnType<typeof snapshot>>;
        let a: Awaited<ReturnType<typeof snapshot>>;
        beforeAll(async () => {
          b = await snapshot(db);
          await db.asUser(U_A);
          r = await callReturn(db, payload);
          a = await snapshot(db);
        });
        it(`rejects ${name}`, () => expect(r.error ?? "", str(r)).toMatch(re));
        it(`leaves stock/credit/ledger untouched (${name})`, () =>
          expect(str(a)).toBe(str(b)));
      });
    }

    it("anon cannot execute process_customer_return", async () => {
      await db.asUser(null);
      const r = await callReturn(db, ret({ id: ID(121) }));
      expect(r.error ?? "").toMatch(/permission denied/i);
    });
  });

  describe("#3 direct writes blocked, reads preserved", () => {
    it.each([
      [
        "INSERT",
        `INSERT INTO public.customer_returns (shop_id, product_id, quantity) VALUES ('${SHOP_A}', '${P}', 1)`,
      ],
      ["UPDATE", `UPDATE public.customer_returns SET refund_amount = 99999`],
      ["DELETE", `DELETE FROM public.customer_returns`],
      ["TRUNCATE", `TRUNCATE public.customer_returns`],
    ])("authenticated %s on customer_returns is denied", async (_op, sql) => {
      await db.asUser(U_A);
      expect((await db.tryExec(sql)) ?? "no error").toMatch(
        /permission denied/i,
      );
    });

    it("members still read their shop's returns", async () => {
      const total = (
        await db.one<{ n: number }>(
          `SELECT count(*)::int AS n FROM public.customer_returns WHERE shop_id = '${SHOP_A}'`,
        )
      ).n;
      await db.asUser(U_A);
      const visible = (
        await db.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM public.customer_returns`,
        )
      )[0].n;
      expect(total).toBeGreaterThan(0);
      expect(visible).toBe(total);
    });

    it("members cannot read another shop's returns", async () => {
      await db.asUser(U_A);
      const n = (
        await db.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM public.customer_returns WHERE shop_id = '${SHOP_B}'`,
        )
      )[0].n;
      expect(n).toBe(0);
    });

    it("per-sale return lookup (used by the return modal) still works", async () => {
      await db.asUser(U_A);
      const rows = await db.query(
        `SELECT cr.id, cr.quantity FROM public.customer_returns cr WHERE cr.sale_id = $1`,
        [S_A],
      );
      expect(rows.length).toBeGreaterThan(0);
    });

    it("anon cannot read customer_returns", async () => {
      await db.asUser(null);
      expect(
        (await db.tryExec(`SELECT count(*) FROM public.customer_returns`)) ??
          "ok",
      ).toMatch(/permission denied/i);
    });

    it("only a SELECT policy remains on customer_returns", async () => {
      const pol = await db.one<{ p: string[]; select_only: boolean }>(
        `SELECT array_agg(policyname ORDER BY policyname) AS p, bool_and(cmd = 'SELECT') AS select_only
           FROM pg_policies WHERE tablename = 'customer_returns'`,
      );
      expect(pol.select_only, str(pol)).toBe(true);
      expect(pol.p).toHaveLength(1);
    });
  });

  describe("#5 SECURITY DEFINER search_path", () => {
    it.each(["manage_customer", "process_customer_return"])(
      "%s is SECURITY DEFINER with search_path=public, pg_temp",
      async (name) => {
        const f = await db.one<{
          prosecdef: boolean;
          proconfig: string[] | null;
        }>(`SELECT prosecdef, proconfig FROM pg_proc WHERE proname = $1`, [
          name,
        ]);
        expect(f.prosecdef).toBe(true);
        expect(
          (f.proconfig ?? []).some((c) =>
            /^search_path=public, ?pg_temp$/.test(c),
          ),
          str(f),
        ).toBe(true);
      },
    );

    it("temp-table shadowing cannot redirect the definer function", async () => {
      await db.asAdmin();
      await db.exec(
        `DO $$ BEGIN EXECUTE format('GRANT TEMPORARY ON DATABASE %I TO authenticated', current_database()); END $$`,
      );
      await db.asUser(U_A);
      await db.exec(
        `CREATE TEMP TABLE customer_returns (id uuid, shop_id uuid, idempotency_key text)`,
      );
      const h = await callReturn(
        db,
        ret({ id: ID(130), room_id: R_FRONT, quantity: 1 }),
      );
      const real = await db.one<{ n: number }>(
        `SELECT count(*)::int AS n FROM public.customer_returns WHERE id = '${ID(130)}'`,
      );
      await db.asUser(U_A);
      await db.exec(`DROP TABLE pg_temp.customer_returns`);
      expect(h.error, str(h)).toBeUndefined();
      expect(real.n).toBe(1);
    });
  });

  describe("manage_customer DELETE", () => {
    it("#4 deleting another shop's customer is a no-op", async () => {
      await db.asUser(U_A);
      const err = await db.tryExec(
        `SELECT public.manage_customer('DELETE', '${str({ id: C_B, shop_id: SHOP_A })}'::jsonb)`,
      );
      const still = await db.one<{ n: number }>(
        `SELECT count(*)::int AS n FROM public.customers WHERE id = '${C_B}'`,
      );
      expect(err).toBeNull();
      expect(still.n).toBe(1);
    });

    it("detaches sales and returns, keeps return rows, writes audit", async () => {
      await db.asUser(U_A);
      await db.exec(
        `SELECT public.manage_customer('DELETE', '${str({ id: C_A, shop_id: SHOP_A })}'::jsonb)`,
      );
      const d = await db.one<{
        c: number;
        sale_cust: string | null;
        returns_kept: number;
        returns_linked: number;
        audit: number;
      }>(
        `SELECT (SELECT count(*)::int FROM public.customers WHERE id='${C_A}') AS c,
                (SELECT customer_id FROM public.sales WHERE id='${S_A}') AS sale_cust,
                (SELECT count(*)::int FROM public.customer_returns WHERE sale_id='${S_A}') AS returns_kept,
                (SELECT count(*)::int FROM public.customer_returns WHERE customer_id='${C_A}') AS returns_linked,
                (SELECT count(*)::int FROM public.audit_logs WHERE event_type='CUSTOMER_DELETED') AS audit`,
      );
      expect(d, str(d)).toMatchObject({
        c: 0,
        sale_cust: null,
        returns_linked: 0,
        audit: 1,
      });
      expect(d.returns_kept).toBeGreaterThan(0);
    });
  });

  describe("#2 hard delete of a product that has returns", () => {
    let err: string | null;
    let keptBefore: number;
    beforeAll(async () => {
      keptBefore = (
        await db.one<{ n: number }>(
          `SELECT count(*)::int AS n FROM public.customer_returns WHERE product_id = '${P}'`,
        )
      ).n;
      await db.asAdmin();
      err = await db.tryExec(
        `DELETE FROM public.inventory_movements WHERE product_id = '${P}'; DELETE FROM public.products WHERE id = '${P}'`,
      );
    });
    it("product with returns can be hard-deleted", () =>
      expect(err).toBeNull());
    it("return history is preserved with product_id set to NULL", async () => {
      const k = await db.one<{ n: number; with_product: number }>(
        `SELECT count(*)::int AS n, count(product_id)::int AS with_product
           FROM public.customer_returns WHERE id IN ('${ID(100)}', '${ID(101)}')`,
      );
      expect(keptBefore).toBeGreaterThanOrEqual(2);
      expect(k).toEqual({ n: 2, with_product: 0 });
    });
  });

  it("re-running the latest migration is safe and preserves return rows and counters", async () => {
    const q = `SELECT (SELECT count(*)::int FROM public.customer_returns) AS returns,
                      (SELECT COALESCE(sum(returned_quantity), 0)::int FROM public.sale_items) AS counted`;
    const before = await db.one(q);
    await db.asAdmin();
    const err = await db.tryExec(readMigration(CAP_MIGRATION).sql);
    const after = await db.one(q);
    expect(err).toBeNull();
    expect(after).toEqual(before);
  });
});

// ─── Converge: the original draft was applied first, then the fix ────────────

describe("converge — fixed migration over an already-applied original draft", () => {
  let db: TestDb;
  let err: string | null;
  let c: {
    kept: number;
    nullable: string;
    del_action: string;
    product_fks: number;
    all_policy: number;
  };

  beforeAll(async () => {
    db = await TestDb.create([originalDraft()]);
    await db.asUser(U_A);
    await callReturn(db, ret({ id: ID(200), room_id: R_FRONT, quantity: 1 }));
    await db.asAdmin();
    err = await db.tryExec(readMigration(RETURNS_MIGRATION).sql);
    c = await db.one(
      `SELECT
         (SELECT count(*)::int FROM public.customer_returns WHERE id = '${ID(200)}') AS kept,
         (SELECT is_nullable FROM information_schema.columns
           WHERE table_name = 'customer_returns' AND column_name = 'product_id') AS nullable,
         (SELECT confdeltype FROM pg_constraint WHERE conname = 'customer_returns_product_id_fkey') AS del_action,
         (SELECT count(*)::int FROM pg_constraint
           WHERE conrelid = 'public.customer_returns'::regclass AND contype = 'f'
             AND conkey = ARRAY[(SELECT attnum FROM pg_attribute
                                  WHERE attrelid = 'public.customer_returns'::regclass AND attname = 'product_id')]) AS product_fks,
         (SELECT count(*)::int FROM pg_policies
           WHERE tablename = 'customer_returns' AND policyname = 'customer_returns_all') AS all_policy`,
    );
  });
  afterAll(async () => {
    await db.close();
  });

  it("fixed migration applies over the original draft", () =>
    expect(err).toBeNull());
  it("existing return row preserved", () => expect(c.kept).toBe(1));
  it("product_id becomes nullable with ON DELETE SET NULL (single FK)", () =>
    expect([c.nullable, c.del_action, c.product_fks], str(c)).toEqual([
      "YES",
      "n",
      1,
    ]));
  it("FOR ALL policy removed", () => expect(c.all_policy).toBe(0));
});

// ─── Ordering: every feature migration, in order ─────────────────────────────

describe("ordering — all feature migrations applied in timestamp order", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await TestDb.create(hardenedFeatureMigrations());
  });
  afterAll(async () => {
    await db.close();
  });

  it("runs against the hardened (20261113170000) sync RPC definitions", async () => {
    await assertSyncHardeningLoaded(db);
  });

  it("140000 -> 190000 -> 200000 apply cleanly and add sale_items.room_id / returned_quantity", async () => {
    const col = await db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM information_schema.columns
        WHERE table_name = 'sale_items' AND column_name IN ('room_id', 'returned_quantity')`,
    );
    expect(col.n).toBe(2);
  });

  it("with the final adjust_inventory_level, a return is still counted once", async () => {
    await db.asUser(U_A);
    const r = await callReturn(db, ret({ id: ID(300), room_id: R_BACK }));
    const s = await snapshot(db);
    expect(r.error, str(r)).toBeUndefined();
    expect([s.total, s.level_sum, s.back], str(s)).toEqual([12, 12, 6]);
  });
});

// ─── Transaction safety ───────────────────────────────────────────────────────

describe("transaction safety — a failure before COMMIT rolls back the whole file", () => {
  it.each([
    [
      RETURNS_MIGRATION,
      [] as Migration[],
      `SELECT to_regclass('public.customer_returns') IS NULL AS clean`,
    ],
    [
      ROOM_MIGRATION,
      [readMigration(RETURNS_MIGRATION)],
      `SELECT NOT EXISTS (SELECT 1 FROM information_schema.columns
                           WHERE table_name = 'sale_items' AND column_name = 'room_id') AS clean`,
    ],
    [
      CAP_MIGRATION,
      [readMigration(RETURNS_MIGRATION), readMigration(ROOM_MIGRATION)],
      `SELECT NOT EXISTS (SELECT 1 FROM information_schema.columns
                           WHERE table_name = 'sale_items' AND column_name = 'returned_quantity') AS clean`,
    ],
  ])("%s", async (name, prior, probe) => {
    const db = await TestDb.create(prior);
    try {
      const err = await db.tryExec(
        withInjectedFailureBeforeCommit(readMigration(name).sql),
      );
      const p = await db.one<{ clean: boolean }>(probe);
      expect(err ?? "").toMatch(/division by zero/i);
      expect(p.clean).toBe(true);
    } finally {
      await db.close();
    }
  });
});
