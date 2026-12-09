/**
 * Regression suite for 20261114150000_mpesa_verification_and_expiry_race.sql.
 *
 *   H1  activation requires a VERIFIED Daraja result (the database refuses
 *       without one) and the old ungated function is gone;
 *   M1  expire_stale_subscriptions() cannot overwrite a payment confirmed
 *       while it runs;
 *   M2  push_state, unresolved-push uniqueness and matching of a verified
 *       callback to the single unresolved push.
 *
 * Runs on in-process PGlite (PostgreSQL 16) on the REAL migration files. No
 * network, no real database.
 *
 * CONCURRENCY: PGlite has one connection. The expiry-race test reproduces the
 * old defect deterministically by having a trigger renew another subscription
 * in the middle of the sweep (what a payment committing mid-sweep does), and
 * shows the new function leaves it alone. That proves the row re-check logic;
 * it does NOT prove PostgreSQL's lock-wait / re-check behaviour under real
 * concurrent transactions, which needs a multi-connection PostgreSQL.
 */
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const MIGRATIONS_DIR = resolve(__dirname, "../../supabase/migrations");
const ATOMIC = "20261114120000_atomic_mpesa_payment_confirmation.sql";
const FIX = "20261114150000_mpesa_verification_and_expiry_race.sql";

const ID = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const readMigration = (name: string) =>
  readFileSync(resolve(MIGRATIONS_DIR, name), "utf8").replace(/^﻿/, "");

const U1 = ID(1);
const U2 = ID(2);
const U3 = ID(3);
const SHOP1 = ID(10);
const SHOP2 = ID(11);
const SHOP3 = ID(12);
const PHONE = "254700000001";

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

const BASE_MIGRATIONS = [
  "046_subscriptions.sql",
  "047_plan_names.sql",
  "048_mpesa_target_plan.sql",
  "050_annual_discount.sql",
  "053_add_ultra_pro_plan.sql",
  "058_sync_shops_plan_and_downgrade_cron.sql",
  "062_trial_phone_and_auto_billing.sql",
  "064_expire_cancelled_subs.sql",
  "20260607180000_subscription_billing_cycle.sql",
  "20260607181000_fix_shops_plan_constraint_and_trigger.sql",
];

const SEED = `
INSERT INTO auth.users VALUES ('${U1}'), ('${U2}'), ('${U3}');
INSERT INTO public.shops (id, name) VALUES
  ('${SHOP1}', 'Shop 1'), ('${SHOP2}', 'Shop 2'), ('${SHOP3}', 'Shop 3');
INSERT INTO public.shop_members (shop_id, user_id, role) VALUES
  ('${SHOP1}', '${U1}', 'owner'), ('${SHOP2}', '${U2}', 'owner'), ('${SHOP3}', '${U3}', 'owner');
`;

type Stage = "old" | "atomic" | "new";

class Db {
  constructor(readonly pg: PGlite) {}

  /** old = through 064 only; atomic = + 20261114120000; new = + the migration under test */
  static async create(stage: Stage = "new"): Promise<Db> {
    const db = new Db(new PGlite());
    await db.exec([SHELL, ...BASE_MIGRATIONS.map(readMigration)].join("\n\n"));
    await db.exec(SEED);
    if (stage !== "old") await db.exec(readMigration(ATOMIC));
    if (stage === "new") await db.exec(readMigration(FIX));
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
  async asOwner() {
    await this.pg.exec("RESET ROLE");
  }
  async asService() {
    await this.pg.exec("RESET ROLE");
    await this.pg.exec("SET ROLE service_role");
  }
  async asRole(role: "anon" | "authenticated") {
    await this.pg.exec("RESET ROLE");
    await this.pg.exec(`SET ROLE ${role}`);
  }

  async seedSub(
    user: string,
    over: {
      status?: string;
      planName?: string;
      periodEnd?: string | null;
      trialEnds?: string | null;
      override?: boolean;
    } = {},
  ): Promise<string> {
    await this.asOwner();
    return (
      await this.q<{ id: string }>(
        `INSERT INTO public.subscriptions (user_id, plan_id, status, trial_ends_at, current_period_end, is_admin_override)
         SELECT $1, sp.id, $2, $3::timestamptz, $4::timestamptz, $6
           FROM public.subscription_plans sp WHERE sp.name = $5
         RETURNING id`,
        [
          user,
          over.status ?? "trial",
          over.trialEnds ?? null,
          over.periodEnd ?? null,
          over.planName ?? "trial",
          over.override ?? false,
        ],
      )
    )[0].id;
  }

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
      pushState: string;
      merchant: string | null;
      ageMinutes: number;
    }> = {},
  ): Promise<string> {
    await this.asOwner();
    return (
      await this.q<{ id: string }>(
        `INSERT INTO public.mpesa_payments
           (user_id, subscription_id, checkout_request_id, amount_kes, phone_number, status,
            target_plan_name, billing_cycle, result_code, mpesa_receipt_number, push_state,
            merchant_request_id, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, now() - make_interval(mins => $13))
         RETURNING id`,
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
          over.pushState ?? "accepted",
          over.merchant ?? null,
          over.ageMinutes ?? 0,
        ],
      )
    )[0].id;
  }

  /** Call confirm_mpesa_payment as the service role. */
  async confirm(
    a: {
      checkout?: string;
      verified?: number | null;
      merchant?: string | null;
      desc?: string;
      receipt?: string | null;
      amount?: number | null;
      phone?: string | null;
      noCallback?: boolean;
    } = {},
  ): Promise<{ outcome: string } & Record<string, unknown>> {
    await this.asService();
    const cb = !a.noCallback;
    return (
      await this.q<{ r: { outcome: string } & Record<string, unknown> }>(
        `SELECT public.confirm_mpesa_payment($1,$2,$3,$4,$5,$6,$7) AS r`,
        [
          a.checkout ?? "ws_CO_1",
          a.verified === undefined ? 0 : a.verified,
          a.merchant === undefined ? null : a.merchant,
          a.desc ?? "The service request is processed successfully.",
          cb ? (a.receipt === undefined ? "RCP0000001" : a.receipt) : null,
          cb ? (a.amount === undefined ? 1000 : a.amount) : null,
          cb ? (a.phone === undefined ? PHONE : a.phone) : null,
        ],
      )
    )[0].r;
  }

  async locate(
    checkout: string,
    amount: number | null = 1000,
    phone: string | null = PHONE,
  ) {
    await this.asService();
    return (
      await this.q<{ r: { state: string } }>(
        `SELECT public.locate_mpesa_payment($1,$2,$3) AS r`,
        [checkout, amount, phone],
      )
    )[0].r;
  }

  async payment(checkout = "ws_CO_1") {
    await this.asOwner();
    return (
      await this.q<{
        id: string;
        status: string;
        push_state: string;
        checkout_request_id: string;
        merchant_request_id: string | null;
        mpesa_receipt_number: string | null;
        result_code: number | null;
        result_desc: string | null;
        verified_at: string | null;
        verified_result_code: number | null;
      }>(
        `SELECT id, status, push_state, checkout_request_id, merchant_request_id, mpesa_receipt_number,
                 result_code, result_desc, verified_at, verified_result_code
            FROM public.mpesa_payments WHERE checkout_request_id = $1`,
        [checkout],
      )
    )[0];
  }

  async paymentById(id: string) {
    await this.asOwner();
    return (
      await this.q<{
        status: string;
        push_state: string;
        checkout_request_id: string;
        result_code: number | null;
        result_desc: string | null;
      }>(
        `SELECT status, push_state, checkout_request_id, result_code, result_desc FROM public.mpesa_payments WHERE id = $1`,
        [id],
      )
    )[0];
  }

  async sub(user: string) {
    await this.asOwner();
    return (
      await this.q<{
        status: string;
        plan: string;
        days_ahead: number | null;
        period_end: string | null;
      }>(
        `SELECT s.status, sp.name AS plan, s.current_period_end::text AS period_end,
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
        `SELECT sh.plan FROM public.shops sh JOIN public.shop_members m ON m.shop_id = sh.id
          WHERE m.user_id = $1 AND m.role = 'owner' ORDER BY sh.id`,
        [user],
      )
    ).map((r) => r.plan);
  }

  async sweep(): Promise<number> {
    await this.asService();
    return (
      await this.q<{ n: number }>(
        `SELECT public.expire_stale_subscriptions() AS n`,
      )
    )[0].n;
  }
}

let db: Db;
afterEach(async () => {
  await db?.pg.close().catch(() => undefined);
});
const near = (n: number | null, target: number, tol = 0.05) =>
  n !== null && Math.abs(Number(n) - target) < tol;
const DAY = 86_400_000;
const inDays = (d: number) => new Date(Date.now() + d * DAY).toISOString();

// ─── H1: the verification gate ───────────────────────────────────────────────

describe("H1: activation needs a verified Daraja result", () => {
  it("an UNVERIFIED call changes nothing, whatever the callback says", async () => {
    db = await Db.create();
    const s = await db.seedSub(U1);
    await db.seedPayment(U1, s);
    const r = await db.confirm({ verified: null });
    expect(r.outcome).toBe("unverified");
    expect(await db.payment()).toMatchObject({
      status: "pending",
      mpesa_receipt_number: null,
      verified_at: null,
    });
    expect((await db.sub(U1)).status).toBe("trial");
    expect(await db.shopPlans(U1)).toEqual(["free"]);
  });

  it("a verified success with a matching callback activates and records the verification", async () => {
    db = await Db.create();
    const s = await db.seedSub(U1);
    await db.seedPayment(U1, s);
    const r = await db.confirm({ merchant: null });
    expect(r.outcome).toBe("activated");
    expect(await db.payment()).toMatchObject({
      status: "completed",
      mpesa_receipt_number: "RCP0000001",
      verified_result_code: 0,
    });
    expect((await db.payment()).verified_at).not.toBeNull();
    expect(await db.sub(U1)).toMatchObject({ status: "active", plan: "pro" });
    expect(near((await db.sub(U1)).days_ahead, 30)).toBe(true);
    expect(await db.shopPlans(U1)).toEqual(["pro"]);
  });

  it("a callback that CLAIMS success but is verified as failed activates nothing and records the failure", async () => {
    db = await Db.create();
    const s = await db.seedSub(U1);
    await db.seedPayment(U1, s);
    // forged "success" callback; Daraja's query says the customer cancelled (1032)
    const r = await db.confirm({
      verified: 1032,
      desc: "Request cancelled by user",
    });
    expect(r.outcome).toBe("failed_recorded");
    expect(await db.payment()).toMatchObject({
      status: "failed",
      result_code: 1032,
      verified_result_code: 1032,
    });
    expect((await db.sub(U1)).status).toBe("trial");
    expect(await db.shopPlans(U1)).toEqual(["free"]);
  });

  it("verified success with NO callback (reconciliation) activates on Daraja's word alone, receipt stays empty", async () => {
    db = await Db.create();
    const s = await db.seedSub(U1);
    await db.seedPayment(U1, s);
    const r = await db.confirm({ noCallback: true, merchant: "mr_1" });
    expect(r.outcome).toBe("activated");
    expect(await db.payment()).toMatchObject({
      status: "completed",
      mpesa_receipt_number: null,
    });
    expect((await db.sub(U1)).status).toBe("active");
  });

  it.each([
    ["amount only", { receipt: null, phone: null }],
    ["receipt only", { amount: null, phone: null }],
    ["phone only", { receipt: null, amount: null }],
  ])("a PARTIAL callback (%s) is held, not trusted", async (_n, over) => {
    db = await Db.create();
    const s = await db.seedSub(U1);
    await db.seedPayment(U1, s);
    expect((await db.confirm(over)).outcome).toBe("invalid_callback");
    expect((await db.payment()).status).toBe("pending");
    expect((await db.sub(U1)).status).toBe("trial");
  });

  it("callback amount and phone are still checked against the stored payment, even when Daraja verified success", async () => {
    db = await Db.create();
    const s = await db.seedSub(U1);
    await db.seedPayment(U1, s);
    expect((await db.confirm({ amount: 1 })).outcome).toBe("amount_mismatch");
    expect((await db.confirm({ phone: "254711111111" })).outcome).toBe(
      "phone_mismatch",
    );
    expect((await db.sub(U1)).status).toBe("trial");
    // the held payment can still be settled by reconciliation (no callback data)
    expect((await db.confirm({ noCallback: true })).outcome).toBe("activated");
  });

  it("a receipt already used by another payment is held", async () => {
    db = await Db.create();
    const s1 = await db.seedSub(U1);
    const s2 = await db.seedSub(U2);
    await db.seedPayment(U1, s1, { checkout: "ws_1" });
    await db.seedPayment(U2, s2, { checkout: "ws_2" });
    expect(
      (await db.confirm({ checkout: "ws_1", receipt: "DUP" })).outcome,
    ).toBe("activated");
    expect(
      (await db.confirm({ checkout: "ws_2", receipt: "DUP" })).outcome,
    ).toBe("duplicate_receipt");
    expect((await db.sub(U2)).status).toBe("trial");
  });

  it("Daraja's MerchantRequestID must match the one stored for this payment", async () => {
    db = await Db.create();
    const s = await db.seedSub(U1);
    await db.seedPayment(U1, s, { merchant: "mr_ours" });
    expect((await db.confirm({ merchant: "mr_someone_elses" })).outcome).toBe(
      "merchant_mismatch",
    );
    expect((await db.sub(U1)).status).toBe("trial");
    expect((await db.confirm({ merchant: "mr_ours" })).outcome).toBe(
      "activated",
    );
  });

  it("a missing merchant id on either side does not block a verified payment", async () => {
    db = await Db.create();
    const s = await db.seedSub(U1);
    await db.seedPayment(U1, s, { merchant: null });
    expect((await db.confirm({ merchant: "mr_x" })).outcome).toBe("activated");
  });

  it("repeating a verified success never extends the period twice", async () => {
    db = await Db.create();
    const s = await db.seedSub(U1);
    await db.seedPayment(U1, s);
    await db.confirm();
    const end = (await db.sub(U1)).period_end;
    for (let i = 0; i < 4; i++)
      expect((await db.confirm()).outcome).toBe("already_processed");
    expect((await db.sub(U1)).period_end).toBe(end);
  });

  it("a verified failure never downgrades a completed payment", async () => {
    db = await Db.create();
    const s = await db.seedSub(U1);
    await db.seedPayment(U1, s);
    await db.confirm();
    expect((await db.confirm({ verified: 1 })).outcome).toBe(
      "already_processed",
    );
    expect((await db.payment()).status).toBe("completed");
  });

  it("a success after a Daraja-verified failure is a contradiction, held; after OUR local failure it is honoured", async () => {
    db = await Db.create();
    const s1 = await db.seedSub(U1);
    const s2 = await db.seedSub(U2);
    await db.seedPayment(U1, s1, { checkout: "ws_a" });
    await db.seedPayment(U2, s2, {
      checkout: "ws_b",
      status: "failed",
      resultCode: null,
    });
    await db.confirm({ checkout: "ws_a", verified: 1037 });
    expect((await db.confirm({ checkout: "ws_a", verified: 0 })).outcome).toBe(
      "conflicting_result",
    );
    expect((await db.confirm({ checkout: "ws_b", verified: 0 })).outcome).toBe(
      "activated",
    );
  });

  it("the old UNGATED function no longer exists", async () => {
    db = await Db.create();
    await db.asService();
    const err = await db.tryExec(
      `SELECT public.process_mpesa_callback('ws_CO_1', 0, 'ok', 'R', 1000, '${PHONE}')`,
    );
    expect(err).toMatch(/does not exist/i);
  });

  it("only service_role can execute the new functions", async () => {
    db = await Db.create();
    for (const role of ["anon", "authenticated"] as const) {
      await db.asRole(role);
      for (const call of [
        `SELECT public.confirm_mpesa_payment('x', 0, NULL, 'd', NULL, NULL, NULL)`,
        `SELECT public.locate_mpesa_payment('x', 1, '1')`,
        `SELECT public.expire_unresolved_mpesa_pushes(NULL, 15)`,
        `SELECT public.expire_stale_subscriptions()`,
      ]) {
        expect(await db.tryExec(call), `${role}: ${call}`).toMatch(
          /permission denied/i,
        );
      }
    }
    await db.asService();
    expect(
      await db.tryExec(`SELECT public.locate_mpesa_payment('x', 1, '1')`),
    ).toBeNull();
  });

  it("rolls the verification and the activation back together if the shop-plan update fails", async () => {
    db = await Db.create();
    const s = await db.seedSub(U1);
    await db.seedPayment(U1, s);
    await db.asOwner();
    await db.exec(`
      CREATE FUNCTION boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'shop write failed'; END $$;
      CREATE TRIGGER trg_boom BEFORE UPDATE ON public.shops FOR EACH ROW EXECUTE FUNCTION boom();`);
    await db.asService();
    const err = await db.tryExec(
      `SELECT public.confirm_mpesa_payment('ws_CO_1', 0, NULL, 'ok', 'RCP0000001', 1000, '${PHONE}')`,
    );
    expect(err).toMatch(/shop write failed/);
    expect(await db.payment()).toMatchObject({
      status: "pending",
      verified_at: null,
      mpesa_receipt_number: null,
    });
    expect((await db.sub(U1)).status).toBe("trial");
  });
});

// ─── M2: unresolved pushes and correlation ────────────────────────────────────

describe("M2: unresolved pushes", () => {
  it("existing rows default to push_state 'accepted'", async () => {
    db = await Db.create();
    const s = await db.seedSub(U1);
    await db.asOwner();
    await db.exec(
      `INSERT INTO public.mpesa_payments (user_id, subscription_id, checkout_request_id, amount_kes, phone_number)
       VALUES ('${U1}', '${s}', 'legacy', 1000, '${PHONE}')`,
    );
    expect((await db.payment("legacy")).push_state).toBe("accepted");
  });

  it("a user can have only ONE unresolved push; accepted/failed/rejected rows do not count", async () => {
    db = await Db.create();
    const s = await db.seedSub(U1);
    await db.seedPayment(U1, s, { checkout: "p1", pushState: "ambiguous" });
    const err = await db.tryExec(
      `INSERT INTO public.mpesa_payments (user_id, subscription_id, checkout_request_id, amount_kes, phone_number, push_state)
       VALUES ('${U1}', '${s}', 'p2', 1000, '${PHONE}', 'initiating')`,
    );
    expect(err).toMatch(/uq_mpesa_one_unresolved_push_per_user|duplicate key/);
    // these may coexist with it
    await db.seedPayment(U1, s, { checkout: "a1", pushState: "accepted" });
    await db.seedPayment(U1, s, { checkout: "a2", pushState: "accepted" });
    await db.seedPayment(U1, s, {
      checkout: "f1",
      pushState: "ambiguous",
      status: "failed",
    });
    await db.seedPayment(U1, s, {
      checkout: "r1",
      pushState: "rejected",
      status: "failed",
    });
    // another user is independent
    const s2 = await db.seedSub(U2);
    await db.seedPayment(U2, s2, { checkout: "u2", pushState: "initiating" });
  });

  it("expire_unresolved_mpesa_pushes expires only stale, unresolved, pending pushes", async () => {
    db = await Db.create();
    const s1 = await db.seedSub(U1);
    const s2 = await db.seedSub(U2);
    const s3 = await db.seedSub(U3);
    await db.seedPayment(U1, s1, {
      checkout: "stale",
      pushState: "ambiguous",
      ageMinutes: 30,
    });
    await db.seedPayment(U2, s2, {
      checkout: "fresh",
      pushState: "ambiguous",
      ageMinutes: 2,
    });
    await db.seedPayment(U3, s3, {
      checkout: "accepted_old",
      pushState: "accepted",
      ageMinutes: 600,
    });
    await db.asService();
    const n = (
      await db.q<{ n: number }>(
        `SELECT public.expire_unresolved_mpesa_pushes(NULL, 15) AS n`,
      )
    )[0].n;
    expect(n).toBe(1);
    expect(await db.payment("stale")).toMatchObject({
      status: "failed",
      result_code: null,
    });
    expect((await db.payment("stale")).result_desc).toMatch(/expired/);
    expect((await db.payment("fresh")).status).toBe("pending");
    expect((await db.payment("accepted_old")).status).toBe("pending");
    // the user is no longer blocked
    await db.seedPayment(U1, s1, {
      checkout: "retry",
      pushState: "initiating",
    });
  });

  it("expiry can be limited to one user", async () => {
    db = await Db.create();
    const s1 = await db.seedSub(U1);
    const s2 = await db.seedSub(U2);
    await db.seedPayment(U1, s1, {
      checkout: "a",
      pushState: "ambiguous",
      ageMinutes: 60,
    });
    await db.seedPayment(U2, s2, {
      checkout: "b",
      pushState: "ambiguous",
      ageMinutes: 60,
    });
    await db.asService();
    await db.q(`SELECT public.expire_unresolved_mpesa_pushes('${U1}', 15)`);
    expect((await db.payment("a")).status).toBe("failed");
    expect((await db.payment("b")).status).toBe("pending");
  });
});

describe("M2: a verified callback for an id we do not know is matched to the one unresolved push", () => {
  it.each(["ambiguous", "initiating"])(
    "adopts the real checkout id of a %s push and activates",
    async (pushState) => {
      db = await Db.create();
      const s = await db.seedSub(U1);
      const id = await db.seedPayment(U1, s, {
        checkout: "placeholder-uuid",
        pushState,
      });
      const r = await db.confirm({
        checkout: "ws_CO_REAL",
        merchant: "mr_real",
      });
      expect(r.outcome).toBe("activated");
      expect(await db.paymentById(id)).toMatchObject({
        status: "completed",
        push_state: "accepted",
        checkout_request_id: "ws_CO_REAL",
      });
      expect((await db.sub(U1)).status).toBe("active");
    },
  );

  it("also matches a push our side already EXPIRED locally (result_code NULL): the money did move", async () => {
    db = await Db.create();
    const s = await db.seedSub(U1);
    const id = await db.seedPayment(U1, s, {
      checkout: "placeholder",
      pushState: "ambiguous",
      status: "failed",
      resultCode: null,
      ageMinutes: 45,
    });
    expect((await db.confirm({ checkout: "ws_LATE" })).outcome).toBe(
      "activated",
    );
    expect((await db.paymentById(id)).checkout_request_id).toBe("ws_LATE");
  });

  it.each([
    [
      "no unresolved push at all (the only pending push is already accepted)",
      () => ({}),
      "accepted",
    ],
    ["a different amount", () => ({ amount: 999 }), "ambiguous"],
    ["a different phone", () => ({ phone: "254722222222" }), "ambiguous"],
  ])("%s -> unknown_payment, nothing changes", async (_n, over, pushState) => {
    db = await Db.create();
    const s = await db.seedSub(U1);
    const id = await db.seedPayment(U1, s, {
      checkout: "placeholder",
      pushState,
    });
    const r = await db.confirm({ checkout: "ws_NEW", ...(over() as object) });
    expect(r.outcome).toBe("unknown_payment");
    expect(await db.paymentById(id)).toMatchObject({
      status: "pending",
      checkout_request_id: "placeholder",
    });
    expect((await db.sub(U1)).status).toBe("trial");
  });

  it("an unresolved push older than 2 hours is not matched", async () => {
    db = await Db.create();
    const s = await db.seedSub(U1);
    await db.seedPayment(U1, s, {
      checkout: "old",
      pushState: "ambiguous",
      ageMinutes: 150,
    });
    expect((await db.confirm({ checkout: "ws_NEW" })).outcome).toBe(
      "unknown_payment",
    );
  });

  it("a push that Daraja itself reported failed (result_code set) is never a candidate", async () => {
    db = await Db.create();
    const s = await db.seedSub(U1);
    await db.seedPayment(U1, s, {
      checkout: "x",
      pushState: "ambiguous",
      status: "failed",
      resultCode: 1032,
    });
    expect((await db.confirm({ checkout: "ws_NEW" })).outcome).toBe(
      "unknown_payment",
    );
  });

  it("two equally matching unresolved pushes are NOT guessed: ambiguous_candidates, nothing changes", async () => {
    db = await Db.create();
    const s1 = await db.seedSub(U1);
    const s2 = await db.seedSub(U2);
    await db.seedPayment(U1, s1, { checkout: "c1", pushState: "ambiguous" });
    await db.seedPayment(U2, s2, { checkout: "c2", pushState: "ambiguous" });
    const r = await db.confirm({ checkout: "ws_NEW" });
    expect(r.outcome).toBe("ambiguous_candidates");
    expect((await db.payment("c1")).status).toBe("pending");
    expect((await db.payment("c2")).status).toBe("pending");
    expect((await db.sub(U1)).status).toBe("trial");
    expect((await db.sub(U2)).status).toBe("trial");
  });

  it("only a verified SUCCESS is ever matched; a verified failure or an unverified call for an unknown id does nothing", async () => {
    db = await Db.create();
    const s = await db.seedSub(U1);
    const id = await db.seedPayment(U1, s, {
      checkout: "placeholder",
      pushState: "ambiguous",
    });
    expect(
      (await db.confirm({ checkout: "ws_NEW", verified: 1032 })).outcome,
    ).toBe("unknown_payment");
    expect(
      (await db.confirm({ checkout: "ws_NEW", verified: null })).outcome,
    ).toBe("unverified");
    expect(await db.paymentById(id)).toMatchObject({
      status: "pending",
      checkout_request_id: "placeholder",
    });
  });

  it("a reconciliation call without callback data cannot match an unknown id", async () => {
    db = await Db.create();
    const s = await db.seedSub(U1);
    await db.seedPayment(U1, s, {
      checkout: "placeholder",
      pushState: "ambiguous",
    });
    expect(
      (await db.confirm({ checkout: "ws_NEW", noCallback: true })).outcome,
    ).toBe("unknown_payment");
  });

  it("if activation fails after the match, the match is rolled back too", async () => {
    db = await Db.create();
    const s = await db.seedSub(U1);
    const id = await db.seedPayment(U1, s, {
      checkout: "placeholder",
      pushState: "ambiguous",
    });
    await db.asOwner();
    await db.exec(`
      CREATE FUNCTION boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'activation failed'; END $$;
      CREATE TRIGGER trg_boom BEFORE UPDATE ON public.subscriptions FOR EACH ROW EXECUTE FUNCTION boom();`);
    await db.asService();
    const err = await db.tryExec(
      `SELECT public.confirm_mpesa_payment('ws_NEW', 0, 'mr', 'ok', 'RCP', 1000, '${PHONE}')`,
    );
    expect(err).toMatch(/activation failed/);
    expect(await db.paymentById(id)).toMatchObject({
      status: "pending",
      push_state: "ambiguous",
      checkout_request_id: "placeholder",
    });
  });
});

describe("locate_mpesa_payment", () => {
  it("reports final, verify, candidates and unknown", async () => {
    db = await Db.create();
    const s1 = await db.seedSub(U1);
    const s2 = await db.seedSub(U2);
    const s3 = await db.seedSub(U3);
    await db.seedPayment(U1, s1, {
      checkout: "done",
      status: "completed",
      resultCode: 0,
    });
    await db.seedPayment(U2, s2, { checkout: "open" });
    await db.seedPayment(U3, s3, {
      checkout: "ph",
      pushState: "ambiguous",
      amount: 777,
    });
    expect((await db.locate("done")).state).toBe("final");
    expect((await db.locate("open")).state).toBe("verify");
    expect((await db.locate("ws_X", 777, PHONE)).state).toBe("candidates");
    expect((await db.locate("ws_X", 1000, PHONE)).state).toBe("unknown");
    expect((await db.locate("ws_X", null, null)).state).toBe("unknown");
  });
});

// ─── M1: expiry race ──────────────────────────────────────────────────────────

const RACE_HOOK = `
CREATE FUNCTION renew_b_mid_sweep() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- stands in for a payment confirmation committing while the sweep is running:
  -- when the sweep expires A, subscription B is renewed
  IF OLD.user_id = '${U1}' AND NEW.status = 'expired' THEN
    UPDATE public.subscriptions
       SET status = 'active',
           current_period_end = now() + interval '30 days',
           plan_id = (SELECT id FROM public.subscription_plans WHERE name = 'pro')
     WHERE user_id = '${U2}';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_race BEFORE UPDATE ON public.subscriptions
  FOR EACH ROW EXECUTE FUNCTION renew_b_mid_sweep();`;

async function seedTwoStale(d: Db) {
  const past = inDays(-1);
  await d.seedSub(U1, { status: "active", planName: "pro", periodEnd: past });
  await d.seedSub(U2, { status: "active", planName: "pro", periodEnd: past });
  await d.asOwner();
  await d.exec(RACE_HOOK);
}

describe("M1: expire_stale_subscriptions and a payment confirmed mid-sweep", () => {
  it("REPRODUCES THE OLD DEFECT: the 064 function expires a subscription renewed while it ran", async () => {
    db = await Db.create("atomic"); // 064 definition, not the fix
    await seedTwoStale(db);
    await db.sweep();
    const b = await db.sub(U2);
    // B was renewed by the hook, then overwritten with 'expired' by the old loop
    expect(b.status).toBe("expired");
  });

  it("the fixed function leaves a subscription that was renewed mid-sweep alone", async () => {
    db = await Db.create("new");
    await seedTwoStale(db);
    const expired = await db.sweep();
    expect((await db.sub(U1)).status).toBe("expired");
    const b = await db.sub(U2);
    expect(b.status).toBe("active");
    expect(near(b.days_ahead, 30, 0.1)).toBe(true);
    expect(await db.shopPlans(U2)).toEqual(["pro"]);
    expect(expired).toBe(1); // only A was actually expired
  });

  it("the same guard protects trial and cancelled subscriptions", async () => {
    db = await Db.create("new");
    await db.seedSub(U1, {
      status: "cancelled",
      planName: "pro",
      periodEnd: inDays(-2),
    });
    await db.seedSub(U2, {
      status: "cancelled",
      planName: "pro",
      periodEnd: inDays(-2),
    });
    await db.asOwner();
    await db.exec(RACE_HOOK);
    await db.sweep();
    expect((await db.sub(U1)).status).toBe("expired");
    expect((await db.sub(U2)).status).toBe("active");
  });

  it("normal expiry is unchanged", async () => {
    db = await Db.create("new");
    await db.seedSub(U1, {
      status: "active",
      planName: "pro",
      periodEnd: inDays(-1),
    });
    await db.seedSub(U2, {
      status: "active",
      planName: "pro",
      periodEnd: inDays(10),
    });
    await db.seedSub(U3, {
      status: "trial",
      planName: "pro",
      trialEnds: inDays(-3),
    });
    const n = await db.sweep();
    expect(n).toBe(2);
    expect((await db.sub(U1)).status).toBe("expired");
    expect((await db.sub(U2)).status).toBe("active");
    expect((await db.sub(U3)).status).toBe("expired");
    expect(await db.shopPlans(U1)).toEqual(["free"]);
    expect(await db.shopPlans(U2)).toEqual(["pro"]);
  });

  it("still skips admin overrides, free-plan trials, recent trials and unlapsed cancellations", async () => {
    db = await Db.create("new");
    await db.seedSub(U1, {
      status: "active",
      planName: "pro",
      periodEnd: inDays(-5),
      override: true,
    });
    await db.seedSub(U2, {
      status: "trial",
      planName: "trial",
      trialEnds: inDays(-30),
    });
    await db.seedSub(U3, {
      status: "trial",
      planName: "pro",
      trialEnds: new Date(Date.now() - 3600_000).toISOString(),
    });
    expect(await db.sweep()).toBe(0);
    expect((await db.sub(U1)).status).toBe("active");
    expect((await db.sub(U2)).status).toBe("trial");
    expect((await db.sub(U3)).status).toBe("trial");
  });

  it("a payment confirmed just before the sweep is not expired", async () => {
    db = await Db.create("new");
    const s = await db.seedSub(U1, {
      status: "expired",
      planName: "pro",
      periodEnd: inDays(-40),
    });
    await db.seedPayment(U1, s);
    await db.confirm();
    expect(await db.sweep()).toBe(0);
    expect((await db.sub(U1)).status).toBe("active");
  });
});

// ─── the migration ────────────────────────────────────────────────────────────

describe("the migration", () => {
  const sql = () => readMigration(FIX);

  it("can be applied twice", async () => {
    db = await Db.create("new");
    await db.exec(sql());
    await db.asOwner();
    const fn = await db.q(
      `SELECT 1 FROM pg_proc WHERE proname = 'confirm_mpesa_payment'`,
    );
    expect(fn).toHaveLength(1);
  });

  it("is atomic: a failure before COMMIT leaves no new object and keeps the old function", async () => {
    db = await Db.create("atomic");
    const broken = sql().replace(/\nCOMMIT;\s*$/, "\nSELECT 1/0;\nCOMMIT;\n");
    expect(broken).not.toBe(sql());
    expect(await db.tryExec(broken)).toMatch(/division by zero/);
    await db.asOwner();
    const names = await db.q<{ proname: string }>(
      `SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace
        AND proname IN ('confirm_mpesa_payment','locate_mpesa_payment','expire_unresolved_mpesa_pushes','process_mpesa_callback')`,
    );
    expect(names.map((n) => n.proname)).toEqual(["process_mpesa_callback"]);
    const col = await db.q(
      `SELECT 1 FROM information_schema.columns WHERE table_name = 'mpesa_payments' AND column_name = 'push_state'`,
    );
    expect(col).toHaveLength(0);
  });

  it("refuses to apply before 20261114120000", async () => {
    db = await Db.create("old");
    expect(await db.tryExec(sql())).toMatch(/apply 20261114120000/);
  });

  it("applies over existing pending and completed payments without changing them (legacy rows become 'accepted')", async () => {
    db = await Db.create("atomic"); // the schema BEFORE push_state exists
    await db.asOwner();
    const s = (
      await db.q<{ id: string }>(
        `INSERT INTO public.subscriptions (user_id, plan_id, status)
         SELECT '${U1}', id, 'trial' FROM public.subscription_plans WHERE name = 'trial' RETURNING id`,
      )
    )[0].id;
    await db.exec(`
      INSERT INTO public.mpesa_payments (user_id, subscription_id, checkout_request_id, amount_kes, phone_number, status, mpesa_receipt_number)
      VALUES ('${U1}', '${s}', 'old_pending',   1000, '${PHONE}', 'pending',   NULL),
             ('${U1}', '${s}', 'old_pending_2', 1000, '${PHONE}', 'pending',   NULL),
             ('${U1}', '${s}', 'old_done',      1000, '${PHONE}', 'completed', 'REC_OLD'),
             ('${U1}', '${s}', 'old_failed',    1000, '${PHONE}', 'failed',    NULL)`);
    await db.exec(sql());
    await db.asOwner();
    const rows = await db.q<{
      checkout_request_id: string;
      status: string;
      push_state: string;
    }>(
      `SELECT checkout_request_id, status, push_state FROM public.mpesa_payments ORDER BY checkout_request_id`,
    );
    expect(rows).toEqual([
      {
        checkout_request_id: "old_done",
        status: "completed",
        push_state: "accepted",
      },
      {
        checkout_request_id: "old_failed",
        status: "failed",
        push_state: "accepted",
      },
      {
        checkout_request_id: "old_pending",
        status: "pending",
        push_state: "accepted",
      },
      {
        checkout_request_id: "old_pending_2",
        status: "pending",
        push_state: "accepted",
      },
    ]);
  });

  it("the unresolved-push index cannot be broken by existing data (they all become 'accepted')", async () => {
    db = await Db.create("new");
    await db.asOwner();
    const idx = await db.q(
      `SELECT 1 FROM pg_indexes WHERE indexname = 'uq_mpesa_one_unresolved_push_per_user'`,
    );
    expect(idx).toHaveLength(1);
  });
});
