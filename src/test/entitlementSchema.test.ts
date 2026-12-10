import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/types/database";
import {
  customLimitsSchema,
  getShopEntitlement,
  getUserEntitlement,
  hasFeature,
  shopEntitlementSchema,
  userEntitlementSchema,
} from "@/lib/subscription/entitlement";

const VALID_UUID_1 = "00000000-0000-4000-8000-000000000001";
const VALID_UUID_2 = "00000000-0000-4000-8000-000000000002";
const VALID_UUID_3 = "00000000-0000-4000-8000-000000000003";

function makeBaseRow() {
  return {
    subscription_id: VALID_UUID_2,
    raw_status: "active",
    effective_status: "active",
    subscribed_plan_name: "pro",
    effective_plan_name: "pro",
    effective_plan_display_name: "Pro",
    tier_rank: 10,
    is_paid_entitled: true,
    in_grace_period: false,
    is_suspended: false,
    can_write: true,
    is_admin_override: false,
    billing_cycle: "monthly",
    trial_ends_at: null,
    current_period_start: "2026-11-01T00:00:00.000Z",
    current_period_end: "2026-12-01T00:00:00.000Z",
    grace_ends_at: null,
    cancel_at_period_end: false,
    pending_plan_name: null,
    credit_balance_kes: 0,
    max_shops: 5,
    max_products_per_shop: 500,
    max_staff_per_shop: 10,
    max_sales_per_month: 999999,
    max_rooms_per_shop: 999999,
    max_categories_per_owner: 999999,
    features: {
      reports: true,
      activity_log: true,
      customer_debt_tracking: true,
      data_export: true,
      multi_shop: true,
      priority_support: false,
    },
    quota_month_start: "2026-10-31T21:00:00.000Z",
    quota_timezone: "Africa/Nairobi",
  };
}

describe("entitlement schemas and RPC wrappers", () => {
  it("parses valid user and shop entitlement rows", () => {
    const userRow = userEntitlementSchema.parse({
      user_id: VALID_UUID_1,
      ...makeBaseRow(),
    });
    expect(userRow.effective_plan_name).toBe("pro");
    expect(hasFeature(userRow, "reports")).toBe(true);
    expect(hasFeature(userRow, "priority_support")).toBe(false);

    const shopRow = shopEntitlementSchema.parse({
      shop_id: VALID_UUID_3,
      billing_owner_id: VALID_UUID_1,
      ...makeBaseRow(),
    });
    expect(shopRow.shop_id).toBe(VALID_UUID_3);

    // Redacted shop entitlement for staff / non-billing co-owners (H-01)
    const redactedShopRow = shopEntitlementSchema.parse({
      shop_id: VALID_UUID_3,
      billing_owner_id: null,
      ...makeBaseRow(),
      subscription_id: null,
      is_admin_override: false,
      billing_cycle: null,
      trial_ends_at: null,
      current_period_start: null,
      current_period_end: null,
      grace_ends_at: null,
      cancel_at_period_end: false,
      pending_plan_name: null,
      credit_balance_kes: 0,
    });
    expect(redactedShopRow.billing_owner_id).toBeNull();
    expect(redactedShopRow.billing_cycle).toBeNull();
    expect(redactedShopRow.credit_balance_kes).toBe(0);
    expect(redactedShopRow.effective_plan_name).toBe("pro");
  });

  it("denies all features via hasFeature when is_suspended is true", () => {
    const suspended = userEntitlementSchema.parse({
      user_id: VALID_UUID_1,
      ...makeBaseRow(),
      effective_status: "suspended",
      is_suspended: true,
      can_write: false,
    });
    expect(hasFeature(suspended, "reports")).toBe(false);
    expect(hasFeature(suspended, "customer_debt_tracking")).toBe(false);
  });

  it("validates customLimitsSchema strictly", () => {
    expect(
      customLimitsSchema.safeParse({ max_products_per_shop: 1200 }).success,
    ).toBe(true);
    expect(
      customLimitsSchema.safeParse({ max_products_per_shop: -1 }).success,
    ).toBe(false);
    expect(customLimitsSchema.safeParse({ unknown_key: 100 }).success).toBe(
      false,
    );
  });

  it("getUserEntitlement and getShopEntitlement call the expected RPCs and validate results", async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: [{ user_id: VALID_UUID_1, ...makeBaseRow() }],
      error: null,
    });
    const supabase = { rpc } as unknown as SupabaseClient<Database>;

    const userEnt = await getUserEntitlement(supabase, VALID_UUID_1);
    expect(rpc).toHaveBeenCalledWith("resolve_user_entitlement", {
      p_user_id: VALID_UUID_1,
    });
    expect(userEnt?.effective_plan_name).toBe("pro");

    // Invalid shop UUID short-circuits before calling RPC
    rpc.mockClear();
    expect(await getShopEntitlement(supabase, "not-a-uuid")).toBeNull();
    expect(rpc).not.toHaveBeenCalled();

    rpc.mockResolvedValue({
      data: [
        {
          shop_id: VALID_UUID_3,
          billing_owner_id: VALID_UUID_1,
          ...makeBaseRow(),
        },
      ],
      error: null,
    });
    const shopEnt = await getShopEntitlement(supabase, VALID_UUID_3);
    expect(rpc).toHaveBeenCalledWith("resolve_shop_entitlement", {
      p_shop_id: VALID_UUID_3,
    });
    expect(shopEnt?.billing_owner_id).toBe(VALID_UUID_1);
  });
});
