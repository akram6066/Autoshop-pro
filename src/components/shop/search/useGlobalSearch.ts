"use client";

import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { createClient } from "@/lib/supabase/client";
import { fetchAllProducts } from "@/lib/supabase/fetchAllProducts";
import { useProducts } from "@/hooks/useProducts";
import { useShopVariants } from "@/hooks/useVariants";
import { useAuthStore, selectShopId, selectShops } from "@/stores/authStore";
import type { ProductVariant, ShopWithRole } from "@/types/app";
import { groupVariants, type ShopCatalog } from "./searchCatalog";

const PAGE = 1000;

async function fetchRoomMap(shopId: string): Promise<Record<string, string>> {
  const { data, error } = await createClient()
    .from("rooms")
    .select("id, name")
    .eq("shop_id", shopId);
  if (error) throw error;
  return Object.fromEntries(
    (data as { id: string; name: string }[]).map((r) => [r.id, r.name]),
  );
}

/** Variants for several shops in one paged query (RLS still applies). */
async function fetchVariantsForShops(
  shopIds: string[],
): Promise<ProductVariant[]> {
  const supabase = createClient();
  const all: ProductVariant[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from("product_variants")
      .select("*, products!inner(shop_id)")
      .in("products.shop_id", shopIds)
      .order("id")
      .range(from, from + PAGE - 1);
    if (error) throw error;
    const rows = (data ?? []) as (ProductVariant & { products?: unknown })[];
    for (const { products: _joined, ...variant } of rows) {
      void _joined;
      all.push(variant as ProductVariant);
    }
    if (rows.length < PAGE) break;
  }
  return all;
}

async function fetchOtherCatalogs(
  shops: ShopWithRole[],
): Promise<ShopCatalog[]> {
  const supabase = createClient();
  const [variants, perShop] = await Promise.all([
    fetchVariantsForShops(shops.map((s) => s.id)),
    Promise.all(
      shops.map(async (shop) => {
        const [products, roomMap] = await Promise.all([
          fetchAllProducts(supabase, shop.id),
          fetchRoomMap(shop.id).catch(() => ({}) as Record<string, string>),
        ]);
        return { shop, products, roomMap };
      }),
    ),
  ]);
  const variantsByProduct = groupVariants(variants);
  return perShop.map(({ shop, products, roomMap }) => ({
    shop,
    isActive: false,
    products,
    variantsByProduct,
    roomMap,
  }));
}

/**
 * Catalogs to search. The active shop always comes from the offline-capable
 * hooks. Owners also get every OTHER shop they own, fetched lazily (only while
 * the search dialog is mounted). Shops where the user is only staff are never
 * included.
 */
export function useGlobalSearchData() {
  const shopId = useAuthStore(selectShopId);
  const shops = useAuthStore(selectShops);
  const activeShop = shops.find((s) => s.id === shopId) ?? null;

  const { data: products = [], isLoading: productsLoading } =
    useProducts(shopId);
  const { data: allVariants = [] } = useShopVariants(shopId);
  const { data: roomMap = {} } = useQuery({
    queryKey: ["search-rooms", shopId],
    queryFn: () => fetchRoomMap(shopId!),
    enabled: !!shopId,
    staleTime: 1000 * 60 * 5,
  });

  const otherShops = useMemo(
    () =>
      shops
        .filter((s) => s.id !== shopId && s.role === "owner")
        .sort((a, b) => a.name.localeCompare(b.name)),
    [shops, shopId],
  );

  const others = useQuery({
    queryKey: ["search-other-shops", otherShops.map((s) => s.id).join(",")],
    queryFn: () => fetchOtherCatalogs(otherShops),
    enabled: otherShops.length > 0,
    staleTime: 1000 * 60,
    gcTime: 1000 * 60 * 5,
    retry: 1,
  });

  const activeCatalog = useMemo<ShopCatalog | null>(
    () =>
      activeShop
        ? {
            shop: activeShop,
            isActive: true,
            products,
            variantsByProduct: groupVariants(allVariants),
            roomMap,
          }
        : null,
    [activeShop, products, allVariants, roomMap],
  );

  const catalogs = useMemo(
    () => [...(activeCatalog ? [activeCatalog] : []), ...(others.data ?? [])],
    [activeCatalog, others.data],
  );

  return {
    catalogs,
    otherShopCount: otherShops.length,
    isLoadingActive: productsLoading,
    isLoadingOthers: otherShops.length > 0 && others.isPending,
    othersFailed: others.isError,
  };
}
