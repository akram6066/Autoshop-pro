export interface SubPlan {
  name: string;
  displayName: string;
  priceKes: number;
  annualDiscountPct?: number;
  maxShops: number;
  maxProductsPerShop: number;
  maxStaffPerShop: number;
  maxSalesPerMonth: number;
}

export interface SubInfo {
  status: string;
  isActive: boolean;
  /** Past the period end but inside the grace window: paid limits still apply. */
  inGrace?: boolean;
  daysLeft: number;
  isAdminOverride: boolean;
  trialEndsAt?: string | null;
  billingPhone?: string | null;
  autoBillAtEnd?: boolean;
  billingCycle?: "monthly" | "annual";
  plan: SubPlan;
}
