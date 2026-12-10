/**
 * PGlite (PostgreSQL 16) regression & invariant suite for Phase A (Hardened):
 *   - 20261120000000_phase_a_subscription_expand.sql
 *   - 20261120000100_phase_a_concurrent_indexes.sql
 *   - 20261120000200_phase_a_entitlement_resolvers.sql
 *
 * Built on top of the REAL subscription migrations (046 through 20261114150000)
 * so every constraint, trigger, RLS policy, and legacy compatibility path is
 * verified against real PostgreSQL semantics.
 */
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  shopEntitlementSchema,
  userEntitlementSchema,
} from "../../src/lib/subscription/entitlement";

const MIGRATIONS_DIR = resolve(__dirname, "../../supabase/migrations");
const readMigration = (name: string) =>
  readFileSync(resolve(MIGRATIONS_DIR, name), "utf8").replace(/^\uFEFF/, "");

const ID = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const U_OWNER = ID(1);
const U_STAFF = ID(2);
const U_OTHER = ID(3);
const U_NO_SUB = ID(4);
const U_CO_OWNER = ID(5);
const U_LATE_SMALL_UUID = "00000000-0000-4000-8000-000000000000";
const U_EARLY_LARGE_UUID = "00000000-0000-4000-8000-000000000099";
const SHOP_1 = ID(10);
const SHOP_2 = ID(11);
const SHOP_OTHER = ID(12);
const SHOP_COOWNED = ID(13);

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
CREATE TABLE public.shops (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  address text,
  plan text NOT NULL DEFAULT 'free',
  deleted_at timestamptz,
  deleted_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.shop_members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id uuid NOT NULL REFERENCES public.shops(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  role user_role NOT NULL DEFAULT 'staff',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (shop_id, user_id)
);
CREATE TABLE public.profiles (id uuid PRIMARY KEY);
CREATE TABLE public.products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id uuid NOT NULL,
  is_archived boolean NOT NULL DEFAULT false
);
CREATE TABLE public.sales (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id uuid NOT NULL,
  status text DEFAULT 'completed',
  created_at timestamptz NOT NULL DEFAULT now()
);
`;

const BASE_MIGRATIONS = [
  "046_subscriptions.sql",
  "047_plan_names.sql",
  "048_mpesa_target_plan.sql",
  "050_annual_discount.sql",
  "053_add_ultra_pro_plan.sql",
  "058_sync_shops_plan_and_downgrade_cron.sql",
  "062_trial_phone_and_auto_billing.sql",
  "063_production_fixes.sql",
  "064_expire_cancelled_subs.sql",
  "20260602114709_app_settings_trial_control.sql",
  "20260607180000_subscription_billing_cycle.sql",
  "20260607181000_fix_shops_plan_constraint_and_trigger.sql",
  "20261114120000_atomic_mpesa_payment_confirmation.sql",
  "20261114150000_mpesa_verification_and_expiry_race.sql",
];

const PHASE_A_MIGRATIONS = [
  "20261120000000_phase_a_subscription_expand.sql",
  "20261120000100_phase_a_concurrent_indexes.sql",
  "20261120000200_phase_a_entitlement_resolvers.sql",
];

const SEED = `
INSERT INTO auth.users VALUES
  ('${U_OWNER}'), ('${U_STAFF}'), ('${U_OTHER}'),
  ('${U_NO_SUB}'), ('${U_CO_OWNER}'),
  ('${U_LATE_SMALL_UUID}'), ('${U_EARLY_LARGE_UUID}');
INSERT INTO public.shops (id, name) VALUES
  ('${SHOP_1}', 'Owner Main Shop'),
  ('${SHOP_OTHER}', 'Other Shop'),
  ('${SHOP_COOWNED}', 'Co-Owned Shop');
INSERT INTO public.shop_members (shop_id, user_id, role, created_at) VALUES
  ('${SHOP_1}', '${U_OWNER}', 'owner', '2026-01-01T00:00:00Z'),
  ('${SHOP_1}', '${U_CO_OWNER}', 'owner', '2026-02-01T00:00:00Z'),
  ('${SHOP_1}', '${U_STAFF}', 'staff', '2026-03-01T00:00:00Z'),
  ('${SHOP_OTHER}', '${U_OTHER}', 'owner', '2026-01-01T00:00:00Z'),
  -- Early owner has a LARGER UUID; late owner has a SMALLER UUID (tests created_at ASC)
  ('${SHOP_COOWNED}', '${U_EARLY_LARGE_UUID}', 'owner', '2026-01-01T00:00:00Z'),
  ('${SHOP_COOWNED}', '${U_LATE_SMALL_UUID}', 'owner', '2026-06-01T00:00:00Z');
`;

interface EntRow {
  user_id?: string | null;
  shop_id?: string;
  billing_owner_id?: string | null;
  subscription_id: string | null;
  raw_status: string;
  effective_status: string;
  subscribed_plan_name: string;
  effective_plan_name: string;
  effective_plan_display_name: string;
  tier_rank: number;
  is_paid_entitled: boolean;
  in_grace_period: boolean;
  is_suspended: boolean;
  can_write: boolean;
  is_admin_override: boolean;
  billing_cycle: string | null;
  trial_ends_at: Date | string | null;
  current_period_start: Date | string | null;
  current_period_end: Date | string | null;
  grace_ends_at: Date | string | null;
  cancel_at_period_end: boolean;
  pending_plan_name: string | null;
  credit_balance_kes: number;
  max_shops: number;
  max_products_per_shop: number;
  max_staff_per_shop: number;
  max_sales_per_month: number;
  max_rooms_per_shop: number;
  max_categories_per_owner: number;
  features: Record<string, boolean>;
  quota_month_start: Date | string;
  quota_timezone: string;
}

/** Serialize PG Date columns to ISO strings the way PostgREST JSON does. */
function toPostgrestJson(row: EntRow): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = v instanceof Date ? v.toISOString() : v;
  }
  return out;
}

class Db {
  constructor(readonly pg: PGlite) {}

  static async create(opts?: { prePhaseASeed?: string }): Promise<Db> {
    const db = new Db(new PGlite());
    await db.exec(SHELL);
    for (const m of BASE_MIGRATIONS) {
      await db.exec(readMigration(m));
    }
    await db.exec(SEED);
    if (opts?.prePhaseASeed) {
      await db.exec(opts.prePhaseASeed);
    }
    await db.applyPhaseA();
    return db;
  }

  async applyPhaseA(): Promise<void> {
    await this.asAdmin();
    await this.exec(readMigration(PHASE_A_MIGRATIONS[0]));
    const statements = readMigration(PHASE_A_MIGRATIONS[1])
      .split(";")
      .map((s) =>
        s
          .split("\n")
          .filter((line) => !line.trim().startsWith("--"))
          .join("\n")
          .trim(),
      )
      .filter((s) => s.length > 0);
    for (const stmt of statements) {
      await this.exec(stmt + ";");
    }
    await this.exec(readMigration(PHASE_A_MIGRATIONS[2]));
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
    const r = await this.pg.query<T>(sql, params);
    return r.rows;
  }

  async asAdmin(): Promise<void> {
    await this.exec(
      `RESET ROLE; SELECT set_config('request.jwt.claim.sub', '', false);`,
    );
  }

  async asAuth(userId: string): Promise<void> {
    await this.exec(
      `RESET ROLE; SELECT set_config('request.jwt.claim.sub', '${userId}', false); SET ROLE authenticated;`,
    );
  }

  async asAuthWithoutSub(): Promise<void> {
    await this.exec(
      `RESET ROLE; SELECT set_config('request.jwt.claim.sub', '', false); SET ROLE authenticated;`,
    );
  }

  async planId(name: string): Promise<string> {
    const [row] = await this.q<{ id: string }>(
      `SELECT id FROM public.subscription_plans WHERE name = $1`,
      [name],
    );
    return row.id;
  }

  async upsertSub(opts: {
    userId?: string;
    planName: string;
    status: string;
    billingCycle?: "monthly" | "annual";
    trialEndsAt?: string | null;
    periodStart?: string | null;
    periodEnd?: string | null;
    graceEndsAt?: string | null;
    isAdminOverride?: boolean;
    cancelAtPeriodEnd?: boolean;
    pendingPlanName?: string | null;
    creditBalanceKes?: number;
    customLimits?: Record<string, number | string> | null;
    suspensionReason?: string | null;
  }): Promise<string> {
    await this.asAdmin();
    const uid = opts.userId ?? U_OWNER;
    const pid = await this.planId(opts.planName);
    const pendingId = opts.pendingPlanName
      ? await this.planId(opts.pendingPlanName)
      : null;
    const [row] = await this.q<{ id: string }>(
      `INSERT INTO public.subscriptions (
         user_id, plan_id, status, billing_cycle, trial_ends_at,
         current_period_start, current_period_end, grace_ends_at,
         is_admin_override, cancel_at_period_end, pending_plan_id,
         credit_balance_kes, custom_limits, suspension_reason
       )
       VALUES ($1, $2, $3, $4, $5::timestamptz, $6::timestamptz, $7::timestamptz, $8::timestamptz, $9, $10, $11, $12, $13::jsonb, $14)
       ON CONFLICT (user_id) DO UPDATE SET
         plan_id              = EXCLUDED.plan_id,
         status               = EXCLUDED.status,
         billing_cycle        = EXCLUDED.billing_cycle,
         trial_ends_at        = EXCLUDED.trial_ends_at,
         current_period_start = EXCLUDED.current_period_start,
         current_period_end   = EXCLUDED.current_period_end,
         grace_ends_at        = EXCLUDED.grace_ends_at,
         is_admin_override    = EXCLUDED.is_admin_override,
         cancel_at_period_end = EXCLUDED.cancel_at_period_end,
         pending_plan_id      = EXCLUDED.pending_plan_id,
         credit_balance_kes   = EXCLUDED.credit_balance_kes,
         custom_limits        = EXCLUDED.custom_limits,
         suspension_reason    = EXCLUDED.suspension_reason
       RETURNING id`,
      [
        uid,
        pid,
        opts.status,
        opts.billingCycle ?? "monthly",
        opts.trialEndsAt ?? null,
        opts.periodStart ?? null,
        opts.periodEnd ?? null,
        opts.graceEndsAt ?? null,
        opts.isAdminOverride ?? false,
        opts.cancelAtPeriodEnd ?? false,
        pendingId,
        opts.creditBalanceKes ?? 0,
        opts.customLimits ? JSON.stringify(opts.customLimits) : null,
        opts.suspensionReason ?? null,
      ],
    );
    return row.id;
  }

  async resolveUser(userId = U_OWNER): Promise<EntRow> {
    const [row] = await this.q<EntRow>(
      `SELECT * FROM public.resolve_user_entitlement($1)`,
      [userId],
    );
    return row;
  }

  async resolveShop(shopId = SHOP_1): Promise<EntRow> {
    const [row] = await this.q<EntRow>(
      `SELECT * FROM public.resolve_shop_entitlement($1)`,
      [shopId],
    );
    return row;
  }

  close(): Promise<void> {
    return this.pg.close();
  }
}

let activeDb: Db | null = null;
afterEach(async () => {
  await activeDb?.close();
  activeDb = null;
});

async function freshDb(opts?: { prePhaseASeed?: string }): Promise<Db> {
  activeDb = await Db.create(opts);
  return activeDb;
}

describe("Phase A — nairobi_month_start()", () => {
  it("computes Africa/Nairobi (UTC+3) month boundaries accurately and is STABLE", async () => {
    const db = await freshDb();
    const [vol] = await db.q<{ provolatile: string }>(
      `SELECT provolatile FROM pg_proc WHERE proname = 'nairobi_month_start'`,
    );
    expect(vol.provolatile).toBe("s"); // STABLE (M-03)

    const [oct] = await db.q<{ m: string }>(
      `SELECT public.nairobi_month_start('2026-10-31T20:59:59Z'::timestamptz)::text AS m`,
    );
    const [nov] = await db.q<{ m: string }>(
      `SELECT public.nairobi_month_start('2026-10-31T21:00:00Z'::timestamptz)::text AS m`,
    );
    expect(new Date(oct.m).toISOString()).toBe("2026-09-30T21:00:00.000Z");
    expect(new Date(nov.m).toISOString()).toBe("2026-10-31T21:00:00.000Z");
  });
});

describe("Phase A — resolve_user_entitlement & resolve_shop_entitlement (all 9 states + hardening)", () => {
  it("falls back to canonical free plan matching legacy trial limits (M-02) and syncs admin edits", async () => {
    const db = await freshDb();
    const ent = await db.resolveUser(U_NO_SUB);
    expect(ent.effective_status).toBe("free");
    expect(ent.effective_plan_name).toBe("free");
    expect(ent.is_paid_entitled).toBe(false);
    expect(ent.can_write).toBe(true);
    expect(ent.max_shops).toBe(1);
    expect(ent.max_products_per_shop).toBe(50);
    expect(ent.max_staff_per_shop).toBe(2); // Matches 046 legacy 'trial' seed!
    expect(ent.max_sales_per_month).toBe(100);
    expect(ent.max_rooms_per_shop).toBe(5);
    expect(ent.max_categories_per_owner).toBe(10);
    expect(ent.features.reports).toBe(false);
    expect(ent.quota_timezone).toBe("Africa/Nairobi");

    // Admin updating legacy 'trial' Free card automatically syncs canonical 'free' row
    await db.exec(
      `UPDATE public.subscription_plans SET max_staff_per_shop = 4, max_products_per_shop = 75 WHERE name = 'trial'`,
    );
    const updatedEnt = await db.resolveUser(U_NO_SUB);
    expect(updatedEnt.max_staff_per_shop).toBe(4);
    expect(updatedEnt.max_products_per_shop).toBe(75);
  });

  it("handles active paid plan, real-time expiry without cron, expired retaining paid plan_id (F-04), and legacy NULL end dates (H-04)", async () => {
    const db = await freshDb();

    // Active Pro with future period_end
    await db.upsertSub({
      planName: "pro",
      status: "active",
      periodStart: "2026-11-01T00:00:00Z",
      periodEnd: "2099-12-01T00:00:00Z",
    });
    const active = await db.resolveUser();
    expect(active.effective_status).toBe("active");
    expect(active.effective_plan_name).toBe("pro");
    expect(active.is_paid_entitled).toBe(true);
    expect(active.max_shops).toBe(5);
    expect(active.max_products_per_shop).toBe(500);
    expect(active.features.reports).toBe(true);

    // H-04: Legacy active row with NULL current_period_end is NOT silently downgraded
    await db.upsertSub({
      planName: "pro",
      status: "active",
      periodStart: null,
      periodEnd: null,
    });
    const legacyNullActive = await db.resolveUser();
    expect(legacyNullActive.effective_status).toBe("active");
    expect(legacyNullActive.effective_plan_name).toBe("pro");
    expect(legacyNullActive.is_paid_entitled).toBe(true);

    // H-04: Legacy paid trial with NULL trial_ends_at is NOT silently downgraded
    await db.upsertSub({
      planName: "pro",
      status: "trial",
      trialEndsAt: null,
    });
    const legacyNullTrial = await db.resolveUser();
    expect(legacyNullTrial.effective_status).toBe("trial");
    expect(legacyNullTrial.effective_plan_name).toBe("pro");
    expect(legacyNullTrial.is_paid_entitled).toBe(true);

    // Active status in DB, but current_period_end is already in the past (before cron runs!)
    await db.upsertSub({
      planName: "pro",
      status: "active",
      periodStart: "2020-01-01T00:00:00Z",
      periodEnd: "2020-02-01T00:00:00Z",
    });
    const lapsed = await db.resolveUser();
    expect(lapsed.effective_status).toBe("expired");
    expect(lapsed.effective_plan_name).toBe("free");
    expect(lapsed.is_paid_entitled).toBe(false);
    expect(lapsed.max_shops).toBe(1);
    expect(lapsed.max_products_per_shop).toBe(50);
    expect(lapsed.features.reports).toBe(false);

    // Explicit expired status with plan_id still pointing at ultra_pro (F-04)
    await db.upsertSub({
      planName: "ultra_pro",
      status: "expired",
      periodEnd: "2020-02-01T00:00:00Z",
    });
    const expired = await db.resolveUser();
    expect(expired.subscribed_plan_name).toBe("ultra_pro");
    expect(expired.effective_plan_name).toBe("free");
    expect(expired.max_shops).toBe(1);
    expect(expired.max_staff_per_shop).toBe(2);
  });

  it("retains paid access and shops.plan on cancelled subscription until current_period_end (F-03)", async () => {
    const db = await freshDb();

    await db.upsertSub({
      planName: "pro",
      status: "cancelled",
      periodStart: "2026-11-01T00:00:00Z",
      periodEnd: "2099-12-01T00:00:00Z",
      cancelAtPeriodEnd: true,
    });
    const cancelledActive = await db.resolveUser();
    expect(cancelledActive.effective_status).toBe("cancelled");
    expect(cancelledActive.effective_plan_name).toBe("pro");
    expect(cancelledActive.is_paid_entitled).toBe(true);
    expect(cancelledActive.cancel_at_period_end).toBe(true);

    const [shop] = await db.q<{ plan: string }>(
      `SELECT plan FROM public.shops WHERE id = $1`,
      [SHOP_1],
    );
    expect(shop.plan).toBe("pro");

    // Cancelled with past period_end immediately drops to free
    await db.upsertSub({
      planName: "pro",
      status: "cancelled",
      periodStart: "2020-01-01T00:00:00Z",
      periodEnd: "2020-02-01T00:00:00Z",
      cancelAtPeriodEnd: true,
    });
    const cancelledLapsed = await db.resolveUser();
    expect(cancelledLapsed.effective_status).toBe("expired");
    expect(cancelledLapsed.effective_plan_name).toBe("free");
    const [shopAfter] = await db.q<{ plan: string }>(
      `SELECT plan FROM public.shops WHERE id = $1`,
      [SHOP_1],
    );
    expect(shopAfter.plan).toBe("free");
  });

  it("evaluates trial, past_due, grace_period, suspended, legacy admin_override, and new admin_override", async () => {
    const db = await freshDb();

    await db.upsertSub({
      planName: "pro",
      status: "trial",
      trialEndsAt: "2099-12-01T00:00:00Z",
    });
    expect((await db.resolveUser()).effective_plan_name).toBe("pro");

    await db.upsertSub({
      planName: "trial",
      status: "trial",
      trialEndsAt: null,
    });
    const legacyFree = await db.resolveUser();
    expect(legacyFree.effective_status).toBe("free");
    expect(legacyFree.effective_plan_name).toBe("free");
    expect(legacyFree.is_paid_entitled).toBe(false);

    await db.upsertSub({
      planName: "ultra_pro",
      status: "grace_period",
      graceEndsAt: "2099-12-01T00:00:00Z",
    });
    const grace = await db.resolveUser();
    expect(grace.effective_status).toBe("grace_period");
    expect(grace.effective_plan_name).toBe("ultra_pro");
    expect(grace.in_grace_period).toBe(true);
    expect(grace.is_paid_entitled).toBe(true);

    await db.upsertSub({
      planName: "ultra_pro",
      status: "past_due",
      graceEndsAt: "2020-01-01T00:00:00Z",
    });
    expect((await db.resolveUser()).effective_status).toBe("expired");
    expect((await db.resolveUser()).effective_plan_name).toBe("free");

    await db.upsertSub({
      planName: "ultra_pro",
      status: "suspended",
      periodEnd: "2099-12-01T00:00:00Z",
      suspensionReason: "Chargeback fraud investigation",
    });
    const susp = await db.resolveUser();
    expect(susp.effective_status).toBe("suspended");
    expect(susp.is_suspended).toBe(true);
    expect(susp.can_write).toBe(false);
    expect(susp.features.reports).toBe(false);
    const [suspFeat] = await db.q<{ f: boolean }>(
      `SELECT public.shop_has_feature($1, 'reports') AS f`,
      [SHOP_1],
    );
    expect(suspFeat.f).toBe(false);

    await db.upsertSub({
      planName: "free_forever",
      status: "free",
      isAdminOverride: true,
    });
    const legacyOverride = await db.resolveUser();
    expect(legacyOverride.effective_status).toBe("admin_override");
    expect(legacyOverride.effective_plan_name).toBe("free_forever");
    expect(legacyOverride.is_paid_entitled).toBe(true);
    expect(legacyOverride.is_admin_override).toBe(true);

    await db.upsertSub({
      planName: "free_forever",
      status: "admin_override",
      isAdminOverride: true,
    });
    expect((await db.resolveUser()).effective_status).toBe("admin_override");
  });

  it("applies custom_limits safely (ignores overflow > 9 digits & non-boolean features in shop_has_feature)", async () => {
    const db = await freshDb();

    await db.upsertSub({
      planName: "pro",
      status: "active",
      periodEnd: "2099-12-01T00:00:00Z",
      customLimits: {
        max_products_per_shop: 1200,
        max_staff_per_shop: 25,
        // 12-digit number must NOT cause 22003 integer out of range crash (M-04)
        max_shops: "999999999999",
      },
    });
    const grandfathered = await db.resolveUser();
    expect(grandfathered.max_products_per_shop).toBe(1200);
    expect(grandfathered.max_staff_per_shop).toBe(25);
    expect(grandfathered.max_shops).toBe(5); // Fell back safely to plan cap

    // Corrupt a plan feature with non-boolean JSON value -> shop_has_feature returns false, no 22P02 crash (M-03)
    await db.exec(
      `UPDATE public.subscription_plans
          SET features = jsonb_set(features, '{reports}', '"yes_string"'::jsonb)
        WHERE name = 'pro'`,
    );
    const [badFeat] = await db.q<{ f: boolean }>(
      `SELECT public.shop_has_feature($1, 'reports') AS f`,
      [SHOP_1],
    );
    expect(badFeat.f).toBe(false);

    // Once expired, custom_limits must NOT inflate Free tier caps
    await db.upsertSub({
      planName: "pro",
      status: "expired",
      periodEnd: "2020-01-01T00:00:00Z",
      customLimits: { max_products_per_shop: 1200, max_staff_per_shop: 25 },
    });
    const expired = await db.resolveUser();
    expect(expired.max_products_per_shop).toBe(50);
    expect(expired.max_staff_per_shop).toBe(2);
  });

  it("redacts private billing data for staff AND non-billing co-owners (H-01), passes Zod schemas, and blocks non-members/missing-sub", async () => {
    const db = await freshDb();
    await db.exec(
      `UPDATE public.shops SET billing_owner_id = '${U_OWNER}' WHERE id = '${SHOP_1}'`,
    );
    const subId = await db.upsertSub({
      userId: U_OWNER,
      planName: "ultra_pro",
      status: "cancelled",
      billingCycle: "annual",
      periodStart: "2026-11-01T00:00:00Z",
      periodEnd: "2099-12-01T00:00:00Z",
      cancelAtPeriodEnd: true,
      pendingPlanName: "pro",
      creditBalanceKes: 4500,
    });
    await db.upsertSub({
      userId: U_STAFF,
      planName: "free",
      status: "free",
    });

    // 1. Billing owner sees full unredacted billing details & passes Zod schema
    await db.asAuth(U_OWNER);
    const ownerUserEnt = await db.resolveUser(U_OWNER);
    expect(
      userEntitlementSchema.parse(toPostgrestJson(ownerUserEnt))
        .credit_balance_kes,
    ).toBe(4500);

    const ownerShopEnt = await db.resolveShop(SHOP_1);
    const parsedOwnerShop = shopEntitlementSchema.parse(
      toPostgrestJson(ownerShopEnt),
    );
    expect(parsedOwnerShop.billing_owner_id).toBe(U_OWNER);
    expect(parsedOwnerShop.subscription_id).toBe(subId);
    expect(parsedOwnerShop.credit_balance_kes).toBe(4500);
    expect(parsedOwnerShop.cancel_at_period_end).toBe(true);
    expect(parsedOwnerShop.pending_plan_name).toBe("pro");
    expect(parsedOwnerShop.billing_cycle).toBe("annual");
    expect(parsedOwnerShop.effective_plan_name).toBe("ultra_pro");

    // 2. Staff inherits ultra_pro limits/features, but ALL private billing columns are REDACTED
    await db.asAuth(U_STAFF);
    const staffShopEnt = await db.resolveShop(SHOP_1);
    const parsedStaffShop = shopEntitlementSchema.parse(
      toPostgrestJson(staffShopEnt),
    );
    expect(parsedStaffShop.effective_plan_name).toBe("ultra_pro");
    expect(parsedStaffShop.is_paid_entitled).toBe(true);
    expect(parsedStaffShop.max_products_per_shop).toBe(999999);
    expect(parsedStaffShop.features.reports).toBe(true);
    expect(parsedStaffShop.billing_owner_id).toBeNull();
    expect(parsedStaffShop.subscription_id).toBeNull();
    expect(parsedStaffShop.credit_balance_kes).toBe(0);
    expect(parsedStaffShop.is_admin_override).toBe(false);
    expect(parsedStaffShop.cancel_at_period_end).toBe(false);
    expect(parsedStaffShop.pending_plan_name).toBeNull();
    expect(parsedStaffShop.billing_cycle).toBeNull();
    expect(parsedStaffShop.current_period_end).toBeNull();

    // 3. Non-billing co-owner ALSO receives redacted private billing columns (H-01)
    await db.asAuth(U_CO_OWNER);
    const coOwnerShopEnt = await db.resolveShop(SHOP_1);
    const parsedCoOwnerShop = shopEntitlementSchema.parse(
      toPostgrestJson(coOwnerShopEnt),
    );
    expect(parsedCoOwnerShop.effective_plan_name).toBe("ultra_pro");
    expect(parsedCoOwnerShop.billing_owner_id).toBeNull();
    expect(parsedCoOwnerShop.subscription_id).toBeNull();
    expect(parsedCoOwnerShop.credit_balance_kes).toBe(0);
    expect(parsedCoOwnerShop.cancel_at_period_end).toBe(false);
    expect(parsedCoOwnerShop.pending_plan_name).toBeNull();
    expect(parsedCoOwnerShop.billing_cycle).toBeNull();

    // 4. Authenticated caller with missing JWT sub claim is blocked (L-02)
    await db.asAuthWithoutSub();
    expect(
      await db.tryExec(
        `SELECT * FROM public.resolve_user_entitlement('${U_OWNER}')`,
      ),
    ).toMatch(/Unauthenticated/i);
    expect(
      await db.tryExec(
        `SELECT * FROM public.resolve_shop_entitlement('${SHOP_1}')`,
      ),
    ).toMatch(/Unauthenticated/i);
    const [noSubFeat] = await db.q<{ f: boolean }>(
      `SELECT public.shop_has_feature($1, 'reports') AS f`,
      [SHOP_1],
    );
    expect(noSubFeat.f).toBe(false);

    // 5. Staff CANNOT inspect owner's personal resolve_user_entitlement directly
    await db.asAuth(U_STAFF);
    expect(
      await db.tryExec(
        `SELECT * FROM public.resolve_user_entitlement('${U_OWNER}')`,
      ),
    ).toMatch(/Not authorized/i);

    // 6. Unrelated user CANNOT inspect SHOP_1 entitlement or feature
    await db.asAuth(U_OTHER);
    expect(
      await db.tryExec(
        `SELECT * FROM public.resolve_shop_entitlement('${SHOP_1}')`,
      ),
    ).toMatch(/Not authorized/i);
    const [nonMemberFeat] = await db.q<{ f: boolean }>(
      `SELECT public.shop_has_feature($1, 'reports') AS f`,
      [SHOP_1],
    );
    expect(nonMemberFeat.f).toBe(false);
  });

  it("deterministically picks earliest-joined owner by created_at ASC on co-owned shops when billing_owner_id IS NULL (M-01)", async () => {
    const db = await freshDb();
    // Early owner (larger UUID) is Ultra Pro; Late owner (smaller UUID) is Free.
    await db.upsertSub({
      userId: U_EARLY_LARGE_UUID,
      planName: "ultra_pro",
      status: "active",
      periodEnd: "2099-12-01T00:00:00Z",
    });
    await db.upsertSub({
      userId: U_LATE_SMALL_UUID,
      planName: "free",
      status: "free",
    });

    await db.asAdmin();
    const ent = await db.resolveShop(SHOP_COOWNED);
    expect(ent.billing_owner_id).toBe(U_EARLY_LARGE_UUID);
    expect(ent.effective_plan_name).toBe("ultra_pro");

    const [feat] = await db.q<{ f: boolean }>(
      `SELECT public.shop_has_feature($1, 'reports') AS f`,
      [SHOP_COOWNED],
    );
    expect(feat.f).toBe(true);
  });

  it("initializes shops.plan and billing_owner_id automatically on new shop INSERT (F-01)", async () => {
    const db = await freshDb();
    await db.upsertSub({
      userId: U_OWNER,
      planName: "pro",
      status: "active",
      periodEnd: "2099-12-01T00:00:00Z",
    });

    await db.asAdmin();
    await db.exec(
      `SELECT set_config('request.jwt.claim.sub', '${U_OWNER}', false);
       INSERT INTO public.shops (id, name) VALUES ('${SHOP_2}', 'Branch 2');`,
    );
    const [shop2] = await db.q<{ plan: string; billing_owner_id: string }>(
      `SELECT plan, billing_owner_id FROM public.shops WHERE id = $1`,
      [SHOP_2],
    );
    expect(shop2.plan).toBe("pro");
    expect(shop2.billing_owner_id).toBe(U_OWNER);
  });
});

describe("Phase A — Account deletion compatibility (C-01), ledger immutability (H-02, M-04) & RLS isolation", () => {
  it("allows legacy account/delete and admin deleteUser without clearing billing_owner_id, blocks all ledger tampering/deletes, and enforces RLS isolation", async () => {
    const db = await freshDb();
    const subId = await db.upsertSub({
      userId: U_OWNER,
      planName: "pro",
      status: "active",
      periodEnd: "2099-12-01T00:00:00Z",
    });

    // Create a new shop as U_OWNER so trg_shops_init_plan populates billing_owner_id = U_OWNER
    await db.exec(
      `SELECT set_config('request.jwt.claim.sub', '${U_OWNER}', false);
       INSERT INTO public.shops (id, name) VALUES ('${SHOP_2}', 'Post-Phase-A Shop');
       INSERT INTO public.shop_members (shop_id, user_id, role) VALUES ('${SHOP_2}', '${U_OWNER}', 'owner');`,
    );

    // Seed rows in ALL 5 financial/audit ledgers + an archived plan
    const [pay] = await db.q<{ id: string }>(
      `INSERT INTO public.mpesa_payments (user_id, subscription_id, amount_kes, phone_number, status, checkout_request_id)
       VALUES ($1, $2, 1000, '254700000001', 'completed', 'ws_CO_TEST_1')
       RETURNING id`,
      [U_OWNER, subId],
    );
    const [inv] = await db.q<{ id: string }>(
      `INSERT INTO public.billing_invoices (
         invoice_number, account_ref, user_id, subscription_id, payment_id,
         plan_name, plan_display_name, billing_cycle, period_start, period_end,
         subtotal_kes, credit_applied_kes, total_paid_kes
       ) VALUES (
         'INV-202611-000001', $1, $1, $2, $3,
         'pro', 'Pro', 'monthly', now(), now() + interval '30 days',
         1000, 0, 1000
       ) RETURNING id`,
      [U_OWNER, subId, pay.id],
    );
    const [refApproved] = await db.q<{ id: string }>(
      `INSERT INTO public.billing_refunds (
         account_ref, payment_id, invoice_id, user_id, amount_kes, reason,
         entitlement_action, requested_by
       ) VALUES ($1, $2, $3, $1, 500, 'Goodwill', 'none', $1)
       RETURNING id`,
      [U_OWNER, pay.id, inv.id],
    );
    const [refRejected] = await db.q<{ id: string }>(
      `INSERT INTO public.billing_refunds (
         account_ref, payment_id, invoice_id, user_id, amount_kes, reason,
         entitlement_action, requested_by
       ) VALUES ($1, $2, $3, $1, 200, 'Invalid claim', 'none', $1)
       RETURNING id`,
      [U_OWNER, pay.id, inv.id],
    );
    const [cred] = await db.q<{ id: string }>(
      `INSERT INTO public.billing_credit_ledger (
         account_ref, user_id, subscription_id, delta_kes, balance_after_kes,
         entry_type, payment_id, invoice_id, idempotency_key, reason
       ) VALUES (
         $1, $1, $2, 500, 500,
         'proration_credit', $3, $4, 'idem-cred-1', 'Test credit'
       ) RETURNING id`,
      [U_OWNER, subId, pay.id, inv.id],
    );
    const [ev] = await db.q<{ id: string }>(
      `INSERT INTO public.subscription_events (
         account_ref, subscription_id, user_id, event_type, to_status, actor_type, idempotency_key
       ) VALUES ($1, $2, $1, 'payment_activated', 'active', 'mpesa', 'idem-ev-1')
       RETURNING id`,
      [U_OWNER, subId],
    );

    // 1. mpesa_payments DELETE is unconditionally blocked (H-02)
    expect(
      await db.tryExec(
        `DELETE FROM public.mpesa_payments WHERE id = '${pay.id}'`,
      ),
    ).toMatch(/append-only/i);

    // 2. subscription_events DELETE and tampering are blocked
    expect(
      await db.tryExec(
        `DELETE FROM public.subscription_events WHERE id = '${ev.id}'`,
      ),
    ).toMatch(/append-only/i);
    expect(
      await db.tryExec(
        `UPDATE public.subscription_events SET to_status = 'expired' WHERE id = '${ev.id}'`,
      ),
    ).toMatch(/append-only/i);

    // 3. billing_refunds immutability & rejected-refund guard (M-04)
    expect(
      await db.tryExec(
        `DELETE FROM public.billing_refunds WHERE id = '${refApproved.id}'`,
      ),
    ).toMatch(/immutable/i);
    expect(
      await db.tryExec(
        `UPDATE public.billing_refunds SET amount_kes = 999 WHERE id = '${refApproved.id}'`,
      ),
    ).toMatch(/immutable/i);
    // Valid progression: requested -> completed with reversal ref
    expect(
      await db.tryExec(
        `UPDATE public.billing_refunds
            SET status = 'completed', mpesa_reversal_ref = 'REV001', completed_at = now(), approved_by = '${U_OTHER}'
          WHERE id = '${refApproved.id}'`,
      ),
    ).toBeNull();
    // Rejected refund cannot receive reversal ref or completed_at!
    expect(
      await db.tryExec(
        `UPDATE public.billing_refunds SET status = 'rejected' WHERE id = '${refRejected.id}'`,
      ),
    ).toBeNull();
    expect(
      await db.tryExec(
        `UPDATE public.billing_refunds SET mpesa_reversal_ref = 'REV_BAD' WHERE id = '${refRejected.id}'`,
      ),
    ).toMatch(/immutable/i);
    expect(
      await db.tryExec(
        `UPDATE public.billing_refunds SET completed_at = now() WHERE id = '${refRejected.id}'`,
      ),
    ).toMatch(/immutable/i);

    // 4. billing_credit_ledger DELETE and tampering blocked
    expect(
      await db.tryExec(
        `DELETE FROM public.billing_credit_ledger WHERE id = '${cred.id}'`,
      ),
    ).toMatch(/append-only/i);
    expect(
      await db.tryExec(
        `UPDATE public.billing_credit_ledger SET delta_kes = 9999 WHERE id = '${cred.id}'`,
      ),
    ).toMatch(/append-only/i);
    expect(
      await db.tryExec(
        `UPDATE public.billing_credit_ledger SET user_id = '${U_OTHER}' WHERE id = '${cred.id}'`,
      ),
    ).toMatch(/append-only/i);

    // 5. billing_invoices receipt backfill allowed; amount tamper blocked
    expect(
      await db.tryExec(
        `UPDATE public.billing_invoices SET mpesa_receipt_number = 'ABC123XYZ' WHERE id = '${inv.id}'`,
      ),
    ).toBeNull();
    expect(
      await db.tryExec(
        `UPDATE public.billing_invoices SET total_paid_kes = 1 WHERE id = '${inv.id}'`,
      ),
    ).toMatch(/immutable/i);

    // 6. RLS cross-user SELECT isolation on all 4 user-readable ledgers + archived plan
    const [archPlan] = await db.q<{ id: string }>(
      `INSERT INTO public.subscription_plans (name, display_name, price_kes, is_active, archived_at)
       VALUES ('legacy_vip', 'Legacy VIP', 5000, false, now())
       RETURNING id`,
    );
    await db.exec(
      `UPDATE public.subscriptions SET plan_id = '${archPlan.id}' WHERE id = '${subId}'`,
    );

    await db.asAuth(U_OWNER);
    expect(
      await db.q(`SELECT id FROM public.billing_credit_ledger`),
    ).toHaveLength(1);
    expect(await db.q(`SELECT id FROM public.billing_invoices`)).toHaveLength(
      1,
    );
    expect(await db.q(`SELECT id FROM public.billing_refunds`)).toHaveLength(2);
    expect(
      await db.q(`SELECT id FROM public.subscription_events`),
    ).toHaveLength(1);
    expect(
      await db.q(
        `SELECT id FROM public.subscription_plans WHERE name = 'legacy_vip'`,
      ),
    ).toHaveLength(1);

    // Direct writes denied for authenticated
    expect(
      await db.tryExec(
        `UPDATE public.subscriptions SET status = 'admin_override' WHERE user_id = '${U_OWNER}'`,
      ),
    ).toMatch(/permission denied/i);
    expect(await db.tryExec(`SELECT * FROM public.trial_eligibility`)).toMatch(
      /permission denied/i,
    );

    // Another user sees ZERO rows in all 4 ledgers and cannot see archived plan
    await db.asAuth(U_OTHER);
    expect(
      await db.q(`SELECT id FROM public.billing_credit_ledger`),
    ).toHaveLength(0);
    expect(await db.q(`SELECT id FROM public.billing_invoices`)).toHaveLength(
      0,
    );
    expect(await db.q(`SELECT id FROM public.billing_refunds`)).toHaveLength(0);
    expect(
      await db.q(`SELECT id FROM public.subscription_events`),
    ).toHaveLength(0);
    expect(
      await db.q(
        `SELECT id FROM public.subscription_plans WHERE name = 'legacy_vip'`,
      ),
    ).toHaveLength(0);

    // 7. C-01 REGRESSION CHECK: Simulate EXACT legacy DELETE /api/account/delete SQL
    //    (sets deleted_at/deleted_by ONLY — does NOT manually clear billing_owner_id!)
    await db.asAdmin();
    await db.exec(
      `UPDATE public.shops SET deleted_at = now(), deleted_by = '${U_OWNER}' WHERE id IN ('${SHOP_1}', '${SHOP_2}')`,
    );
    // Must succeed cleanly with zero FK violations!
    await db.exec(`DELETE FROM auth.users WHERE id = '${U_OWNER}'`);

    // Verify shops.billing_owner_id was safely nullified via ON DELETE SET NULL
    const [shop2After] = await db.q<{ billing_owner_id: string | null }>(
      `SELECT billing_owner_id FROM public.shops WHERE id = $1`,
      [SHOP_2],
    );
    expect(shop2After.billing_owner_id).toBeNull();

    // Verify EVERY financial & audit ledger survived with user_id=NULL & account_ref intact
    const [payAfter] = await db.q<{
      user_id: string | null;
      subscription_id: string | null;
      account_ref: string;
    }>(
      `SELECT user_id, subscription_id, account_ref FROM public.mpesa_payments WHERE id = $1`,
      [pay.id],
    );
    expect(payAfter.user_id).toBeNull();
    expect(payAfter.subscription_id).toBeNull();
    expect(payAfter.account_ref).toBe(U_OWNER);

    const [credAfter] = await db.q<{
      user_id: string | null;
      subscription_id: string | null;
      account_ref: string;
      delta_kes: number;
    }>(
      `SELECT user_id, subscription_id, account_ref, delta_kes FROM public.billing_credit_ledger WHERE id = $1`,
      [cred.id],
    );
    expect(credAfter.user_id).toBeNull();
    expect(credAfter.subscription_id).toBeNull();
    expect(credAfter.account_ref).toBe(U_OWNER);
    expect(credAfter.delta_kes).toBe(500);

    const [invAfter] = await db.q<{
      user_id: string | null;
      account_ref: string;
      mpesa_receipt_number: string;
    }>(
      `SELECT user_id, account_ref, mpesa_receipt_number FROM public.billing_invoices WHERE id = $1`,
      [inv.id],
    );
    expect(invAfter.user_id).toBeNull();
    expect(invAfter.account_ref).toBe(U_OWNER);
    expect(invAfter.mpesa_receipt_number).toBe("ABC123XYZ");

    const refRows = await db.q<{ user_id: string | null; account_ref: string }>(
      `SELECT user_id, account_ref FROM public.billing_refunds WHERE account_ref = $1`,
      [U_OWNER],
    );
    expect(refRows).toHaveLength(2);
    expect(refRows.every((r) => r.user_id === null)).toBe(true);

    const evRows = await db.q<{ user_id: string | null; account_ref: string }>(
      `SELECT user_id, account_ref FROM public.subscription_events WHERE account_ref = $1`,
      [U_OWNER],
    );
    expect(evRows).toHaveLength(1);
    expect(evRows[0].user_id).toBeNull();

    // 8. Also test direct admin deleteUser (DELETE FROM auth.users with live shop still pointing billing_owner_id)
    await db.exec(
      `UPDATE public.shops SET billing_owner_id = '${U_OTHER}' WHERE id = '${SHOP_OTHER}'`,
    );
    await db.exec(`DELETE FROM auth.users WHERE id = '${U_OTHER}'`);
    const [otherShopAfter] = await db.q<{ billing_owner_id: string | null }>(
      `SELECT billing_owner_id FROM public.shops WHERE id = $1`,
      [SHOP_OTHER],
    );
    expect(otherShopAfter.billing_owner_id).toBeNull();
  });
});

describe("Phase A — Populated DB migration, re-runnability & legacy RPC compatibility", () => {
  it("migrates a populated database cleanly, is idempotent when re-run, and keeps legacy confirm_mpesa_payment & expire_stale_subscriptions working", async () => {
    const prePhaseASeed = `
      -- Pre-existing populated rows BEFORE Phase A migrations run:
      INSERT INTO public.subscriptions (user_id, plan_id, status, current_period_end)
      VALUES
        ('${U_OWNER}', (SELECT id FROM public.subscription_plans WHERE name = 'trial'), 'trial', NULL),
        ('${U_OTHER}', (SELECT id FROM public.subscription_plans WHERE name = 'pro'), 'active', now() - interval '2 days');

      -- Pre-existing mpesa_payments including one with subscription_id IS NULL and one pending push
      INSERT INTO public.mpesa_payments (user_id, subscription_id, checkout_request_id, merchant_request_id, amount_kes, phone_number, status, push_state, target_plan_name, billing_cycle)
      VALUES
        ('${U_OWNER}', NULL, 'ws_CO_PRE_NULL_SUB', 'M_PRE_1', 1000, '254700000010', 'completed', 'accepted', 'pro', 'monthly'),
        ('${U_OWNER}', (SELECT id FROM public.subscriptions WHERE user_id = '${U_OWNER}'), 'ws_CO_LEGACY_LIVE', 'M_LIVE_1', 1000, '254700000010', 'pending', 'accepted', 'pro', 'monthly');

      -- Pre-existing sales row
      INSERT INTO public.sales (id, shop_id, status, created_at)
      VALUES ('${ID(900)}', '${SHOP_1}', 'completed', '2026-10-15T10:00:00Z');
    `;

    const db = await freshDb({ prePhaseASeed });

    // 1. Re-run ALL 3 Phase A migrations a second time (must be 100% idempotent)
    await db.applyPhaseA();

    // 2. Legacy 7-arg confirm_mpesa_payment() (from 20261114150000) still works cleanly
    const [confirmRes] = await db.q<{ res: { outcome: string } }>(
      `SELECT public.confirm_mpesa_payment(
         'ws_CO_LEGACY_LIVE',
         0,
         'M_LIVE_1',
         'The service request is processed successfully.',
         'LEGACY_RCPT_001',
         1000,
         '254700000010'
       ) AS res`,
    );
    expect(confirmRes.res.outcome).toBe("activated");

    const [shop1] = await db.q<{ plan: string }>(
      `SELECT plan FROM public.shops WHERE id = $1`,
      [SHOP_1],
    );
    expect(shop1.plan).toBe("pro");

    // 3. Legacy expire_stale_subscriptions() still works cleanly and downgrades U_OTHER
    const [expRes] = await db.q<{ cnt: number }>(
      `SELECT public.expire_stale_subscriptions() AS cnt`,
    );
    expect(expRes.cnt).toBe(1);

    const [otherSub] = await db.q<{ status: string }>(
      `SELECT status FROM public.subscriptions WHERE user_id = $1`,
      [U_OTHER],
    );
    expect(otherSub.status).toBe("expired");

    const [otherShop] = await db.q<{ plan: string }>(
      `SELECT plan FROM public.shops WHERE id = $1`,
      [SHOP_OTHER],
    );
    expect(otherShop.plan).toBe("free");
  });
});
