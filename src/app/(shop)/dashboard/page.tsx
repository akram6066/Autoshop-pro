"use client";

import { Suspense, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useLiveQuery } from "dexie-react-hooks";
import { useQuery } from "@tanstack/react-query";
import { getDb } from "@/lib/db/instance";
import { createClient } from "@/lib/supabase/client";
import { fetchAllProducts } from "@/lib/supabase/fetchAllProducts";
import { formatDate } from "@/lib/utils";
import { useAuthStore } from "@/stores/authStore";
import { useOnlineStatus } from "@/hooks/useOnlineStatus";
import { useSubscription } from "@/hooks/useSubscription";
import { useShopLimits } from "@/hooks/useShopLimits";
import { FREE_PLAN_LIMITS } from "@/lib/plans";
import { useTeam } from "@/hooks/useTeam";
import { useLowStockProducts } from "@/hooks/useLowStockProducts";
import type { Product, ProductVariant } from "@/types/app";
import DashboardSkeleton from "./loading";
import { SubscriptionBanner } from "./_components/SubscriptionBanner";
import { LimitSummaryBanner } from "./_components/LimitSummaryBanner";
import { PlanBadge } from "./_components/PlanBadge";
import { KPICards } from "./_components/KPICards";
import { LowStockTable } from "./_components/LowStockTable";
import { PendingOrdersTable } from "./_components/PendingOrdersTable";
import type { PendingOrder } from "./_components/PendingOrdersTable";

interface InventoryTotals {
  /** Distinct products (brands/items), not sizes. */
  products: number;
  /** Total pieces in stock: variant quantities when a product has sizes, else its own quantity. */
  units: number;
}

const NO_INVENTORY: InventoryTotals = { products: 0, units: 0 };

function summarizeInventory(
  products: Array<Pick<Product, "id" | "quantity">>,
  variants: Array<Pick<ProductVariant, "product_id" | "quantity">>,
): InventoryTotals {
  const unitsByVariantProduct = new Map<string, number>();
  for (const variant of variants) {
    unitsByVariantProduct.set(
      variant.product_id,
      (unitsByVariantProduct.get(variant.product_id) ?? 0) +
        (Number(variant.quantity) || 0),
    );
  }

  let units = 0;
  for (const product of products) {
    units +=
      unitsByVariantProduct.get(product.id) ?? (Number(product.quantity) || 0);
  }
  return { products: products.length, units };
}

function DashboardContent() {
  const user = useAuthStore((s) => s.user);
  const profile = useAuthStore((s) => s.profile);
  const shopsList = useAuthStore((s) => s.shops);
  const activeShopId = useAuthStore((s) => s.shopId) ?? shopsList[0]?.id;
  const { isOnline } = useOnlineStatus();
  const { sub, subLoading } = useSubscription();
  const { limits } = useShopLimits();

  // Live date tracking with automatic midnight rollover detection
  const [currentDate, setCurrentDate] = useState(() => new Date());

  useEffect(() => {
    function checkDateRoll() {
      const fresh = new Date();
      if (
        fresh.getFullYear() !== currentDate.getFullYear() ||
        fresh.getMonth() !== currentDate.getMonth() ||
        fresh.getDate() !== currentDate.getDate()
      ) {
        setCurrentDate(fresh);
      }
    }

    const interval = setInterval(checkDateRoll, 30_000);
    window.addEventListener("focus", checkDateRoll);
    document.addEventListener("visibilitychange", checkDateRoll);

    return () => {
      clearInterval(interval);
      window.removeEventListener("focus", checkDateRoll);
      document.removeEventListener("visibilitychange", checkDateRoll);
    };
  }, [currentDate]);

  const todayDateKey = useMemo(() => {
    const y = currentDate.getFullYear();
    const m = String(currentDate.getMonth() + 1).padStart(2, "0");
    const d = String(currentDate.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }, [currentDate]);

  const todayStart = useMemo(() => {
    const d = new Date(currentDate);
    d.setHours(0, 0, 0, 0);
    return d;
  }, [currentDate]);

  const todayEnd = useMemo(() => {
    const d = new Date(currentDate);
    d.setHours(23, 59, 59, 999);
    return d;
  }, [currentDate]);

  const monthStart = useMemo(() => {
    return new Date(currentDate.getFullYear(), currentDate.getMonth(), 1);
  }, [currentDate]);

  const shopIds = useMemo(() => shopsList.map((r) => r.id), [shopsList]);

  // React Query: Supabase today's sales (keyed by date to prevent serving yesterday's cache)
  const { data: onlineTodaySales, isLoading: salesLoading } = useQuery({
    queryKey: ["dashboard-today-sales", activeShopId, todayDateKey],
    queryFn: async () => {
      const supabase = createClient();
      const { data, error } = await supabase
        .from("sales")
        .select("id, total_amount, created_at, synced, status")
        .eq("shop_id", activeShopId!)
        .gte("created_at", todayStart.toISOString())
        .lte("created_at", todayEnd.toISOString())
        .neq("status", "voided");
      if (error) throw error;
      return data;
    },
    enabled: isOnline && !!activeShopId,
    staleTime: 30000,
  });

  const { items: lowStock, isLoading: lowStockLoading } =
    useLowStockProducts(activeShopId);

  // React Query: Supabase pending purchase orders
  const { data: onlinePOs, isLoading: posLoading } = useQuery({
    queryKey: ["dashboard-pending-pos", activeShopId],
    queryFn: async () => {
      const supabase = createClient();
      const { data, error } = await supabase
        .from("purchase_orders")
        .select("id, supplier_name, status, created_at")
        .eq("shop_id", activeShopId!)
        .in("status", ["draft", "ordered", "partial"])
        .order("created_at", { ascending: false })
        .limit(5);
      if (error) throw error;
      return data as PendingOrder[];
    },
    enabled: isOnline && !!activeShopId,
    staleTime: 60000,
  });

  // React Query: Supabase monthly sales count (keyed by month)
  const { data: onlineMonthlySalesCount } = useQuery({
    queryKey: [
      "dashboard-monthly-sales-count",
      activeShopId,
      todayDateKey.slice(0, 7),
    ],
    queryFn: async () => {
      const supabase = createClient();
      const { count, error } = await supabase
        .from("sales")
        .select("id", { count: "exact", head: true })
        .eq("shop_id", activeShopId!)
        .gte("created_at", monthStart.toISOString())
        .neq("status", "voided");
      if (error) throw error;
      return count ?? 0;
    },
    enabled: isOnline && !!activeShopId,
    staleTime: 60000,
  });

  // React Query: Supabase unique product/brand counts per shop
  const { data: onlineProductCounts } = useQuery({
    queryKey: ["dashboard-product-counts", shopIds],
    queryFn: async () => {
      const supabase = createClient();
      const counts = await Promise.all(
        shopIds.map(async (id) => {
          const products = await fetchAllProducts(supabase, id);
          if (products.length === 0) return [id, NO_INVENTORY] as const;
          const productIds = products.map((p) => p.id);
          const { data: variants } = await supabase
            .from("product_variants")
            .select("product_id, quantity")
            .in("product_id", productIds);

          return [
            id,
            summarizeInventory(
              products,
              (variants as Pick<ProductVariant, "product_id" | "quantity">[]) ??
                [],
            ),
          ] as const;
        }),
      );
      return Object.fromEntries(counts);
    },
    enabled: isOnline && shopIds.length > 0,
    staleTime: 60000,
  });

  // Removed onlineInventoryUnitCount as we now use productCount for the KPI

  // useTeam hook: client-side team (online)
  const { data: teamMembers } = useTeam(activeShopId);

  // Dexie live queries (reactive local storage cache)
  const localTodaySales = useLiveQuery(async () => {
    if (!activeShopId) return [];
    const db = getDb();
    return db.sales
      .where("shop_id")
      .equals(activeShopId)
      .filter((s) => {
        if (s.status === "voided") return false;
        const d = new Date(s.created_at);
        return d >= todayStart && d <= todayEnd;
      })
      .toArray();
  }, [activeShopId, todayStart, todayEnd]);

  const localPOs = useLiveQuery(async () => {
    if (!activeShopId) return [];
    const db = getDb();
    return db.purchase_orders
      .where("shop_id")
      .equals(activeShopId)
      .filter((po) => po.status === "draft" || po.status === "partial")
      .reverse()
      .limit(5)
      .toArray();
  }, [activeShopId]);

  const localMonthlySalesCount = useLiveQuery(async () => {
    if (!activeShopId) return 0;
    const db = getDb();
    return db.sales
      .where("shop_id")
      .equals(activeShopId)
      .filter(
        (s) => s.status !== "voided" && new Date(s.created_at) >= monthStart,
      )
      .count();
  }, [activeShopId, monthStart]);

  const localProductCounts = useLiveQuery(async () => {
    if (shopIds.length === 0) return {};
    const db = getDb();
    const counts = await Promise.all(
      shopIds.map(async (id) => {
        const products = (
          await db.products.where("shop_id").equals(id).toArray()
        ).filter((p) => !p.is_archived);
        const productIds = new Set(products.map((p) => p.id));
        const variants = (await db.product_variants.toArray()).filter((v) =>
          productIds.has(v.product_id),
        );
        return [id, summarizeInventory(products, variants)] as const;
      }),
    );
    return Object.fromEntries(counts);
  }, [shopIds]);

  // Removed localInventoryUnitCount as we now use productCount

  // Combine online (Supabase) + local data immediately so new sales reflect without delay
  const todaySales = useMemo(() => {
    const validLocal = (localTodaySales ?? []).filter(
      (s) => s.status !== "voided",
    );
    if (!isOnline || !onlineTodaySales) {
      return validLocal;
    }
    const onlineValid = onlineTodaySales.filter((s) => s.status !== "voided");
    const onlineIds = new Set(onlineValid.map((s) => s.id));
    // Only unsynced local sales are "pending". A synced local sale that is
    // absent from the online list was voided (or otherwise excluded) on the
    // server and must not be resurrected from the cache.
    const localPending = validLocal.filter(
      (s) => !s.synced && !onlineIds.has(s.id),
    );
    return [...onlineValid, ...localPending];
  }, [isOnline, onlineTodaySales, localTodaySales]);

  const pendingOrders = useMemo(() => {
    if (!isOnline || !onlinePOs) {
      return (localPOs as PendingOrder[]) ?? [];
    }
    return onlinePOs;
  }, [isOnline, onlinePOs, localPOs]);

  const monthlySalesCount = useMemo(() => {
    if (!isOnline || onlineMonthlySalesCount === undefined) {
      return localMonthlySalesCount ?? 0;
    }
    return onlineMonthlySalesCount;
  }, [isOnline, onlineMonthlySalesCount, localMonthlySalesCount]);

  const countMap = useMemo(() => {
    if (!isOnline || !onlineProductCounts) {
      return localProductCounts ?? {};
    }
    return onlineProductCounts;
  }, [isOnline, onlineProductCounts, localProductCounts]);

  // Removed inventoryUnitCount useMemo

  const staffCount = useMemo(() => {
    if (!isOnline || !teamMembers) {
      return 0;
    }
    return teamMembers.filter((m) => m.role === "staff").length;
  }, [isOnline, teamMembers]);

  // Handle initial IndexedDB / query loading state
  const isDataLoading =
    localTodaySales === undefined ||
    localPOs === undefined ||
    localProductCounts === undefined ||
    lowStockLoading ||
    subLoading ||
    (isOnline && (salesLoading || posLoading));

  if (isDataLoading) {
    return <DashboardSkeleton />;
  }

  if (!user || !profile || !activeShopId) return null;

  const activeShopMeta = shopsList.find((m) => m.id === activeShopId);
  const activeShopName = activeShopMeta?.name;
  const activeProductCount = (countMap[activeShopId] ?? NO_INVENTORY).products;

  const orderCount = todaySales.length;
  const totalRevenue = todaySales.reduce(
    (sum, s) => sum + Number(s.total_amount),
    0,
  );

  const isOwner = shopsList.some((r) => r.role === "owner");

  // Subscription banner logic
  // Paid plans only (trials have their own banner). Shown when the plan has ended, or is
  // within a week of ending, so the owner can renew before limits drop to Free.
  const subActive = sub ? sub.isActive : false;
  const subDays = sub ? sub.daysLeft : 0;
  const isPaidPlan = !!sub && sub.plan.priceKes > 0 && !sub.isAdminOverride;
  const planEnded =
    isPaidPlan && sub.status !== "trial" && sub.status !== "free" && !subActive;
  const planEnding =
    isPaidPlan &&
    (sub.status === "active" || sub.status === "cancelled") &&
    subActive &&
    (subDays <= 7 || !!sub.inGrace);
  const showBanner = isOwner && (planEnded || planEnding);
  const bannerUrgent =
    showBanner && (planEnded || subDays <= 3 || !!sub?.inGrace);

  const showLimitBanner = isOwner && !!limits;

  const hour = currentDate.getHours();
  const greeting =
    hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
  const firstName = profile.full_name?.split(" ")[0] || "there";

  return (
    <div>
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between mb-8">
        <div>
          <p className="text-sm font-medium text-[var(--color-ink-secondary)] mb-1">
            {greeting}, {firstName}
          </p>
          <div className="flex items-center gap-3 flex-wrap">
            <h1 className="text-2xl sm:text-3xl font-bold text-[var(--color-ink-primary)] tracking-tight">
              Dashboard
            </h1>
            {sub && <PlanBadge sub={sub} />}
          </div>
          <p className="text-sm mt-1 text-[var(--color-ink-secondary)]">
            {formatDate(currentDate.toISOString())}
          </p>
        </div>
        <div className="flex gap-2 sm:flex-shrink-0">
          <Link
            href="/inventory/new"
            className="flex-1 sm:flex-none text-center px-4 py-2 bg-[var(--color-surface-2)] hover:bg-[var(--color-surface-3)] text-[var(--color-ink-primary)] font-medium rounded-xl border border-[var(--color-border-subtle)] transition-colors shadow-sm text-sm"
          >
            Add Product
          </Link>
          <Link
            href="/pos"
            className="flex-1 sm:flex-none text-center px-4 py-2 bg-brand-500 hover:bg-brand-600 text-white font-bold rounded-xl transition-colors shadow-[0_0_15px_rgba(59,110,245,0.3)] text-sm"
          >
            New Sale
          </Link>
        </div>
      </div>

      {/* Subscription banner — paid plan expired/expiring */}
      {showBanner && (
        <SubscriptionBanner
          subActive={subActive}
          subDays={subDays}
          bannerUrgent={!!bannerUrgent}
          inGrace={!!sub?.inGrace}
          planName={sub!.plan.displayName}
          priceKes={sub!.plan.priceKes}
          freeLimitsText={`${FREE_PLAN_LIMITS.maxShops} shop, ${FREE_PLAN_LIMITS.maxProductsPerShop} products, ${FREE_PLAN_LIMITS.maxStaffPerShop} staff`}
        />
      )}

      {/* Limit warning — shown when approaching or at plan limits */}
      {showLimitBanner && (
        <LimitSummaryBanner
          products={{
            current: activeProductCount,
            max: limits!.maxProductsPerShop,
          }}
          sales={{
            current: monthlySalesCount,
            max: limits!.maxSalesPerMonth,
          }}
          staff={{ current: staffCount, max: limits!.maxStaffPerShop }}
        />
      )}

      {/* Today KPIs */}
      <p className="text-xs font-semibold uppercase tracking-wider text-[var(--color-ink-secondary)] mb-4 mt-2">
        Today — {activeShopName}
      </p>
      <KPICards
        totalRevenue={totalRevenue}
        orderCount={orderCount}
        lowStockCount={lowStock.length}
        productCount={(countMap[activeShopId] ?? NO_INVENTORY).products}
        unitCount={(countMap[activeShopId] ?? NO_INVENTORY).units}
      />

      {/* Low stock table */}
      <LowStockTable items={lowStock} />

      {/* Pending purchase orders */}
      <PendingOrdersTable orders={pendingOrders} />

      {lowStock.length === 0 && orderCount === 0 && (
        <div className="card p-12 text-center animate-fade-in-up">
          <div className="inline-flex items-center justify-center w-16 h-16 rounded-full mb-6 bg-success/10 border border-success/20 shadow-[0_0_15px_var(--color-success-light)] relative">
            <div className="absolute inset-0 rounded-full animate-ping bg-success/20"></div>
            <svg width="28" height="28" fill="none" viewBox="0 0 24 24">
              <path
                d="M5 12l5 5L20 7"
                stroke="var(--color-success)"
                strokeWidth="3"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </div>
          <h3 className="text-xl font-bold text-[var(--color-ink-primary)] mb-2 tracking-tight">
            All clear
          </h3>
          <p className="text-[var(--color-ink-secondary)] font-medium max-w-sm mx-auto">
            No low stock alerts. Head over to the POS to record your first sale
            of the day.
          </p>
        </div>
      )}
    </div>
  );
}

export default function DashboardPage() {
  return (
    <Suspense fallback={<DashboardSkeleton />}>
      <DashboardContent />
    </Suspense>
  );
}
