/**
 * 20261113190000: EXECUTE on record_sale and record_customer_payment is
 * limited to authenticated and service_role (PUBLIC and anon revoked).
 *
 * Before it, only the first statement of each body (auth.uid() IS NULL ->
 * 42501 "Unauthenticated") stopped an anonymous REST call. Now the privilege
 * check does, and the function itself is untouched.
 *
 * Proves:
 *   * the "before" state really had PUBLIC / anon EXECUTE (so the test is not
 *     vacuous), and the "after" state does not;
 *   * authenticated and service_role keep EXECUTE, and the signed-in app flow
 *     (sale, payment) still works;
 *   * body, security-definer flag, search_path and signature are byte-for-byte
 *     unchanged, and no OTHER function's privileges moved;
 *   * the file is atomic and safe to run twice.
 *
 * Limit: PGlite does not reproduce Supabase's default privileges, so the real
 * project's effective grants still need the read-only checks listed in the
 * review report.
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
  SHOP_A,
  R_FRONT,
  P,
  C_A,
} from "./harness";

const REVOKE = "20261113190000_revoke_public_execute_sale_and_payment.sql";
const SALE_SIG = "public.record_sale(jsonb,jsonb)";
const PAY_SIG = "public.record_customer_payment(jsonb)";
const OTHER_SIGS = [
  "public.record_inventory_movement(jsonb)",
  "public.record_stock_movement(jsonb)",
  "public.process_customer_return(jsonb)",
  "public.void_sale(uuid,uuid)",
];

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

let db: TestDb;

interface Facts {
  grantees: string[]; // roles holding EXECUTE ("PUBLIC" = everyone)
  definer: boolean;
  config: string[] | null;
  src_md5: string;
  result: string;
  args: string;
}

/** Everything this migration must NOT change, plus who may execute. */
async function facts(sig: string): Promise<Facts> {
  const rows = await db.query<{ grantee: string }>(
    `SELECT COALESCE(r.rolname, 'PUBLIC') AS grantee
       FROM pg_proc p
       CROSS JOIN LATERAL aclexplode(
         COALESCE(p.proacl, acldefault('f', p.proowner))) a
       LEFT JOIN pg_roles r ON r.oid = a.grantee
      WHERE p.oid = '${sig}'::regprocedure AND a.privilege_type = 'EXECUTE'
      ORDER BY 1`,
  );
  const f = (
    await db.query<Omit<Facts, "grantees">>(
      `SELECT p.prosecdef AS definer, p.proconfig AS config,
              md5(p.prosrc) AS src_md5,
              pg_get_function_result(p.oid) AS result,
              pg_get_function_arguments(p.oid) AS args
         FROM pg_proc p WHERE p.oid = '${sig}'::regprocedure`,
    )
  )[0];
  return { grantees: rows.map((r) => r.grantee), ...f };
}

const can = (role: string, sig: string) =>
  db
    .query<{
      ok: boolean;
    }>(`SELECT has_function_privilege('${role}', '${sig}', 'EXECUTE') AS ok`)
    .then((r) => r[0].ok);

async function as(
  user: string | null,
  role: "authenticated" | "anon" | "service_role",
  sql: string,
  params: unknown[],
): Promise<{ id?: string; error?: string }> {
  await db.asAdmin();
  await db.query("SELECT set_config('request.jwt.claim.sub', $1, false)", [
    user ?? "",
  ]);
  await db.exec(`SET ROLE ${role}`);
  try {
    const rows = await db.query<{ id: string }>(sql, params);
    return { id: rows[0]?.id };
  } catch (e) {
    await db.exec("ROLLBACK").catch(() => undefined);
    return { error: (e as Error).message };
  } finally {
    await db.asAdmin();
  }
}

const SALE = "SELECT public.record_sale($1::jsonb, $2::jsonb) AS id";
const PAY = "SELECT public.record_customer_payment($1::jsonb) AS id";
const salePayload = (id: string) =>
  JSON.stringify({
    id,
    shop_id: SHOP_A,
    total_amount: 100,
    amount_paid: 100,
    payment_method: "cash",
  });
const itemPayload = JSON.stringify([
  { product_id: P, room_id: R_FRONT, quantity: 1, unit_price: 100 },
]);
const payPayload = (id: string) =>
  JSON.stringify({ id, shop_id: SHOP_A, customer_id: C_A, amount: 5 });

let before: Record<string, Facts>;
let after: Record<string, Facts>;

beforeAll(async () => {
  db = await TestDb.create(featureMigrations());
  await db.asAdmin();
  await db.exec(SCHEMA_FOR_SYNC_RPCS);
  await db.exec(
    extractFn(
      "018_rpc_security_refactor.sql",
      "CREATE OR REPLACE FUNCTION public.record_customer_payment(",
      "$$ LANGUAGE plpgsql SECURITY DEFINER;",
    ),
  );
  await db.exec(
    readMigration("20261027161500_fix_record_inventory_movement_type_cast.sql")
      .sql,
  );
  await db.exec(
    extractFn(
      "20261008130000_inventory_movements_ledger.sql",
      "CREATE OR REPLACE FUNCTION public.record_stock_movement(",
      "$$ LANGUAGE plpgsql SECURITY DEFINER;",
    ),
  );
  // Everything BEFORE the migration under test.
  for (const m of syncHardeningMigrations()) {
    if (m.name !== REVOKE) await db.exec(m.sql);
  }
  // As deployed today: 019 granted authenticated only, so PUBLIC stands.
  before = {};
  for (const sig of [SALE_SIG, PAY_SIG, ...OTHER_SIGS]) {
    before[sig] = await facts(sig);
  }
  await db.exec(readMigration(REVOKE).sql);
  after = {};
  for (const sig of [SALE_SIG, PAY_SIG, ...OTHER_SIGS]) {
    after[sig] = await facts(sig);
  }
});
afterAll(async () => db?.close());

describe("before the migration (so the test is not vacuous)", () => {
  it("PUBLIC / anon could execute both functions", () => {
    for (const sig of [SALE_SIG, PAY_SIG]) {
      expect(before[sig].grantees, sig).toContain("PUBLIC");
    }
  });
});

describe("after the migration", () => {
  it("only authenticated and service_role (plus the owner) can execute them", () => {
    for (const sig of [SALE_SIG, PAY_SIG]) {
      const g = after[sig].grantees;
      expect(g, sig).not.toContain("PUBLIC");
      expect(g, sig).not.toContain("anon");
      expect(g, sig).toContain("authenticated");
      expect(g, sig).toContain("service_role");
      expect(
        g.filter(
          (r) => !["authenticated", "service_role", "postgres"].includes(r),
        ),
        sig,
      ).toEqual([]);
    }
  });

  it("has_function_privilege agrees for each role", async () => {
    for (const sig of [SALE_SIG, PAY_SIG]) {
      expect(await can("anon", sig), `anon ${sig}`).toBe(false);
      expect(await can("authenticated", sig), `authenticated ${sig}`).toBe(
        true,
      );
      expect(await can("service_role", sig), `service_role ${sig}`).toBe(true);
    }
  });

  it("body, SECURITY DEFINER, search_path, arguments and return type are unchanged", () => {
    for (const sig of [SALE_SIG, PAY_SIG]) {
      const { grantees: _b, ...b } = before[sig];
      const { grantees: _a, ...a } = after[sig];
      expect(a, sig).toEqual(b);
    }
    expect(after[SALE_SIG]).toMatchObject({
      definer: true,
      config: ["search_path=public"],
    });
    expect(after[PAY_SIG]).toMatchObject({
      definer: true,
      config: ["search_path=public, pg_temp"],
    });
  });

  it("no other function's privileges moved", () => {
    for (const sig of OTHER_SIGS) {
      expect(after[sig], sig).toEqual(before[sig]);
    }
  });
});

describe("behaviour after the migration", () => {
  it("an anonymous call is now refused by the privilege check (nothing is read or written)", async () => {
    const sales0 = (
      await db.one<{ n: number }>("SELECT count(*)::int AS n FROM public.sales")
    ).n;
    const s = await as(null, "anon", SALE, [
      salePayload(ID(4000)),
      itemPayload,
    ]);
    const p = await as(null, "anon", PAY, [payPayload(ID(4001))]);
    expect(s.error).toMatch(/permission denied for function record_sale/);
    expect(p.error).toMatch(
      /permission denied for function record_customer_payment/,
    );
    expect(
      (
        await db.one<{ n: number }>(
          "SELECT count(*)::int AS n FROM public.sales",
        )
      ).n,
    ).toBe(sales0);
  });

  it("a signed-in member can still record a sale and a payment", async () => {
    expect(
      await as(U_A, "authenticated", SALE, [
        salePayload(ID(4010)),
        itemPayload,
      ]),
    ).toEqual({ id: ID(4010) });
    expect(await as(U_A, "authenticated", PAY, [payPayload(ID(4011))])).toEqual(
      {
        id: ID(4011),
      },
    );
  });

  it("service_role can still CALL them (the body then refuses: it has no auth.uid())", async () => {
    // A permission error would mean the grant was lost; "Unauthenticated" is
    // the function's own first-statement refusal, reached only if EXECUTE is held.
    const s = await as(null, "service_role", SALE, [
      salePayload(ID(4020)),
      itemPayload,
    ]);
    const p = await as(null, "service_role", PAY, [payPayload(ID(4021))]);
    expect(s.error).toMatch(/Unauthenticated/);
    expect(p.error).toMatch(/Unauthenticated/);
  });
});

describe("the migration file", () => {
  it("is idempotent (a second run changes nothing)", async () => {
    await db.exec(readMigration(REVOKE).sql);
    for (const sig of [SALE_SIG, PAY_SIG]) {
      expect(await facts(sig), sig).toEqual(after[sig]);
    }
  });

  it("is atomic: a failure before COMMIT leaves the privileges as they were", async () => {
    const fresh = await TestDb.create(featureMigrations());
    try {
      await fresh.asAdmin();
      await fresh.exec(SCHEMA_FOR_SYNC_RPCS);
      for (const m of syncHardeningMigrations()) {
        if (m.name !== REVOKE) await fresh.exec(m.sql);
      }
      const err = await fresh.tryExec(
        withInjectedFailureBeforeCommit(readMigration(REVOKE).sql),
      );
      expect(err).toMatch(/division by zero/);
      const stillPublic = await fresh.one<{ ok: boolean }>(
        `SELECT has_function_privilege('anon', '${SALE_SIG}', 'EXECUTE') AS ok`,
      );
      expect(stillPublic.ok).toBe(true);
    } finally {
      await fresh.close();
    }
  });
});
