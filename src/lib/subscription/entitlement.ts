/**
 * Typed, Zod-validated client/server wrapper around PostgreSQL's canonical
 * entitlement resolver RPCs (`resolve_user_entitlement` and
 * `resolve_shop_entitlement`).
 *
 * Phase A introduces this module additively without modifying existing callers.
 * Phases B–E progressively migrate API routes, Server Actions, and UI hooks
 * onto these resolvers as the single source of truth.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import type { Database } from "@/types/database";
import { pgUuid } from "@/lib/validations/uuid";

export const SUBSCRIPTION_STATUSES = [
  "free",
  "trial",
  "active",
  "cancelled",
  "past_due",
  "grace_period",
  "expired",
  "suspended",
  "admin_override",
] as const;

export type SubscriptionLifecycleStatus =
  (typeof SUBSCRIPTION_STATUSES)[number];

export const planFeaturesSchema = z.object({
  reports: z.boolean().default(false),
  activity_log: z.boolean().default(false),
  customer_debt_tracking: z.boolean().default(false),
  data_export: z.boolean().default(false),
  multi_shop: z.boolean().default(false),
  priority_support: z.boolean().default(false),
});

export type PlanFeatures = z.infer<typeof planFeaturesSchema>;
export type PlanFeatureKey = keyof PlanFeatures;

export const customLimitsSchema = z
  .object({
    max_shops: z.number().int().positive().optional(),
    max_products_per_shop: z.number().int().positive().optional(),
    max_staff_per_shop: z.number().int().nonnegative().optional(),
    max_sales_per_month: z.number().int().positive().optional(),
    max_rooms_per_shop: z.number().int().positive().optional(),
    max_categories_per_owner: z.number().int().positive().optional(),
  })
  .strict();

export type CustomLimits = z.infer<typeof customLimitsSchema>;

const baseEntitlementFields = {
  subscription_id: pgUuid().nullable(),
  raw_status: z.enum(SUBSCRIPTION_STATUSES),
  effective_status: z.enum(SUBSCRIPTION_STATUSES),
  subscribed_plan_name: z.string().min(1),
  effective_plan_name: z.string().min(1),
  effective_plan_display_name: z.string().min(1),
  tier_rank: z.number().int().nonnegative(),
  is_paid_entitled: z.boolean(),
  in_grace_period: z.boolean(),
  is_suspended: z.boolean(),
  can_write: z.boolean(),
  is_admin_override: z.boolean(),
  billing_cycle: z.enum(["monthly", "annual"]),
  trial_ends_at: z.string().nullable(),
  current_period_start: z.string().nullable(),
  current_period_end: z.string().nullable(),
  grace_ends_at: z.string().nullable(),
  cancel_at_period_end: z.boolean(),
  pending_plan_name: z.string().nullable(),
  credit_balance_kes: z.number().int().nonnegative(),
  max_shops: z.number().int().positive(),
  max_products_per_shop: z.number().int().positive(),
  max_staff_per_shop: z.number().int().nonnegative(),
  max_sales_per_month: z.number().int().positive(),
  max_rooms_per_shop: z.number().int().positive(),
  max_categories_per_owner: z.number().int().positive(),
  features: planFeaturesSchema,
  quota_month_start: z.string(),
  quota_timezone: z.string(),
};

export const userEntitlementSchema = z.object({
  user_id: pgUuid().nullable(),
  ...baseEntitlementFields,
});

export type UserEntitlement = z.infer<typeof userEntitlementSchema>;

export const shopEntitlementSchema = z.object({
  shop_id: pgUuid(),
  billing_owner_id: pgUuid().nullable(),
  ...baseEntitlementFields,
  // Redacted to null for staff and non-billing co-owners (H-01)
  billing_cycle: z.enum(["monthly", "annual"]).nullable(),
});

export type ShopEntitlement = z.infer<typeof shopEntitlementSchema>;

export function hasFeature(
  entitlement: Pick<UserEntitlement, "features" | "is_suspended">,
  feature: PlanFeatureKey,
): boolean {
  if (entitlement.is_suspended) return false;
  return entitlement.features[feature] === true;
}

/**
 * Resolves the canonical entitlement for a user via PostgreSQL
 * `public.resolve_user_entitlement`. When called with an authenticated client,
 * PostgreSQL enforces `p_user_id = auth.uid()`.
 */
export async function getUserEntitlement(
  supabase: SupabaseClient<Database>,
  userId?: string,
): Promise<UserEntitlement | null> {
  const { data, error } = await supabase.rpc(
    "resolve_user_entitlement",
    userId ? { p_user_id: userId } : {},
  );

  if (error || !data) return null;
  const row = Array.isArray(data) ? data[0] : data;
  if (!row) return null;

  const parsed = userEntitlementSchema.safeParse(row);
  return parsed.success ? parsed.data : null;
}

/**
 * Resolves the canonical entitlement for a shop via PostgreSQL
 * `public.resolve_shop_entitlement`. Evaluates the shop's billing owner's
 * subscription so both owners and staff see consistent shop-level limits.
 */
export async function getShopEntitlement(
  supabase: SupabaseClient<Database>,
  shopId: string,
): Promise<ShopEntitlement | null> {
  const validShopId = pgUuid().safeParse(shopId);
  if (!validShopId.success) return null;

  const { data, error } = await supabase.rpc("resolve_shop_entitlement", {
    p_shop_id: validShopId.data,
  });

  if (error || !data) return null;
  const row = Array.isArray(data) ? data[0] : data;
  if (!row) return null;

  const parsed = shopEntitlementSchema.safeParse(row);
  return parsed.success ? parsed.data : null;
}
