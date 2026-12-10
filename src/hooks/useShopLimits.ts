"use client";

import { useQuery } from "@tanstack/react-query";
import { createClient } from "@/lib/supabase/client";
import { useAuthStore, selectShopId } from "@/stores/authStore";
import { FREE_PLAN_LIMITS } from "@/lib/plans";

export interface ShopLimits {
  planName: string;
  planDisplayName: string;
  isPaid: boolean;
  maxShops: number;
  maxProductsPerShop: number;
  maxStaffPerShop: number;
  maxSalesPerMonth: number;
  maxRoomsPerShop: number;
  maxCategoriesPerOwner: number;
}

/**
 * The limits that apply to the ACTIVE SHOP, resolved server-side from that shop's billing
 * owner (the same source the database triggers enforce). Unlike useSubscription(), which is
 * the signed-in user's own plan, this is correct for staff (who have no paid plan of their
 * own) and for owners with several shops. `limits` is null until known, so callers must not
 * show a limit/upgrade message while it is loading.
 */
export function useShopLimits() {
  const shopId = useAuthStore(selectShopId);
  const { data = null, isLoading } = useQuery({
    queryKey: ["shop-limits", shopId],
    enabled: !!shopId,
    staleTime: 1000 * 60 * 5,
    retry: 2,
    queryFn: async (): Promise<ShopLimits> => {
      const { data, error } = await createClient().rpc(
        "resolve_shop_entitlement",
        { p_shop_id: shopId as string },
      );
      if (error) throw error;
      const r = Array.isArray(data) ? data[0] : data;
      if (!r) throw new Error("No entitlement");
      return {
        planName: r.effective_plan_name ?? "free",
        planDisplayName: r.effective_plan_display_name ?? "Free",
        isPaid: !!r.is_paid_entitled,
        maxShops: r.max_shops ?? FREE_PLAN_LIMITS.maxShops,
        maxProductsPerShop:
          r.max_products_per_shop ?? FREE_PLAN_LIMITS.maxProductsPerShop,
        maxStaffPerShop:
          r.max_staff_per_shop ?? FREE_PLAN_LIMITS.maxStaffPerShop,
        maxSalesPerMonth:
          r.max_sales_per_month ?? FREE_PLAN_LIMITS.maxSalesPerMonth,
        maxRoomsPerShop: r.max_rooms_per_shop,
        maxCategoriesPerOwner: r.max_categories_per_owner,
      };
    },
  });
  return { limits: data, limitsLoading: isLoading };
}
