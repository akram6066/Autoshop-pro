"use client";

import { useLiveQuery } from "dexie-react-hooks";
import { useQuery } from "@tanstack/react-query";
import { getDb } from "@/lib/db/instance";
import { createClient } from "@/lib/supabase/client";
import { fetchAllProducts } from "@/lib/supabase/fetchAllProducts";
import { useOnlineStatus } from "@/hooks/useOnlineStatus";
import {
  buildLocalLowStockItems,
  enrichOnlineLowStockItems,
  type LowStockLevelRow,
  type LowStockVariantRow,
} from "@/lib/inventory/lowStock";
import type { LowStockProduct } from "@/types/app";

const ENRICH_BATCH_SIZE = 200;

export const lowStockKeys = {
  all: (shopId: string) => ["dashboard-low-stock", shopId] as const,
};

function chunkArray<T>(items: ReadonlyArray<T>, size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

export function useLowStockProducts(shopId: string | null | undefined) {
  const { isOnline } = useOnlineStatus();

  const onlineQuery = useQuery({
    queryKey: lowStockKeys.all(shopId ?? ""),
    queryFn: async (): Promise<LowStockProduct[]> => {
      const supabase = createClient();
      const [rpcRes, activeProducts] = await Promise.all([
        supabase.rpc("get_low_stock_products", {
          p_shop_id: shopId!,
        }),
        fetchAllProducts(supabase, shopId!),
      ]);

      if (rpcRes.error) throw rpcRes.error;

      const rpcRows = (rpcRes.data ?? []) as LowStockProduct[];
      const activeIds = new Set(activeProducts.map((p) => p.id));
      const productIds = Array.from(
        new Set(
          rpcRows.filter((row) => activeIds.has(row.id)).map((row) => row.id),
        ),
      );

      const variants: LowStockVariantRow[] = [];
      const levels: LowStockLevelRow[] = [];
      let variantsLoaded = true;

      if (productIds.length > 0) {
        const batches = chunkArray(productIds, ENRICH_BATCH_SIZE);
        const batchResults = await Promise.all(
          batches.map(async (batch) => {
            try {
              const [variantsRes, levelsRes] = await Promise.all([
                supabase
                  .from("product_variants")
                  .select(
                    "id, product_id, size, sku, quantity, min_stock, created_at",
                  )
                  .in("product_id", batch),
                supabase
                  .from("inventory_levels")
                  .select("product_id, variant_id, updated_at")
                  .eq("shop_id", shopId!)
                  .in("product_id", batch),
              ]);
              return { variantsRes, levelsRes };
            } catch (err) {
              console.warn(
                "[useLowStockProducts] Failed to load enrichment batch:",
                err,
              );
              return null;
            }
          }),
        );

        for (const res of batchResults) {
          if (!res) {
            variantsLoaded = false;
            continue;
          }

          if (res.variantsRes.error) {
            variantsLoaded = false;
            console.warn(
              "[useLowStockProducts] Failed to load product_variants:",
              res.variantsRes.error,
            );
          } else if (res.variantsRes.data) {
            variants.push(...(res.variantsRes.data as LowStockVariantRow[]));
          }

          if (res.levelsRes.error) {
            console.warn(
              "[useLowStockProducts] Failed to load inventory_levels:",
              res.levelsRes.error,
            );
          } else if (res.levelsRes.data) {
            levels.push(...(res.levelsRes.data as LowStockLevelRow[]));
          }
        }
      }

      return enrichOnlineLowStockItems({
        rpcRows,
        activeProducts,
        variants,
        levels,
        variantsLoaded,
      });
    },
    enabled: isOnline && !!shopId,
    staleTime: 60_000,
  });

  const localLowStock = useLiveQuery(async () => {
    if (!shopId) return [];
    const db = getDb();
    const products = await db.products
      .where("shop_id")
      .equals(shopId)
      .toArray();
    const activeIds = products.filter((p) => !p.is_archived).map((p) => p.id);

    const [variants, levels] = await Promise.all([
      activeIds.length > 0
        ? db.product_variants.where("product_id").anyOf(activeIds).toArray()
        : Promise.resolve([]),
      db.inventory_levels.where("shop_id").equals(shopId).toArray(),
    ]);

    return buildLocalLowStockItems({
      products,
      variants,
      levels,
    });
  }, [shopId]);

  const items =
    !isOnline || onlineQuery.data === undefined
      ? (localLowStock ?? [])
      : onlineQuery.data;

  const isLoading =
    localLowStock === undefined ||
    (isOnline && onlineQuery.isLoading && onlineQuery.data === undefined);

  return {
    items,
    isLoading,
    isRefetching: onlineQuery.isRefetching,
    refetch: onlineQuery.refetch,
  };
}
