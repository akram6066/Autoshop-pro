"use client";

import {
  useQuery,
  useMutation,
  useQueryClient,
  type UseQueryResult,
} from "@tanstack/react-query";
import { createClient } from "@/lib/supabase/client";
import { isSameScope } from "@/lib/query/client";
import { fetchAllProducts } from "@/lib/supabase/fetchAllProducts";
import {
  getDb,
  getLocalInventoryLevels,
  getLocalProducts,
  levelRowKey,
  seedProducts,
  type OptimisticDelta,
} from "@/lib/db/instance";
import { enqueue, notifyQueueChanged } from "@/lib/sync/queue";
import { getDeviceId } from "@/lib/utils";
import { useAuthStore } from "@/stores/authStore";
import { canSetPricesIn } from "@/hooks/useCanSetPrices";
import {
  withoutStaffPriceOnCreate,
  withoutStaffPriceOnUpdate,
} from "@/lib/products/pricePolicy";
import type { Product } from "@/types/app";
import type { Json } from "@/types/database";
import type { MutationResult } from "@/types/mutations";
import { inventoryLevelKeys, type LevelRow } from "@/hooks/useInventoryLevels";
import { normalizeError } from "@/lib/api/errors";
import {
  transferPreviewSchema,
  transferStockSchema,
  toTransferRpcArgs,
  type TransferPreview,
  type TransferStockInput,
} from "@/lib/validations/transfers";

// Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬ Query Keys Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬

export const productKeys = {
  all: (shopId: string) => ["products", shopId] as const,
  detail: (shopId: string, id: string) => ["products", shopId, id] as const,
};

// Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬ Fetch (network-first, IndexedDB fallback) Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬

async function fetchProducts(shopId: string): Promise<Product[]> {
  const supabase = createClient();
  try {
    const data = await fetchAllProducts(supabase, shopId);
    const activeProducts = data.filter((p) => !p.is_archived);
    const adjustedProducts = await seedProducts(shopId, activeProducts);
    return adjustedProducts.filter((p) => !p.is_archived);
  } catch (err) {
    console.warn("[useProducts] Supabase fetch failed, using IndexedDB:", err);
    return getLocalProducts(shopId);
  }
}

// Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬ Hooks Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬

export function useProducts(shopId: string | null): UseQueryResult<Product[]> {
  return useQuery({
    queryKey: shopId ? productKeys.all(shopId) : ["products-disabled"],
    queryFn: () => fetchProducts(shopId!),
    enabled: !!shopId,
    staleTime: 1000 * 60 * 2,
    gcTime: 1000 * 60 * 10,
    // Keep the previous list while the SAME shop refetches, but never show another shop's list
    // while a different shop loads (a shop switch changes the key).
    placeholderData: (previousData, previousQuery) =>
      isSameScope(previousQuery, shopId) ? (previousData ?? []) : [],
  });
}

export function useProductWithStatus(
  shopId: string | null,
  productId: string | null,
) {
  const { data: products, isLoading: productsLoading } = useProducts(shopId);
  const fromCache = products?.find((p) => p.id === productId);

  const singleQuery = useQuery({
    queryKey:
      shopId && productId
        ? productKeys.detail(shopId, productId)
        : ["product-disabled"],
    queryFn: async (): Promise<Product | null> => {
      if (!shopId || !productId) return null;
      const supabase = createClient();
      const { data, error } = await supabase
        .from("products")
        .select("*")
        .eq("id", productId)
        .eq("shop_id", shopId)
        .maybeSingle();
      if (error || !data) return null;
      return data as Product;
    },
    enabled: !!shopId && !!productId && !fromCache,
    staleTime: 1000 * 60 * 2,
  });

  const product = fromCache ?? singleQuery.data ?? null;
  // True until we know for sure whether the product exists, so callers can
  // show a skeleton instead of flashing "Product not found".
  const isLoading =
    !product &&
    (!shopId ||
      !productId ||
      (productsLoading && !products) ||
      singleQuery.isLoading);
  return { product, isLoading };
}

export function useProduct(shopId: string | null, productId: string | null) {
  return useProductWithStatus(shopId, productId).product;
}

// Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬ Mutations Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬

interface CreateProductInput {
  shopId: string;
  data: Omit<Product, "id" | "shop_id" | "updated_at">;
}

export function useCreateProduct() {
  const qc = useQueryClient();
  const supabase = createClient();

  return useMutation({
    mutationFn: async ({
      shopId,
      data,
    }: CreateProductInput): Promise<MutationResult<Product>> => {
      const now = new Date().toISOString();
      // Staff never submit a price: the product is created at 0 and the owner
      // sets it later (manage_product refuses a staff-supplied price).
      const payload: Product = {
        id: crypto.randomUUID(),
        shop_id: shopId,
        updated_at: now,
        is_archived: false,
        ...withoutStaffPriceOnCreate(data, canSetPricesIn(shopId)),
      };

      // 1. Optimistically write to Dexie and TanStack Query cache instantly
      try {
        await getDb().products.put(payload);
        qc.setQueryData<Product[]>(productKeys.all(shopId), (old = []) => {
          const filtered = old.filter((p) => p.id !== payload.id);
          return [payload, ...filtered];
        });
      } catch (err) {
        console.warn("[useCreateProduct] Optimistic cache update failed:", err);
      }

      let rpcError: unknown = null;
      let isNetworkError = false;
      try {
        const { error } = await supabase.rpc("manage_product", {
          p_op: "INSERT",
          p_product: payload as unknown as Json,
        });
        if (error) {
          rpcError = error;
        }
      } catch (err) {
        console.warn(
          "[useProducts] manage_product RPC failed with exception, falling back to offline:",
          err,
        );
        rpcError = err || new Error("Failed to connect to Supabase");
        isNetworkError = true;
      }

      try {
        if (rpcError) {
          if (!isNetworkError) {
            // Roll back cache on business logic rejection (e.g. unique constraint)
            qc.setQueryData<Product[]>(productKeys.all(shopId), (old = []) =>
              old.filter((p) => p.id !== payload.id),
            );
            await getDb()
              .products.delete(payload.id)
              .catch(() => {});
            throw rpcError;
          }
          await enqueue(shopId, "MANAGE_PRODUCT", {
            op: "INSERT",
            product: payload as unknown as Record<string, unknown>,
          });
          return { status: "offline", data: payload };
        }

        return { status: "success", data: payload };
      } catch (err) {
        return {
          status: "error",
          error: normalizeError(err, "Failed to create product"),
        };
      }
    },
    onSuccess: (result, { shopId }) => {
      if (result.status !== "error" && result.data) {
        qc.setQueryData<Product[]>(productKeys.all(shopId), (old = []) => {
          const filtered = old.filter((p) => p.id !== result.data!.id);
          return [result.data!, ...filtered];
        });
        qc.invalidateQueries({
          queryKey: productKeys.all(shopId),
          refetchType: "none",
        });
        qc.invalidateQueries({ queryKey: ["inventory_levels", shopId] });
        qc.invalidateQueries({ queryKey: ["dashboard-low-stock", shopId] });
        qc.invalidateQueries({ queryKey: ["dashboard-product-counts"] });
      }
    },
  });
}

interface UpdateProductInput {
  shopId: string;
  productId: string;
  changes: Partial<Omit<Product, "id" | "shop_id">>;
  quantityDelta?: number;
}

export function useUpdateProduct() {
  const qc = useQueryClient();
  const supabase = createClient();
  const userId = useAuthStore((s) => s.user?.id ?? "");

  return useMutation({
    mutationFn: async ({
      shopId,
      productId,
      changes,
      quantityDelta,
    }: UpdateProductInput): Promise<MutationResult<{ shopId: string }>> => {
      const now = new Date().toISOString();
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { quantity, ...otherChanges } = changes;
      // Staff never submit a price change (refused by manage_product).
      const payload = {
        ...withoutStaffPriceOnUpdate(otherChanges, canSetPricesIn(shopId)),
        updated_at: now,
      };

      let rpcError: unknown = null;
      let isNetworkError = false;
      try {
        const { error } = await supabase.rpc("manage_product", {
          p_op: "UPDATE",
          p_product: {
            id: productId,
            shop_id: shopId,
            ...payload,
          } as unknown as Json,
        });
        if (error) {
          rpcError = error;
        }
      } catch (err) {
        console.warn(
          "[useProducts] manage_product RPC failed with exception, falling back to offline:",
          err,
        );
        rpcError = err || new Error("Failed to connect to Supabase");
        isNetworkError = true;
      }

      try {
        if (rpcError && !isNetworkError) {
          throw rpcError;
        }

        const isOffline = !!rpcError;

        if (isOffline) {
          await enqueue(shopId, "MANAGE_PRODUCT", {
            op: "UPDATE",
            product: {
              id: productId,
              shop_id: shopId,
              ...payload,
            } as unknown as Record<string, unknown>,
          });
        }

        if (quantityDelta !== undefined && quantityDelta !== 0) {
          const movementPayload = {
            id: crypto.randomUUID(),
            shop_id: shopId,
            product_id: productId,
            type: quantityDelta > 0 ? "IN" : "OUT",
            delta: Math.abs(quantityDelta),
            snapshot_qty: 0,
            seq: Date.now(),
            device_id: getDeviceId(),
            reason: "adjustment",
            user_id: userId,
            synced: !isOffline,
            conflict_flag: false,
            created_at: now,
          };
          await enqueue(shopId, "RECORD_STOCK_MOVEMENT", {
            movement: movementPayload,
          });

          await getDb()
            .products.where("id")
            .equals(productId)
            .modify((p) => {
              p.quantity = Math.max(0, p.quantity + quantityDelta);
              p.updated_at = now;
            });
        }

        await getDb().products.update(productId, payload);

        return isOffline
          ? { status: "offline", data: { shopId } }
          : { status: "success", data: { shopId } };
      } catch (err) {
        return {
          status: "error",
          error: normalizeError(err, "Failed to update product"),
        };
      }
    },
    onSuccess: (result, { shopId, productId, changes, quantityDelta }) => {
      if (result.status !== "error") {
        qc.setQueryData<Product[]>(productKeys.all(shopId), (old = []) => {
          return old.map((p) => {
            if (p.id !== productId) return p;
            const nextQty =
              quantityDelta !== undefined
                ? Math.max(0, p.quantity + quantityDelta)
                : p.quantity;
            return {
              ...p,
              ...withoutStaffPriceOnUpdate(changes, canSetPricesIn(shopId)),
              quantity: nextQty,
            };
          });
        });
        qc.invalidateQueries({
          queryKey: productKeys.all(shopId),
          refetchType: "none",
        });
        qc.invalidateQueries({ queryKey: ["inventory_levels", shopId] });
        qc.invalidateQueries({ queryKey: ["dashboard-low-stock", shopId] });
        qc.invalidateQueries({ queryKey: ["dashboard-product-counts"] });
      }
    },
  });
}

export type RestockProductInput = {
  shopId: string;
  productId: string;
  quantityAdded: number;
  locationId?: string | null;
  reason?: "restock" | "adjustment";
};

export function useRestockProduct() {
  const qc = useQueryClient();
  const supabase = createClient();
  const userId = useAuthStore((s) => s.user?.id ?? "");

  return useMutation({
    mutationFn: async ({
      shopId,
      productId,
      quantityAdded,
      locationId,
      reason = "restock",
    }: RestockProductInput): Promise<MutationResult<{ shopId: string }>> => {
      if (quantityAdded <= 0) {
        return {
          status: "error",
          error: new Error("Quantity must be greater than 0"),
        };
      }

      const now = new Date().toISOString();
      const movementPayload = {
        id: crypto.randomUUID(),
        shop_id: shopId,
        product_id: productId,
        location_id: locationId ?? null,
        type: "IN",
        delta: quantityAdded,
        snapshot_qty: 0,
        seq: Date.now(),
        device_id: getDeviceId(),
        reason,
        user_id: userId,
        synced: false, // We'll set this below
        conflict_flag: false,
        created_at: now,
      };

      let rpcError: unknown = null;
      let isNetworkError = false;
      try {
        const { error } = await supabase.rpc("record_stock_movement", {
          p_movement: movementPayload as unknown as Json,
        });
        if (error) {
          rpcError = error;
        }
      } catch (err) {
        console.warn(
          "[useProducts] record_stock_movement RPC failed, falling back to offline:",
          err,
        );
        rpcError = err || new Error("Failed to connect to Supabase");
        isNetworkError = true;
      }

      try {
        if (rpcError && !isNetworkError) {
          throw rpcError;
        }

        const isOffline = !!rpcError;
        movementPayload.synced = !isOffline;

        const db = getDb();
        const existingProd = await db.products.get(productId);
        const effectiveRoomId = locationId ?? existingProd?.room_id ?? null;
        const appliedDeltas: OptimisticDelta[] = [
          {
            kind: "product",
            productId,
            delta: quantityAdded,
          },
        ];

        if (effectiveRoomId) {
          const key = levelRowKey(effectiveRoomId, productId, null);
          const existingLvl = await db.inventory_levels.get(key);
          if (existingLvl) {
            await db.inventory_levels.update(key, {
              quantity: existingLvl.quantity + quantityAdded,
              updated_at: now,
            });
          } else {
            await db.inventory_levels.put({
              id: key,
              shop_id: shopId,
              room_id: effectiveRoomId,
              product_id: productId,
              variant_id: null,
              quantity: quantityAdded,
              min_stock: 0,
              updated_at: now,
            });
          }
          appliedDeltas.push({
            kind: "level",
            shopId,
            roomId: effectiveRoomId,
            productId,
            variantId: null,
            delta: quantityAdded,
          });
        }

        if (isOffline) {
          await enqueue(shopId, "RECORD_STOCK_MOVEMENT", {
            movement: movementPayload,
            __localDeltaApplied: true,
            __appliedDeltas: appliedDeltas,
          });
        } else {
          // If online, record the movement locally so it's in history,
          // though the server already processed it, it's good for offline viewing of history.
          // The sync engine doesn't automatically pull movements yet unless requested.
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          await db.stock_movements.put(movementPayload as any);
        }

        // Update local product quantity
        await db.products
          .where("id")
          .equals(productId)
          .modify((p) => {
            p.quantity = Math.max(0, p.quantity + quantityAdded);
            p.updated_at = now;
          });

        return isOffline
          ? { status: "offline", data: { shopId } }
          : { status: "success", data: { shopId } };
      } catch (err) {
        return {
          status: "error",
          error: normalizeError(err, "Failed to restock product"),
        };
      }
    },
    onSuccess: (result, { shopId, productId, quantityAdded }) => {
      if (result.status !== "error") {
        qc.setQueryData<Product[]>(productKeys.all(shopId), (old = []) => {
          if (!old) return old;
          return old.map((p) =>
            p.id === productId
              ? { ...p, quantity: Math.max(0, p.quantity + quantityAdded) }
              : p,
          );
        });
        qc.invalidateQueries({
          queryKey: productKeys.all(shopId),
          refetchType: "none",
        });
        qc.invalidateQueries({ queryKey: ["inventory_levels", shopId] });
        qc.invalidateQueries({ queryKey: ["inventory-levels", shopId] });
        qc.invalidateQueries({ queryKey: ["inventory-movements", productId] });
        qc.invalidateQueries({ queryKey: ["product-timeline", productId] });
        qc.invalidateQueries({ queryKey: ["dashboard-low-stock", shopId] });
        qc.invalidateQueries({ queryKey: ["dashboard-product-counts"] });
      }
    },
  });
}
export function useDeleteProduct() {
  const qc = useQueryClient();
  const supabase = createClient();

  return useMutation({
    mutationFn: async ({
      shopId,
      productId,
    }: {
      shopId: string;
      productId: string;
    }): Promise<MutationResult<{ shopId: string }>> => {
      let rpcError: unknown = null;
      let isNetworkError = false;

      try {
        const { error } = await supabase.rpc("manage_product", {
          p_op: "DELETE",
          p_product: { id: productId, shop_id: shopId } as unknown as Json,
        });
        if (error) {
          rpcError = error;
        }
      } catch (err) {
        console.warn(
          "[useProducts] DELETE failed with exception, falling back to offline:",
          err,
        );
        rpcError = err || new Error("Failed to connect to Supabase");
        isNetworkError = true;
      }

      try {
        // If it's a business logic error from the server (like "Not Authorized"), throw immediately.
        if (rpcError && !isNetworkError) {
          throw rpcError;
        }

        const isOffline = !!rpcError;

        if (isOffline) {
          await enqueue(shopId, "MANAGE_PRODUCT", {
            op: "DELETE",
            product: { id: productId, shop_id: shopId } as unknown as Record<
              string,
              unknown
            >,
          });
        }

        // Only delete from local IndexedDB if we successfully deleted on the server,
        // or if we safely enqueued it while offline.
        const db = getDb();
        await db.transaction(
          "rw",
          [db.products, db.product_variants],
          async () => {
            await db.products.delete(productId);
            const orphanedVariants = await db.product_variants
              .where("product_id")
              .equals(productId)
              .toArray();
            if (orphanedVariants.length > 0) {
              await db.product_variants.bulkDelete(
                orphanedVariants.map((v) => v.id),
              );
            }
          },
        );

        return isOffline
          ? { status: "offline", data: { shopId } }
          : { status: "success", data: { shopId } };
      } catch (err) {
        return {
          status: "error",
          error: normalizeError(err, "Failed to delete product"),
        };
      }
    },
    onSuccess: (result, { shopId, productId }) => {
      if (result.status !== "error") {
        qc.setQueryData(productKeys.all(shopId), (old?: Product[]) =>
          old ? old.filter((p) => p.id !== productId) : [],
        );
        qc.setQueryData(
          ["dashboard-low-stock", shopId],
          (old?: Array<{ id: string }>) =>
            old ? old.filter((item) => item.id !== productId) : [],
        );
        qc.removeQueries({ queryKey: productKeys.detail(shopId, productId) });
        qc.invalidateQueries({
          queryKey: productKeys.all(shopId),
          refetchType: "none",
        });
        qc.invalidateQueries({ queryKey: ["inventory-levels", shopId] });
        qc.invalidateQueries({ queryKey: ["inventory_levels", shopId] });
        qc.invalidateQueries({ queryKey: ["shop-variants", shopId] });
        qc.invalidateQueries({ queryKey: ["dashboard-low-stock", shopId] });
        qc.invalidateQueries({ queryKey: ["dashboard-product-counts"] });
        qc.invalidateQueries({ queryKey: ["shop-notifications", shopId] });
      }
    },
  });
}

export function useBulkDeleteProducts() {
  const qc = useQueryClient();
  const supabase = createClient();

  return useMutation({
    mutationFn: async ({
      shopId,
      productIds,
    }: {
      shopId: string;
      productIds: string[];
    }): Promise<MutationResult<{ shopId: string; count: number }>> => {
      if (productIds.length === 0) {
        return { status: "success", data: { shopId, count: 0 } };
      }

      let rpcError: unknown = null;
      let isNetworkError = false;

      // Try bulk_delete_products RPC first
      try {
        const { error } = await supabase.rpc("bulk_delete_products", {
          p_shop_id: shopId,
          p_product_ids: productIds,
        });
        if (error) {
          // If RPC is not found on remote schema, fallback to looping manage_product
          if (
            error.message?.includes("bulk_delete_products") ||
            error.code === "PGRST202" ||
            error.code === "42883"
          ) {
            for (const pid of productIds) {
              const { error: singleError } = await supabase.rpc(
                "manage_product",
                {
                  p_op: "DELETE",
                  p_product: { id: pid, shop_id: shopId } as unknown as Json,
                },
              );
              if (singleError) {
                rpcError = singleError;
                break;
              }
            }
          } else {
            rpcError = error;
          }
        }
      } catch (err) {
        console.warn(
          "[useProducts] Bulk delete failed with exception, falling back to offline:",
          err,
        );
        rpcError = err || new Error("Failed to connect to Supabase");
        isNetworkError = true;
      }

      try {
        if (rpcError && !isNetworkError) {
          throw rpcError;
        }

        const isOffline = !!rpcError;

        if (isOffline) {
          for (const pid of productIds) {
            await enqueue(shopId, "MANAGE_PRODUCT", {
              op: "DELETE",
              product: { id: pid, shop_id: shopId } as unknown as Record<
                string,
                unknown
              >,
            });
          }
        }

        // Delete from local Dexie IndexedDB
        const db = getDb();
        await db.transaction(
          "rw",
          [db.products, db.product_variants],
          async () => {
            await db.products.bulkDelete(productIds);
            const orphanedVariants = await db.product_variants
              .where("product_id")
              .anyOf(productIds)
              .toArray();
            if (orphanedVariants.length > 0) {
              await db.product_variants.bulkDelete(
                orphanedVariants.map((v) => v.id),
              );
            }
          },
        );

        return isOffline
          ? { status: "offline", data: { shopId, count: productIds.length } }
          : { status: "success", data: { shopId, count: productIds.length } };
      } catch (err) {
        return {
          status: "error",
          error: normalizeError(err, "Failed to delete products"),
        };
      }
    },
    onSuccess: (result, { shopId, productIds }) => {
      if (result.status !== "error") {
        const idSet = new Set(productIds);
        qc.setQueryData(productKeys.all(shopId), (old?: Product[]) =>
          old ? old.filter((p) => !idSet.has(p.id)) : [],
        );
        qc.setQueryData(
          ["dashboard-low-stock", shopId],
          (old?: Array<{ id: string }>) =>
            old ? old.filter((item) => !idSet.has(item.id)) : [],
        );
        for (const pid of productIds) {
          qc.removeQueries({ queryKey: productKeys.detail(shopId, pid) });
        }
        qc.invalidateQueries({
          queryKey: productKeys.all(shopId),
          refetchType: "none",
        });
        qc.invalidateQueries({ queryKey: ["inventory-levels", shopId] });
        qc.invalidateQueries({ queryKey: ["inventory_levels", shopId] });
        qc.invalidateQueries({ queryKey: ["shop-variants", shopId] });
        qc.invalidateQueries({ queryKey: ["dashboard-low-stock", shopId] });
        qc.invalidateQueries({ queryKey: ["dashboard-product-counts"] });
        qc.invalidateQueries({ queryKey: ["shop-notifications", shopId] });
      }
    },
  });
}

// â”€â”€â”€ Transfers â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

/** True when the failure is connectivity (queue it), not a business rule (show it). */
function isNetworkFailure(err: unknown): boolean {
  if (
    typeof window !== "undefined" &&
    localStorage.getItem("force_offline") === "true"
  ) {
    return true;
  }
  if (typeof navigator !== "undefined" && !navigator.onLine) return true;
  const message = err instanceof Error ? err.message : String(err ?? "");
  return /failed to fetch|networkerror|network request failed|load failed/i.test(
    message,
  );
}

class OfflineTransferValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OfflineTransferValidationError";
  }
}

export type TransferStockResult = { destProductId: string | null };

/**
 * Move stock between locations and/or shops.
 *
 *  - Validated with Zod before anything is sent.
 *  - `transferId` is the idempotency key: retries and queue replays are safe.
 *  - On a network failure, updates local `inventory_levels` and enqueues
 *    `TRANSFER_STOCK` inside a single atomic Dexie transaction so multiple
 *    offline transfers can never oversell room stock.
 */
export function useTransferStock() {
  const qc = useQueryClient();
  const supabase = createClient();
  const currentShopId = useAuthStore((s) => s.shopId);

  return useMutation({
    mutationFn: async (
      raw: TransferStockInput,
    ): Promise<MutationResult<TransferStockResult>> => {
      const parsed = transferStockSchema.safeParse(raw);
      if (!parsed.success) {
        return {
          status: "error",
          error: new Error(
            parsed.error.issues[0]?.message ?? "Invalid transfer details",
          ),
        };
      }
      const input = parsed.data;

      // Transfers are between locations of the CURRENT shop only. The database
      // enforces this (a forged call is refused there); this stops the attempt
      // before any request or optimistic local write is made.
      if (currentShopId && input.destShopId !== currentShopId) {
        return {
          status: "error",
          error: new Error(
            "Stock can only be transferred between locations of this shop.",
          ),
        };
      }

      try {
        if (
          typeof window !== "undefined" &&
          localStorage.getItem("force_offline") === "true"
        ) {
          throw new Error("Failed to fetch");
        }
        const { data, error } = await supabase.rpc(
          "transfer_stock",
          toTransferRpcArgs(input),
        );
        if (error) throw new Error(error.message);
        return { status: "success", data: { destProductId: data } };
      } catch (err) {
        if (!currentShopId || !isNetworkFailure(err)) {
          return {
            status: "error",
            error: normalizeError(err, "Failed to transfer stock"),
          };
        }

        const cachedLevels = qc.getQueryData<LevelRow[]>(
          inventoryLevelKeys.all(currentShopId),
        );
        const cachedProducts = qc.getQueryData<Product[]>(
          productKeys.all(currentShopId),
        );

        try {
          const db = getDb();
          const now = new Date().toISOString();

          await db.transaction(
            "rw",
            [
              db.inventory_levels,
              db.products,
              db.product_variants,
              db.sync_queue,
            ],
            async () => {
              // Idempotency guard: if this transferId is already queued locally, no-op
              const existingQueue = await db.sync_queue.get(input.transferId);
              if (
                existingQueue &&
                existingQueue.payload?.__rolledBack !== true
              ) {
                return;
              }

              // Ensure Dexie inventory_levels is seeded from React Query cache if empty
              const existingShopLevelsCount = await db.inventory_levels
                .where("shop_id")
                .equals(currentShopId)
                .count();
              if (
                existingShopLevelsCount === 0 &&
                cachedLevels &&
                cachedLevels.length > 0
              ) {
                await db.inventory_levels.bulkPut(
                  cachedLevels.map((l) => ({
                    id: levelRowKey(l.room_id, l.product_id, l.variant_id),
                    shop_id: currentShopId,
                    room_id: l.room_id,
                    product_id: l.product_id,
                    variant_id: l.variant_id ?? null,
                    quantity: Math.max(0, l.quantity),
                    min_stock: 0,
                    updated_at: now,
                  })),
                );
              }

              const localProduct =
                (await db.products.get(input.sourceProductId)) ??
                cachedProducts?.find((p) => p.id === input.sourceProductId);

              if (localProduct?.is_archived) {
                throw new OfflineTransferValidationError(
                  "Cannot transfer archived product",
                );
              }

              const effectiveFromRoomId =
                input.fromRoomId ?? localProduct?.room_id ?? null;
              if (!effectiveFromRoomId) {
                throw new OfflineTransferValidationError(
                  "Choose which location to move stock from",
                );
              }
              if (
                input.destShopId === currentShopId &&
                effectiveFromRoomId === input.destRoomId
              ) {
                throw new OfflineTransferValidationError(
                  "Source and destination locations are the same",
                );
              }

              const variantId = input.variantId ?? null;
              const srcKey = levelRowKey(
                effectiveFromRoomId,
                input.sourceProductId,
                variantId,
              );
              let srcLevel = await db.inventory_levels.get(srcKey);

              if (!srcLevel) {
                const anyProdLevelCount = await db.inventory_levels
                  .where("product_id")
                  .equals(input.sourceProductId)
                  .count();
                if (
                  anyProdLevelCount === 0 &&
                  localProduct &&
                  effectiveFromRoomId === localProduct.room_id
                ) {
                  const fallbackQty = variantId
                    ? ((await db.product_variants.get(variantId))?.quantity ??
                      0)
                    : localProduct.quantity;
                  srcLevel = {
                    id: srcKey,
                    shop_id: currentShopId,
                    room_id: effectiveFromRoomId,
                    product_id: input.sourceProductId,
                    variant_id: variantId,
                    quantity: Math.max(0, fallbackQty),
                    min_stock: localProduct.min_stock ?? 0,
                    updated_at: now,
                  };
                }
              }

              const availableInRoom = srcLevel?.quantity ?? 0;
              if (availableInRoom < input.quantity) {
                throw new OfflineTransferValidationError(
                  `Insufficient stock in selected location (available: ${availableInRoom})`,
                );
              }

              const appliedDeltas: OptimisticDelta[] = [];

              // 1. Deduct source room balance
              await db.inventory_levels.put({
                id: srcKey,
                shop_id: currentShopId,
                room_id: effectiveFromRoomId,
                product_id: input.sourceProductId,
                variant_id: variantId,
                quantity: availableInRoom - input.quantity,
                min_stock: srcLevel?.min_stock ?? 0,
                updated_at: now,
              });
              appliedDeltas.push({
                kind: "level",
                shopId: currentShopId,
                roomId: effectiveFromRoomId,
                productId: input.sourceProductId,
                variantId,
                delta: -input.quantity,
              });

              // 2. Credit destination room (same-shop) OR deduct shop product/variant totals (cross-shop)
              if (input.destShopId === currentShopId) {
                const dstKey = levelRowKey(
                  input.destRoomId,
                  input.sourceProductId,
                  variantId,
                );
                const dstLevel = await db.inventory_levels.get(dstKey);
                await db.inventory_levels.put({
                  id: dstKey,
                  shop_id: currentShopId,
                  room_id: input.destRoomId,
                  product_id: input.sourceProductId,
                  variant_id: variantId,
                  quantity: (dstLevel?.quantity ?? 0) + input.quantity,
                  min_stock: dstLevel?.min_stock ?? 0,
                  updated_at: now,
                });
                appliedDeltas.push({
                  kind: "level",
                  shopId: currentShopId,
                  roomId: input.destRoomId,
                  productId: input.sourceProductId,
                  variantId,
                  delta: input.quantity,
                });
              } else {
                const prodRow = await db.products.get(input.sourceProductId);
                if (prodRow) {
                  const deductedProd = Math.min(
                    prodRow.quantity,
                    input.quantity,
                  );
                  await db.products.update(input.sourceProductId, {
                    quantity: prodRow.quantity - deductedProd,
                  });
                  if (deductedProd > 0) {
                    appliedDeltas.push({
                      kind: "product",
                      productId: input.sourceProductId,
                      delta: -deductedProd,
                    });
                  }
                }
                if (variantId) {
                  const varRow = await db.product_variants.get(variantId);
                  if (varRow) {
                    const deductedVar = Math.min(
                      varRow.quantity,
                      input.quantity,
                    );
                    await db.product_variants.update(variantId, {
                      quantity: varRow.quantity - deductedVar,
                    });
                    if (deductedVar > 0) {
                      appliedDeltas.push({
                        kind: "variant",
                        variantId,
                        delta: -deductedVar,
                      });
                    }
                  }
                }
              }

              // 3. Enqueue inside the same atomic transaction
              await enqueue(
                currentShopId,
                "TRANSFER_STOCK",
                {
                  transfer: {
                    ...input,
                    fromRoomId: effectiveFromRoomId,
                  },
                  __localDeltaApplied: true,
                  __appliedDeltas: appliedDeltas,
                },
                { triggerFlush: false, id: input.transferId },
              );
            },
          );

          const nextLevels = await getLocalInventoryLevels(currentShopId);
          qc.setQueryData(inventoryLevelKeys.all(currentShopId), nextLevels);
          if (input.destShopId !== currentShopId) {
            const nextProducts = await getLocalProducts(currentShopId);
            qc.setQueryData(productKeys.all(currentShopId), nextProducts);
          }

          notifyQueueChanged(currentShopId);
          return {
            status: "offline",
            data: {
              destProductId:
                input.destShopId === currentShopId
                  ? input.sourceProductId
                  : null,
            },
          };
        } catch (queueErr) {
          if (queueErr instanceof OfflineTransferValidationError) {
            return { status: "error", error: queueErr };
          }
          return {
            status: "error",
            error: normalizeError(
              queueErr,
              "Could not save the transfer for later",
            ),
          };
        }
      }
    },
    onSuccess: (result) => {
      if (result.status === "success" && currentShopId) {
        qc.invalidateQueries({ queryKey: productKeys.all(currentShopId) });
        qc.invalidateQueries({
          queryKey: inventoryLevelKeys.all(currentShopId),
        });
        qc.invalidateQueries({ queryKey: ["variants", "shop", currentShopId] });
        qc.invalidateQueries({ queryKey: ["inventory-movements"] });
        qc.invalidateQueries({ queryKey: ["product-timeline"] });
        qc.invalidateQueries({ queryKey: ["stock-transfers", currentShopId] });
      }
    },
  });
}

export interface TransferPreviewParams {
  sourceProductId: string;
  variantId: string | null;
  fromRoomId: string | null;
  destShopId: string;
  destRoomId: string;
}

/** Read-only "what will happen" check shown before the user confirms. */
export function useTransferPreview(params: TransferPreviewParams | null) {
  const supabase = createClient();
  return useQuery({
    queryKey: ["transfer-preview", params],
    enabled: !!params,
    staleTime: 0,
    queryFn: async (): Promise<TransferPreview> => {
      const p = params!;
      const { data, error } = await supabase.rpc("preview_stock_transfer", {
        p_source_product_id: p.sourceProductId,
        p_variant_id: p.variantId,
        p_from_room_id: p.fromRoomId,
        p_dest_shop_id: p.destShopId,
        p_dest_room_id: p.destRoomId,
      });
      if (error) throw new Error(error.message);
      return transferPreviewSchema.parse(data);
    },
  });
}
