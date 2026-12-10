import { createClient } from "@supabase/supabase-js";
import type { PricingPlan } from "@/lib/pricing";

export interface DbPlan {
  id: string;
  name: string;
  display_name: string;
  price_kes: number;
  annual_discount_pct: number;
  trial_days: number;
  max_shops: number;
  max_products_per_shop: number;
  max_staff_per_shop: number;
  max_sales_per_month: number;
}

export interface BillingPlan {
  key: string;
  displayName: string;
  priceKes: number;
  description: string;
  features: string[];
  badge?: string;
  annualDiscountPct: number;
}

const PLAN_STATIC: Record<
  string,
  {
    description: string;
    badge?: string;
    highlighted?: boolean;
    cta: string;
    ctaHref: string;
    freeTrial?: boolean;
  }
> = {
  trial: {
    description: "Free forever. No credit card required.",
    cta: "Get started free",
    ctaHref: "/signup",
  },
  pro: {
    description: "Everything you need to run and grow your shop.",
    highlighted: true,
    freeTrial: true,
    cta: "Get Pro",
    ctaHref: "/signup?plan=pro",
  },
  ultra_pro: {
    description: "For multi-branch operations and growing shop chains.",
    cta: "Get Business",
    ctaHref: "/signup?plan=ultra_pro",
  },
};

export async function fetchPlans(): Promise<DbPlan[]> {
  try {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!url || !key) return [];
    const client = createClient(url, key, { auth: { persistSession: false } });
    const { data } = await client
      .from("subscription_plans")
      .select(
        "id, name, display_name, price_kes, annual_discount_pct, trial_days, max_shops, max_products_per_shop, max_staff_per_shop, max_sales_per_month",
      )
      .eq("is_active", true)
      .order("price_kes");
    return (data ?? []) as DbPlan[];
  } catch {
    return [];
  }
}

function shopsLabel(n: number): string {
  if (n === 1) return "1 shop";
  return `Up to ${n} shops`;
}

function productsLabel(n: number): string {
  return `Up to ${n.toLocaleString()} products/shop`;
}

function salesLabel(n: number): string {
  return `${n.toLocaleString()} sales/month`;
}

function staffLabel(n: number): string {
  return `${n} staff account${n !== 1 ? "s" : ""}`;
}

export function dbPlanToLanding(plan: DbPlan): PricingPlan {
  const meta = PLAN_STATIC[plan.name] ?? {
    description: plan.display_name,
    cta: "Get started",
    ctaHref: "/signup",
  };
  const isPaid = plan.price_kes > 0;
  const isUltra = plan.name === "ultra_pro";

  return {
    id: plan.name,
    name: plan.display_name,
    monthlyPrice: plan.price_kes,
    currency: "KES",
    description: meta.description,
    badge: meta.badge,
    highlighted: meta.highlighted ?? false,
    freeTrial: meta.freeTrial ?? false,
    annualDiscountPct: plan.annual_discount_pct,
    cta: meta.cta,
    ctaHref: meta.ctaHref,
    features: [
      { label: shopsLabel(plan.max_shops), included: true },
      { label: productsLabel(plan.max_products_per_shop), included: true },
      { label: salesLabel(plan.max_sales_per_month), included: true },
      { label: "Offline POS", included: true },
      { label: staffLabel(plan.max_staff_per_shop), included: true },
      { label: "Reports & analytics", included: isPaid },
      { label: "Activity log", included: isPaid },
      { label: "Customer debt tracking", included: isPaid },
      { label: "Pay via M-Pesa", included: isPaid },
      { label: "Priority WhatsApp support", included: isUltra },
    ],
  };
}

/**
 * Plans that carry no paid features. Anything else (pro, ultra_pro, free_forever and
 * any plan added later, such as Enterprise) counts as paid, so a new paid plan is
 * never silently locked out of Reports or the Activity log.
 */
export const FREE_PLAN_NAMES = ["free", "trial"] as const;

export function isFreePlanName(name: string): boolean {
  return (FREE_PLAN_NAMES as readonly string[]).includes(name);
}

/**
 * Plans a user may pick for themselves (the admin-only "free_forever" is excluded).
 * The single list used by the landing page and the choose-plan flow.
 */
export const SELF_SERVICE_PLANS = ["trial", "pro", "ultra_pro"] as const;

/**
 * Used ONLY when subscription_plans cannot be read (database outage): the plan
 * cards and the Free-plan fallbacks below are built from this one table, never
 * from copied labels. It must equal the live plan rows; tests/db/planLimits.db.test.ts
 * fails if it drifts from the migrations, so update both together.
 */
export const FALLBACK_DB_PLANS: DbPlan[] = [
  {
    id: "fallback-trial",
    name: "trial",
    display_name: "Free",
    price_kes: 0,
    annual_discount_pct: 0,
    trial_days: 0,
    max_shops: 1,
    max_products_per_shop: 50,
    max_staff_per_shop: 2,
    max_sales_per_month: 100,
  },
  {
    id: "fallback-pro",
    name: "pro",
    display_name: "Pro",
    price_kes: 1000,
    annual_discount_pct: 20,
    trial_days: 0,
    max_shops: 2,
    max_products_per_shop: 300,
    max_staff_per_shop: 5,
    max_sales_per_month: 1500,
  },
  {
    id: "fallback-ultra",
    name: "ultra_pro",
    display_name: "Business",
    price_kes: 2500,
    annual_discount_pct: 20,
    trial_days: 0,
    max_shops: 10,
    max_products_per_shop: 2000,
    max_staff_per_shop: 20,
    max_sales_per_month: 10000,
  },
];

export const FALLBACK_PLANS: PricingPlan[] =
  FALLBACK_DB_PLANS.map(dbPlanToLanding);

/** Free-plan limits to assume when a subscription cannot be read (derived, not retyped). */
export const FREE_PLAN_LIMITS = {
  maxShops: FALLBACK_DB_PLANS[0].max_shops,
  maxProductsPerShop: FALLBACK_DB_PLANS[0].max_products_per_shop,
  maxStaffPerShop: FALLBACK_DB_PLANS[0].max_staff_per_shop,
  maxSalesPerMonth: FALLBACK_DB_PLANS[0].max_sales_per_month,
} as const;

export function dbPlanToBilling(plan: DbPlan): BillingPlan {
  const meta = PLAN_STATIC[plan.name];
  return {
    key: plan.name,
    displayName: plan.display_name,
    priceKes: plan.price_kes,
    description: meta?.description ?? plan.display_name,
    badge: meta?.badge,
    annualDiscountPct: plan.annual_discount_pct,
    features: [
      shopsLabel(plan.max_shops),
      productsLabel(plan.max_products_per_shop),
      salesLabel(plan.max_sales_per_month),
      staffLabel(plan.max_staff_per_shop),
      "Full reports & analytics",
      "Customer debt tracking",
      ...(plan.name === "ultra_pro" ? ["Priority WhatsApp support"] : []),
    ],
  };
}
