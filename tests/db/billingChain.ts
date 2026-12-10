/**
 * Shared PGlite setup for the billing-chain DB suites: a minimal Supabase shell, the real
 * subscription / M-Pesa / Phase A migrations, the entitlement resolvers, then any extra
 * migrations under test.
 */
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const MIGRATIONS_DIR = resolve(__dirname, "../../supabase/migrations");
const readMigration = (name: string) =>
  readFileSync(resolve(MIGRATIONS_DIR, name), "utf8").replace(/^﻿/, "");

export const ID = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const U_PRO = ID(1);
export const U_FREE = ID(2);
export const U_GRANT = ID(3);
export const SHOP_PRO = ID(10);
export const SHOP_FREE = ID(11);
export const SHOP_GRANT = ID(12);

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
CREATE TABLE public.profiles (id uuid PRIMARY KEY, is_admin boolean NOT NULL DEFAULT false);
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
CREATE TABLE public.rooms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id uuid NOT NULL
);
CREATE TABLE public.categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL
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
  "20260607192000_display_ultra_pro_as_big_companies.sql",
  "20261208150000_rename_big_companies_to_business.sql",
  "20261114120000_atomic_mpesa_payment_confirmation.sql",
  "20261114150000_mpesa_verification_and_expiry_race.sql",
  "20261120000000_phase_a_subscription_expand.sql",
];

const SEED = `
INSERT INTO auth.users VALUES ('${U_PRO}'), ('${U_FREE}'), ('${U_GRANT}');
INSERT INTO public.shops (id, name, plan, billing_owner_id) VALUES
  ('${SHOP_PRO}', 'Pro Shop', 'pro', '${U_PRO}'),
  ('${SHOP_FREE}', 'Free Shop', 'free', '${U_FREE}'),
  ('${SHOP_GRANT}', 'Granted Shop', 'free_forever', '${U_GRANT}');
INSERT INTO public.shop_members (shop_id, user_id, role) VALUES
  ('${SHOP_PRO}', '${U_PRO}', 'owner'),
  ('${SHOP_FREE}', '${U_FREE}', 'owner'),
  ('${SHOP_GRANT}', '${U_GRANT}', 'owner');
UPDATE public.subscriptions SET
  plan_id = (SELECT id FROM public.subscription_plans WHERE name = 'pro'),
  status = 'active', current_period_end = now() + interval '20 days'
 WHERE user_id = '${U_PRO}';
UPDATE public.subscriptions SET
  plan_id = (SELECT id FROM public.subscription_plans WHERE name = 'free_forever'),
  status = 'free', is_admin_override = true
 WHERE user_id = '${U_GRANT}';
`;

/** Fresh database with the billing chain applied, then `extra` migrations in order. */
export async function createBillingChain(
  extra: string[] = [],
): Promise<PGlite> {
  const pg = new PGlite();
  await pg.exec(SHELL);
  for (const m of BASE_MIGRATIONS) await pg.exec(readMigration(m));
  // Profile rows make handle_new_subscription create a subscription per user.
  await pg.exec(
    `INSERT INTO auth.users VALUES ('${U_PRO}'), ('${U_FREE}'), ('${U_GRANT}') ON CONFLICT DO NOTHING;
     INSERT INTO public.profiles (id) VALUES ('${U_PRO}'), ('${U_FREE}'), ('${U_GRANT}');`,
  );
  await pg.exec(
    readMigration("20261120000200_phase_a_entitlement_resolvers.sql"),
  );
  await pg.exec(SEED.replace(/INSERT INTO auth\.users[^;]*;/, ""));
  for (const m of extra) await pg.exec(readMigration(m));
  return pg;
}
