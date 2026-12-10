/**
 * Regression suite for 20261114120000_atomic_mpesa_payment_confirmation.sql.
 *
 * Runs on a throwaway in-process PGlite (PostgreSQL 16). No network, no real
 * database. The subscription / payment / shop-plan environment is built from
 * the REAL migration files (046, 047, 048, 050, 053, 058, 062,
 * 20260607180000, 20260607181000), then the migration under test is applied.
 *
 * CONCURRENCY: PGlite is a single connection, so true concurrent transactions
 * cannot be run here. "Concurrent / duplicate callback" tests are SEQUENTIAL
 * simulations of what the loser of a race observes: after the first
 * transaction commits, the second one re-reads the row (that is what
 * SELECT ... FOR UPDATE does in PostgreSQL) and must find it already confirmed.
 * Real lock behaviour needs a multi-connection PostgreSQL (see the report).
 */
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const MIGRATIONS_DIR = resolve(__dirname, "../../supabase/migrations");
const FIX = "20261114120000_atomic_mpesa_payment_confirmation.sql";

const ID = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const readMigration = (name: string) =>
  readFileSync(resolve(MIGRATIONS_DIR, name), "utf8").replace(/^﻿/, "");

const U1 = ID(1);
const U2 = ID(2);
const SHOP1 = ID(10);
const SHOP1B = ID(11);
const SHOP2 = ID(12);
const PHONE = "254700000001";

// ─── environment: real migrations on top of a minimal Supabase shell ──────────

const SHELL = `
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN BYPASSRLS;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;

-- tables the subscription migrations attach triggers / read from
CREATE TYPE user_role AS ENUM ('owner', 'staff');
CREATE TABLE public.shops (id uuid PRIMARY KEY, name text, plan text NOT NULL DEFAULT 'free');
CREATE TABLE public.shop_members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id uuid NOT NULL REFERENCES public.shops(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  role user_role NOT NULL DEFAULT 'staff',
  UNIQUE (shop_id, user_id)
);
CREATE TABLE public.profiles (id uuid PRIMARY KEY);
CREATE TABLE public.sales (id uuid PRIMARY KEY, shop_id uuid, created_at timestamptz DEFAULT now());
`;

const SUBSCRIPTION_MIGRATIONS = [
  "046_subscriptions.sql",
  "047_plan_names.sql",
  "048_mpesa_target_plan.sql",
  "050_annual_discount.sql",
  "053_add_ultra_pro_plan.sql",
  "058_sync_shops_plan_and_downgrade_cron.sql",
  "062_trial_phone_and_auto_billing.sql",
  "20260607180000_subscription_billing_cycle.sql",
  "20260607181000_fix_shops_plan_constraint_and_trigger.sql",
];

function environmentSql(): string {
  return [SHELL, ...SUBSCRIPTION_MIGRATIONS.map(readMigration)].join("\n\n");
}

const SEED = `
INSERT INTO auth.users VALUES ('${U1}'), ('${U2}');
INSERT INTO public.shops (id, name) VALUES
  ('${SHOP1}', 'Shop 1'), ('${SHOP1B}', 'Shop 1b'), ('${SHOP2}', 'Shop 2');
INSERT INTO public.shop_members (shop_id, user_id, role) VALUES
  ('${SHOP1}', '${U1}', 'owner'), ('${SHOP1B}', '${U1}', 'owner'),
  ('${SHOP2}', '${U2}', 'owner');
`;

class Db {
  constructor(readonly pg: PGlite) {}

  static async create(opts: { fix?: boolean } = {}): Promise<Db> {
    const db = new Db(new PGlite());
    await db.exec(environmentSql());
    await db.exec(SEED);
    if (opts.fix !== false) await db.exec(readMigration(FIX));
    return db;
  }

  async exec(sql: string): Promise<void> {
    try {
      await this.pg.exec(sql);
    } catch (e) {
      await this.pg.exec("ROLLBACK").catch(() => undefined);
      throw e;
    }
  }

  async tryExec(sql: string): Promise<string | null> {
    try {
      await this.exec(sql);
      return null;
    } catch (e) {
      return (e as Error).message;
    }
  }

  async q<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<T[]> {
    return (await this.pg.query<T>(sql, params)).rows;
  }

  async asOwner(): Promise<void> {
    await this.pg.exec("RESET ROLE");
  }
  async asService(): Promise<void> {
    await this.pg.exec("RESET ROLE");
    await this.pg.exec("SET ROLE service_role");
  }
  async asRole(role: "anon" | "authenticated"): Promise<void> {
    await this.pg.exec("RESET ROLE");
    await this.pg.exec(`SET ROLE ${role}`);
  }

  /** Seed a subscription for `user` and return its id. */
  async seedSub(
    user: string,
    over: {
      status?: string;
      planName?: string;
      periodEnd?: string | null;
      trialEnds?: string | null;
    } = {},
  ): Promise<string> {
    await this.asOwner();
    const rows = await this.q<{ id: string }>(
      `INSERT INTO public.subscriptions (user_id, plan_id, status, trial_ends_at, current_period_end)
       SELECT $1, sp.id, $2, $3::timestamptz, $4::timestamptz
         FROM public.subscription_plans sp WHERE sp.name = $5
       RETURNING id`,
      [
        user,
        over.status ?? "trial",
        over.trialEnds ?? null,
        over.periodEnd ?? null,
        over.planName ?? "trial",
      ],
    );
    return rows[0].id;
  }

  /** Seed a pending payment (what /api/subscription/initiate stores). */
  async seedPayment(
    user: string,
    subId: string | null,
    over: Partial<{
      checkout: string;
      amount: number;
      phone: string;
      plan: string;
      cycle: string;
      status: string;
      resultCode: number | null;
      receipt: string | null;
    }> = {},
  ): Promise<string> {
    await this.asOwner();
    const rows = await this.q<{ id: string }>(
      `INSERT INTO public.mpesa_payments
         (user_id, subscription_id, checkout_request_id, amount_kes, phone_number,
          status, target_plan_name, billing_cycle, result_code, mpesa_receipt_number)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [
        user,
        subId,
        over.checkout ?? "ws_CO_1",
        over.amount ?? 1000,
        over.phone ?? PHONE,
        over.status ?? "pending",
        over.plan ?? "pro",
        over.cycle ?? "monthly",
        over.resultCode ?? null,
        over.receipt ?? null,
      ],
    );
    return rows[0].id;
  }

  /** Call the function as the service role (the only role allowed to). */
  async callback(
    a: {
      checkout?: string;
      code?: number | null;
      desc?: string;
      receipt?: string | null;
      amount?: number | null;
      phone?: string | null;
    } = {},
  ): Promise<{ outcome: string } & Record<string, unknown>> {
    await this.asService();
    const rows = await this.q<{
      r: { outcome: string } & Record<string, unknown>;
    }>(`SELECT public.process_mpesa_callback($1,$2,$3,$4,$5,$6) AS r`, [
      a.checkout ?? "ws_CO_1",
      a.code === undefined ? 0 : a.code,
      a.desc ?? "The service request is processed successfully.",
      a.receipt === undefined ? "RCP0000001" : a.receipt,
      a.amount === undefined ? 1000 : a.amount,
      a.phone === undefined ? PHONE : a.phone,
    ]);
    return rows[0].r;
  }

  async payment(checkout = "ws_CO_1") {
    await this.asOwner();
    return (
      await this.q<{
        status: string;
        mpesa_receipt_number: string | null;
        result_code: number | null;
        result_desc: string | null;
        completed_at: string | null;
      }>(
        `SELECT status, mpesa_receipt_number, result_code, result_desc, completed_at
            FROM public.mpesa_payments WHERE checkout_request_id = $1`,
        [checkout],
      )
    )[0];
  }

  async sub(user: string) {
    await this.asOwner();
    return (
      await this.q<{
        status: string;
        plan: string;
        billing_cycle: string;
        current_period_end: string | null;
        days_ahead: number | null;
      }>(
        `SELECT s.status, sp.name AS plan, s.billing_cycle, s.current_period_end::text AS current_period_end,
                EXTRACT(EPOCH FROM (s.current_period_end - now())) / 86400 AS days_ahead
           FROM public.subscriptions s JOIN public.subscription_plans sp ON sp.id = s.plan_id
          WHERE s.user_id = $1`,
        [user],
      )
    )[0];
  }

  async shopPlans(user: string): Promise<string[]> {
    await this.asOwner();
    return (
      await this.q<{ plan: string }>(
        `SELECT sh.plan FROM public.shops sh
           JOIN public.shop_members m ON m.shop_id = sh.id
          WHERE m.user_id = $1 AND m.role = 'owner' ORDER BY sh.id`,
        [user],
      )
    ).map((r) => r.plan);
  }
}

let db: Db;
afterEach(async () => {
  await db?.pg.close().catch(() => undefined);
});

const near = (n: number | null, target: number, tol = 0.01) =>
  n !== null && Math.abs(Number(n) - target) < tol;

// ─── the defect: reproduced with the OLD three-step flow ──────────────────────

describe("the defect (old route flow, reproduced in SQL)", () => {
  it("marks the payment completed, then a failure in activation leaves it completed with an inactive subscription that nothing retries", async () => {
    db = await Db.create({ fix: false });
    const subId = await db.seedSub(U1);
    await db.seedPayment(U1, subId);
    await db.asOwner();

    // step 1 of the old route: its own committed statement
    await db.exec(
      `UPDATE public.mpesa_payments SET status = 'completed', mpesa_receipt_number = 'RCP0000001'
        WHERE checkout_request_id = 'ws_CO_1' AND status = 'pending'`,
    );
    // step 2 fails (here: a failing shop sync, as when the database is unhealthy)
    await db.exec(`
      CREATE FUNCTION boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'activation failed'; END $$;
      CREATE TRIGGER trg_boom BEFORE UPDATE ON public.subscriptions FOR EACH ROW EXECUTE FUNCTION boom();`);
    const err = await db.tryExec(
      `UPDATE public.subscriptions SET status = 'active', current_period_end = now() + interval '30 days' WHERE id = '${subId}'`,
    );
    expect(err).toMatch(/activation failed/);

    // the customer paid, the system says so, and nothing is active
    expect((await db.payment()).status).toBe("completed");
    expect((await db.sub(U1)).status).toBe("trial");
    // Daraja's retry cannot repair it: the old guard only matched 'pending'
    await db.exec(`DROP TRIGGER trg_boom ON public.subscriptions`);
    await db.exec(
      `UPDATE public.mpesa_payments SET status = 'completed' WHERE checkout_request_id = 'ws_CO_1' AND status = 'pending'`,
    );
    expect((await db.sub(U1)).status).toBe("trial");
  });
});

// ─── success ──────────────────────────────────────────────────────────────────

describe("successful payment", () => {
  it("completes the payment, activates the subscription and updates the shop plans, together", async () => {
    db = await Db.create();
    const subId = await db.seedSub(U1);
    await db.seedPayment(U1, subId);

    const r = await db.callback();
    expect(r.outcome).toBe("activated");
    expect(r.subscription_id).toBe(subId);

    const p = await db.payment();
    expect(p).toMatchObject({
      status: "completed",
      mpesa_receipt_number: "RCP0000001",
      result_code: 0,
    });
    expect(p.completed_at).not.toBeNull();

    const s = await db.sub(U1);
    expect(s).toMatchObject({
      status: "active",
      plan: "pro",
      billing_cycle: "monthly",
    });
    expect(near(s.days_ahead, 30)).toBe(true);
    // shop plans through the existing trigger, in the same transaction
    expect(await db.shopPlans(U1)).toEqual(["pro", "pro"]);
    // another user's shops are untouched
    expect(await db.shopPlans(U2)).toEqual(["free"]);
  });

  it("annual ultra_pro payments add 365 days and set the ultra_pro plan", async () => {
    db = await Db.create();
    const subId = await db.seedSub(U1);
    await db.seedPayment(U1, subId, {
      plan: "ultra_pro",
      cycle: "annual",
      amount: 24000,
    });
    expect((await db.callback({ amount: 24000 })).outcome).toBe("activated");
    const s = await db.sub(U1);
    expect(s).toMatchObject({
      status: "active",
      plan: "ultra_pro",
      billing_cycle: "annual",
    });
    expect(near(s.days_ahead, 365)).toBe(true);
    expect(await db.shopPlans(U1)).toEqual(["ultra_pro", "ultra_pro"]);
  });

  it("an unknown target plan name falls back to pro (as the route did)", async () => {
    db = await Db.create();
    const subId = await db.seedSub(U1);
    await db.seedPayment(U1, subId, { plan: "enterprise" });
    expect((await db.callback()).outcome).toBe("activated");
    expect((await db.sub(U1)).plan).toBe("pro");
  });

  it("accepts the same phone in another notation and an integral amount", async () => {
    db = await Db.create();
    const subId = await db.seedSub(U1);
    await db.seedPayment(U1, subId);
    expect(
      (await db.callback({ phone: "+254 700-000 001", amount: 1000.0 }))
        .outcome,
    ).toBe("activated");
  });

  it("a payment with no subscription_id falls back to the payer's own subscription", async () => {
    db = await Db.create();
    await db.seedSub(U1);
    await db.seedPayment(U1, null);
    expect((await db.callback()).outcome).toBe("activated");
    expect((await db.sub(U1)).status).toBe("active");
  });
});

// ─── existing active subscriptions ────────────────────────────────────────────

describe("existing subscription periods", () => {
  it("an active subscription is extended from its current end, not from now", async () => {
    db = await Db.create();
    const subId = await db.seedSub(U1, {
      status: "active",
      planName: "pro",
      periodEnd: new Date(Date.now() + 10 * 86_400_000).toISOString(),
    });
    await db.seedPayment(U1, subId);
    await db.callback();
    expect(near((await db.sub(U1)).days_ahead, 40, 0.05)).toBe(true);
  });

  it("a lapsed subscription starts again from now", async () => {
    db = await Db.create();
    const subId = await db.seedSub(U1, {
      status: "expired",
      planName: "pro",
      periodEnd: new Date(Date.now() - 20 * 86_400_000).toISOString(),
    });
    await db.seedPayment(U1, subId);
    await db.callback();
    const s = await db.sub(U1);
    expect(s.status).toBe("active");
    expect(near(s.days_ahead, 30)).toBe(true);
  });

  it("two DIFFERENT payments each add one period; the same payment never adds twice", async () => {
    db = await Db.create();
    const subId = await db.seedSub(U1);
    await db.seedPayment(U1, subId, { checkout: "ws_A" });
    await db.seedPayment(U1, subId, { checkout: "ws_B" });
    await db.callback({ checkout: "ws_A", receipt: "RCP_A" });
    await db.callback({ checkout: "ws_B", receipt: "RCP_B" });
    expect(near((await db.sub(U1)).days_ahead, 60, 0.05)).toBe(true);
    await db.callback({ checkout: "ws_A", receipt: "RCP_A" });
    await db.callback({ checkout: "ws_B", receipt: "RCP_B" });
    expect(near((await db.sub(U1)).days_ahead, 60, 0.05)).toBe(true);
  });
});

// ─── duplicates, concurrency (SIMULATED), ordering ────────────────────────────

describe("duplicate and out-of-order callbacks", () => {
  it("a repeated successful callback neither re-activates nor extends the period a second time", async () => {
    db = await Db.create();
    const subId = await db.seedSub(U1);
    await db.seedPayment(U1, subId);
    expect((await db.callback()).outcome).toBe("activated");
    const afterFirst = await db.sub(U1);
    const paymentFirst = await db.payment();

    for (let i = 0; i < 5; i++) {
      expect((await db.callback()).outcome).toBe("already_processed");
    }
    const after = await db.sub(U1);
    expect(after.current_period_end).toBe(afterFirst.current_period_end);
    expect(await db.payment()).toEqual(paymentFirst);
  });

  it("SIMULATED concurrency: the callback that lost the race finds the payment already confirmed and changes nothing", async () => {
    db = await Db.create();
    const subId = await db.seedSub(U1);
    await db.seedPayment(U1, subId);
    // Both callbacks are "in flight". The first transaction commits...
    const winner = await db.callback();
    const periodAfterWinner = (await db.sub(U1)).current_period_end;
    // ...and the second, which had to wait on the row lock, now re-reads it.
    const loser = await db.callback();
    expect(winner.outcome).toBe("activated");
    expect(loser.outcome).toBe("already_processed");
    expect((await db.sub(U1)).current_period_end).toBe(periodAfterWinner);
  });

  it("the whole confirmation is one statement-level transaction: a duplicate call in the same transaction cannot double-extend", async () => {
    db = await Db.create();
    const subId = await db.seedSub(U1);
    await db.seedPayment(U1, subId);
    await db.asService();
    await db.exec(`BEGIN;
      SELECT public.process_mpesa_callback('ws_CO_1', 0, 'ok', 'RCP0000001', 1000, '${PHONE}');
      SELECT public.process_mpesa_callback('ws_CO_1', 0, 'ok', 'RCP0000001', 1000, '${PHONE}');
      COMMIT;`);
    expect(near((await db.sub(U1)).days_ahead, 30)).toBe(true);
  });

  it("a callback for an already-completed payment (row completed before it arrives) changes nothing", async () => {
    db = await Db.create();
    const subId = await db.seedSub(U1, {
      status: "active",
      planName: "pro",
      periodEnd: new Date(Date.now() + 5 * 86_400_000).toISOString(),
    });
    await db.seedPayment(U1, subId, {
      status: "completed",
      receipt: "RCP_OLD",
      resultCode: 0,
    });
    const before = await db.sub(U1);
    expect((await db.callback({ receipt: "RCP_OLD" })).outcome).toBe(
      "already_processed",
    );
    expect((await db.sub(U1)).current_period_end).toBe(
      before.current_period_end,
    );
  });

  it("a callback for an unknown checkout request changes nothing", async () => {
    db = await Db.create();
    const subId = await db.seedSub(U1);
    await db.seedPayment(U1, subId);
    for (const checkout of ["ws_does_not_exist", "", "   "]) {
      expect((await db.callback({ checkout })).outcome).toBe("unknown_payment");
    }
    expect((await db.payment()).status).toBe("pending");
    expect((await db.sub(U1)).status).toBe("trial");
  });

  it("a failure callback marks a pending payment failed once and never touches the subscription", async () => {
    db = await Db.create();
    const subId = await db.seedSub(U1);
    await db.seedPayment(U1, subId);
    const r = await db.callback({
      code: 1032,
      desc: "Request cancelled by user",
      receipt: null,
      amount: null,
      phone: null,
    });
    expect(r.outcome).toBe("failed_recorded");
    expect(await db.payment()).toMatchObject({
      status: "failed",
      result_code: 1032,
    });
    expect((await db.sub(U1)).status).toBe("trial");
    expect(
      (
        await db.callback({
          code: 1032,
          receipt: null,
          amount: null,
          phone: null,
        })
      ).outcome,
    ).toBe("already_processed");
  });

  it("OUT OF ORDER: a late failure callback never downgrades a completed payment", async () => {
    db = await Db.create();
    const subId = await db.seedSub(U1);
    await db.seedPayment(U1, subId);
    await db.callback();
    const r = await db.callback({
      code: 1,
      desc: "late failure",
      receipt: null,
      amount: null,
      phone: null,
    });
    expect(r.outcome).toBe("already_processed");
    expect((await db.payment()).status).toBe("completed");
    expect((await db.sub(U1)).status).toBe("active");
  });

  it("OUT OF ORDER: a success after Daraja itself reported failure is refused (contradiction), not activated", async () => {
    db = await Db.create();
    const subId = await db.seedSub(U1);
    await db.seedPayment(U1, subId);
    await db.callback({
      code: 1,
      desc: "failed",
      receipt: null,
      amount: null,
      phone: null,
    });
    const r = await db.callback();
    expect(r.outcome).toBe("conflicting_result");
    expect((await db.sub(U1)).status).toBe("trial");
    expect((await db.payment()).status).toBe("failed");
  });

  it("OUT OF ORDER: a success after OUR side marked it failed (no Daraja result) is still honoured", async () => {
    db = await Db.create();
    const subId = await db.seedSub(U1);
    await db.seedPayment(U1, subId, { status: "failed", resultCode: null });
    expect((await db.callback()).outcome).toBe("activated");
    expect((await db.sub(U1)).status).toBe("active");
  });

  it("a malformed callback without a result code changes nothing", async () => {
    db = await Db.create();
    const subId = await db.seedSub(U1);
    await db.seedPayment(U1, subId);
    expect((await db.callback({ code: null })).outcome).toBe(
      "invalid_callback",
    );
    expect((await db.payment()).status).toBe("pending");
  });
});

// ─── validation against stored server-side data ───────────────────────────────

describe("the callback is checked against what the server stored", () => {
  it.each([
    ["too little", 999],
    ["too much", 1001],
    ["fractional", 1000.5],
    ["zero", 0],
    ["negative", -1000],
  ])(
    "rejects an amount that is %s and leaves everything pending",
    async (_n, amount) => {
      db = await Db.create();
      const subId = await db.seedSub(U1);
      await db.seedPayment(U1, subId);
      const r = await db.callback({ amount });
      expect(r.outcome).toBe("amount_mismatch");
      expect(await db.payment()).toMatchObject({
        status: "pending",
        mpesa_receipt_number: null,
        result_desc: "held: amount_mismatch",
      });
      expect((await db.sub(U1)).status).toBe("trial");
      expect(await db.shopPlans(U1)).toEqual(["free", "free"]);
    },
  );

  it.each([
    ["another number", "254711111111"],
    ["a prefix of the number", "2547000000"],
    ["the number with an extra digit", "2547000000011"],
  ])("rejects %s", async (_n, phone) => {
    db = await Db.create();
    const subId = await db.seedSub(U1);
    await db.seedPayment(U1, subId);
    const r = await db.callback({ phone });
    expect(r.outcome).toBe("phone_mismatch");
    expect((await db.payment()).status).toBe("pending");
    expect((await db.sub(U1)).status).toBe("trial");
  });

  it.each([
    ["no receipt", { receipt: null }],
    ["a blank receipt", { receipt: "   " }],
    ["no amount", { amount: null }],
    ["no phone", { phone: null }],
    ["a phone with no digits at all", { phone: "********" }],
  ])("holds a success callback with %s as invalid", async (_n, over) => {
    db = await Db.create();
    const subId = await db.seedSub(U1);
    await db.seedPayment(U1, subId);
    const r = await db.callback(over);
    expect(r.outcome).toBe("invalid_callback");
    expect((await db.payment()).status).toBe("pending");
    expect((await db.sub(U1)).status).toBe("trial");
  });

  it("a payment whose subscription belongs to ANOTHER user is refused", async () => {
    db = await Db.create();
    const other = await db.seedSub(U2);
    await db.seedSub(U1);
    await db.seedPayment(U1, other); // payment says U1, subscription is U2's
    const r = await db.callback();
    expect(r.outcome).toBe("subscription_mismatch");
    expect((await db.sub(U2)).status).toBe("trial");
    expect((await db.sub(U1)).status).toBe("trial");
    expect((await db.payment()).status).toBe("pending");
    expect(await db.shopPlans(U2)).toEqual(["free"]);
  });

  it("a payer with no subscription at all is refused", async () => {
    db = await Db.create();
    await db.seedPayment(U1, null);
    expect((await db.callback()).outcome).toBe("subscription_mismatch");
    expect((await db.payment()).status).toBe("pending");
  });

  it("a missing or inactive target plan is refused", async () => {
    db = await Db.create();
    const subId = await db.seedSub(U1);
    await db.seedPayment(U1, subId);
    await db.asOwner();
    await db.exec(
      `UPDATE public.subscription_plans SET is_active = false WHERE name = 'pro'`,
    );
    expect((await db.callback()).outcome).toBe("plan_not_found");
    expect((await db.payment()).status).toBe("pending");
    expect((await db.sub(U1)).status).toBe("trial");
  });
});

// ─── duplicate receipts ───────────────────────────────────────────────────────

describe("duplicate M-Pesa receipt numbers", () => {
  it("a receipt already used by another payment is refused and the second payment stays pending", async () => {
    db = await Db.create();
    const s1 = await db.seedSub(U1);
    const s2 = await db.seedSub(U2);
    await db.seedPayment(U1, s1, { checkout: "ws_1" });
    await db.seedPayment(U2, s2, { checkout: "ws_2" });
    expect(
      (await db.callback({ checkout: "ws_1", receipt: "SAMEREC" })).outcome,
    ).toBe("activated");
    const r = await db.callback({ checkout: "ws_2", receipt: "SAMEREC" });
    expect(r.outcome).toBe("duplicate_receipt");
    expect(await db.payment("ws_2")).toMatchObject({
      status: "pending",
      mpesa_receipt_number: null,
    });
    expect((await db.sub(U2)).status).toBe("trial");
    expect(await db.shopPlans(U2)).toEqual(["free"]);
  });

  it("the unique index is a database-level backstop", async () => {
    db = await Db.create();
    const s1 = await db.seedSub(U1);
    await db.seedPayment(U1, s1, { checkout: "ws_1", receipt: "REC1" });
    const err = await db.tryExec(
      `INSERT INTO public.mpesa_payments (user_id, subscription_id, checkout_request_id, amount_kes, phone_number, mpesa_receipt_number)
       VALUES ('${U1}', '${s1}', 'ws_x', 1000, '${PHONE}', 'REC1')`,
    );
    expect(err).toMatch(/uq_mpesa_payments_receipt|duplicate key/i);
    // many payments without a receipt are fine (partial index)
    await db.exec(`INSERT INTO public.mpesa_payments (user_id, checkout_request_id, amount_kes, phone_number)
                   VALUES ('${U1}', 'p1', 1, '1'), ('${U1}', 'p2', 1, '1')`);
  });

  it("if the receipt is taken between the check and the write, the index stops it and the call reports duplicate_receipt", async () => {
    db = await Db.create();
    const s1 = await db.seedSub(U1);
    const s2 = await db.seedSub(U2);
    await db.seedPayment(U1, s1, { checkout: "ws_1" });
    await db.seedPayment(U2, s2, { checkout: "ws_2" });
    await db.asOwner();
    // Simulates another transaction committing the same receipt just before our
    // UPDATE (the pre-check cannot see it): a trigger plants the conflicting row.
    await db.exec(`
      CREATE FUNCTION plant_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.checkout_request_id = 'ws_2' AND NEW.status = 'completed' THEN
          UPDATE public.mpesa_payments SET mpesa_receipt_number = NEW.mpesa_receipt_number
           WHERE checkout_request_id = 'ws_1';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER trg_plant BEFORE UPDATE ON public.mpesa_payments
        FOR EACH ROW EXECUTE FUNCTION plant_receipt();`);
    const r = await db.callback({ checkout: "ws_2", receipt: "RACEREC" });
    expect(r.outcome).toBe("duplicate_receipt");
    expect((await db.sub(U2)).status).toBe("trial");
    expect(await db.shopPlans(U2)).toEqual(["free"]);
  });
});

// ─── activation failure: complete rollback ────────────────────────────────────

describe("failed activation rolls everything back", () => {
  it("a failure while updating the subscription leaves the payment PENDING (not completed) and the subscription untouched", async () => {
    db = await Db.create();
    const subId = await db.seedSub(U1);
    await db.seedPayment(U1, subId);
    await db.asOwner();
    await db.exec(`
      CREATE FUNCTION boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'subscription write failed'; END $$;
      CREATE TRIGGER trg_boom BEFORE UPDATE ON public.subscriptions FOR EACH ROW EXECUTE FUNCTION boom();`);
    await db.asService();
    const err = await db.tryExec(
      `SELECT public.process_mpesa_callback('ws_CO_1', 0, 'ok', 'RCP0000001', 1000, '${PHONE}')`,
    );
    expect(err).toMatch(/subscription write failed/);
    expect(await db.payment()).toMatchObject({
      status: "pending",
      mpesa_receipt_number: null,
      result_code: null,
    });
    expect((await db.payment()).completed_at).toBeNull();
    expect((await db.sub(U1)).status).toBe("trial");
  });

  it("a failure in the shop-plan update (after BOTH writes) rolls the payment and the subscription back too", async () => {
    db = await Db.create();
    const subId = await db.seedSub(U1);
    await db.seedPayment(U1, subId);
    await db.asOwner();
    await db.exec(`
      CREATE FUNCTION boom_shop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'shop write failed'; END $$;
      CREATE TRIGGER trg_boom_shop BEFORE UPDATE ON public.shops FOR EACH ROW EXECUTE FUNCTION boom_shop();`);
    await db.asService();
    const err = await db.tryExec(
      `SELECT public.process_mpesa_callback('ws_CO_1', 0, 'ok', 'RCP0000001', 1000, '${PHONE}')`,
    );
    expect(err).toMatch(/shop write failed/);
    expect(await db.payment()).toMatchObject({
      status: "pending",
      mpesa_receipt_number: null,
    });
    const s = await db.sub(U1);
    expect(s).toMatchObject({ status: "trial", plan: "trial" });
    expect(s.current_period_end).toBeNull();
    expect(await db.shopPlans(U1)).toEqual(["free", "free"]);
  });

  it("after the fault is fixed, Daraja's retry completes the very same payment (no stuck 'completed' state)", async () => {
    db = await Db.create();
    const subId = await db.seedSub(U1);
    await db.seedPayment(U1, subId);
    await db.asOwner();
    await db.exec(`
      CREATE FUNCTION boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'transient'; END $$;
      CREATE TRIGGER trg_boom BEFORE UPDATE ON public.subscriptions FOR EACH ROW EXECUTE FUNCTION boom();`);
    await db.asService();
    await db.tryExec(
      `SELECT public.process_mpesa_callback('ws_CO_1', 0, 'ok', 'RCP0000001', 1000, '${PHONE}')`,
    );
    await db.asOwner();
    await db.exec(`DROP TRIGGER trg_boom ON public.subscriptions`);
    expect((await db.callback()).outcome).toBe("activated");
    expect((await db.sub(U1)).status).toBe("active");
    expect(await db.shopPlans(U1)).toEqual(["pro", "pro"]);
  });
});

// ─── privileges and function hygiene ──────────────────────────────────────────

describe("function privileges", () => {
  it("only service_role can execute it", async () => {
    db = await Db.create();
    const subId = await db.seedSub(U1);
    await db.seedPayment(U1, subId);
    for (const role of ["anon", "authenticated"] as const) {
      await db.asRole(role);
      const err = await db.tryExec(
        `SELECT public.process_mpesa_callback('ws_CO_1', 0, 'ok', 'R', 1000, '${PHONE}')`,
      );
      expect(err, role).toMatch(/permission denied/i);
    }
    expect((await db.payment()).status).toBe("pending");
    expect((await db.callback()).outcome).toBe("activated");
  });

  it("is SECURITY DEFINER with a pinned search_path", async () => {
    db = await Db.create();
    await db.asOwner();
    const row = (
      await db.q<{ secdef: boolean; cfg: string[] | null }>(
        `SELECT prosecdef AS secdef, proconfig AS cfg FROM pg_proc
          WHERE proname = 'process_mpesa_callback' AND pronamespace = 'public'::regnamespace`,
      )
    )[0];
    expect(row.secdef).toBe(true);
    expect(row.cfg).toContain("search_path=pg_catalog, public");
  });

  it("users still cannot write their own payments or subscriptions directly (RLS read-only)", async () => {
    db = await Db.create();
    const subId = await db.seedSub(U1);
    await db.seedPayment(U1, subId);
    await db.asRole("authenticated");
    await db.exec(`SELECT set_config('request.jwt.claim.sub', '${U1}', false)`);
    const rows = await db.q(`SELECT 1 FROM public.mpesa_payments`);
    expect(rows.length).toBe(1); // may read their own
    await db.exec(`SELECT set_config('request.jwt.claim.sub', '${U1}', false)`);
    const upd = await db.q(
      `UPDATE public.mpesa_payments SET status = 'completed' RETURNING id`,
    );
    expect(upd).toHaveLength(0); // no UPDATE policy: no row is writable
  });
});

// ─── the migration itself ─────────────────────────────────────────────────────

describe("the migration", () => {
  const sql = () => readMigration(FIX);
  const objects = async () => {
    await db.asOwner();
    const fn = await db.q(
      `SELECT 1 FROM pg_proc WHERE proname = 'process_mpesa_callback' AND pronamespace = 'public'::regnamespace`,
    );
    const ix = await db.q(
      `SELECT 1 FROM pg_indexes WHERE indexname = 'uq_mpesa_payments_receipt'`,
    );
    return { fn: fn.length, ix: ix.length };
  };

  it("can be applied twice (re-runnable)", async () => {
    db = await Db.create();
    await db.exec(sql());
    expect(await objects()).toEqual({ fn: 1, ix: 1 });
  });

  it("is atomic: a failure before COMMIT leaves neither the function nor the index", async () => {
    db = await Db.create({ fix: false });
    const broken = sql().replace(/\nCOMMIT;\s*$/, "\nSELECT 1/0;\nCOMMIT;\n");
    expect(broken).not.toBe(sql());
    expect(await db.tryExec(broken)).toMatch(/division by zero/);
    expect(await objects()).toEqual({ fn: 0, ix: 0 });
  });

  it("refuses to apply when the shop-plan trigger is missing, creating nothing", async () => {
    db = await Db.create({ fix: false });
    await db.asOwner();
    await db.exec(`DROP TRIGGER trg_sync_shops_plan ON public.subscriptions`);
    expect(await db.tryExec(sql())).toMatch(/trg_sync_shops_plan is missing/);
    expect(await objects()).toEqual({ fn: 0, ix: 0 });
  });

  it("fails cleanly (and creates nothing) if two existing payments already share a receipt", async () => {
    db = await Db.create({ fix: false });
    const s1 = await db.seedSub(U1);
    await db.seedPayment(U1, s1, { checkout: "a", receipt: "DUP" });
    await db.seedPayment(U1, s1, { checkout: "b", receipt: "DUP" });
    expect(await db.tryExec(sql())).toMatch(
      /duplicate key|could not create unique index/i,
    );
    expect(await objects()).toEqual({ fn: 0, ix: 0 });
  });
});
