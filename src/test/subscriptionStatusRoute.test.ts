import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createServerSupabaseClient: vi.fn(),
  getSubscription: vi.fn(),
  isActive: vi.fn(),
  daysLeft: vi.fn(),
}));

vi.mock("@/lib/supabase/server", () => ({
  createServerSupabaseClient: mocks.createServerSupabaseClient,
}));

vi.mock("@/lib/subscription", () => ({
  getSubscription: mocks.getSubscription,
  isActive: mocks.isActive,
  daysLeft: mocks.daysLeft,
}));

import { GET } from "@/app/api/subscription/status/route";

describe("GET /api/subscription/status", () => {
  const subscription = {
    id: "subscription-1",
    status: "active",
    trial_ends_at: null,
    current_period_end: "2027-01-01T00:00:00Z",
    is_admin_override: false,
    billing_phone: null,
    auto_bill_at_end: false,
    billing_cycle: "monthly",
    plan: {
      name: "pro",
      display_name: "Pro",
      price_kes: 1000,
      annual_discount_pct: 0,
      max_shops: 2,
      max_products_per_shop: 100,
      max_staff_per_shop: 5,
      max_sales_per_month: 1000,
    },
  };

  let supabase: {
    auth: { getUser: ReturnType<typeof vi.fn> };
    rpc: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    supabase = {
      auth: {
        getUser: vi.fn().mockResolvedValue({
          data: { user: { id: "user-1" } },
        }),
      },
      rpc: vi.fn().mockResolvedValue({
        data: [{ in_grace_period: true, is_paid_entitled: true }],
        error: null,
      }),
    };
    mocks.createServerSupabaseClient.mockResolvedValue(supabase);
    mocks.getSubscription.mockResolvedValue(subscription);
    mocks.isActive.mockReturnValue(false);
    mocks.daysLeft.mockReturnValue(3);
  });

  it("uses the authenticated client to load the caller's entitlement", async () => {
    const response = await GET();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(mocks.getSubscription).toHaveBeenCalledWith("user-1", supabase);
    expect(supabase.rpc).toHaveBeenCalledWith("resolve_user_entitlement", {
      p_user_id: "user-1",
    });
    expect(body).toMatchObject({ inGrace: true, isActive: true });
  });

  it("fails closed when the entitlement resolver is unavailable", async () => {
    const logError = vi.spyOn(console, "error").mockImplementation(() => {});
    supabase.rpc.mockResolvedValue({
      data: null,
      error: new Error("resolver unavailable"),
    });

    const response = await GET();
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body).toEqual({
      error: "Subscription status is temporarily unavailable",
    });
    expect(logError).toHaveBeenCalled();
    logError.mockRestore();
  });
});
