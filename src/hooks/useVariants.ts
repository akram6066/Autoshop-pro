"use client";

import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { createClient } from "@/lib/supabase/client";
import { isSameScope } from "@/lib/query/client";
import { getDb } from "@/lib/db/instance";
import { enqueue } from "@/lib/sync/queue";
import { extractMessage, friendlyError } from "@/lib/api/errors";
import {
  variantSchema,
  variantUpdateSchema,
  parseOrThrow,
} from "@/lib/validations/domain";
import type { ProductVariant } from "@/types/app";
import type { Json } from "@/types/database";

// Stock is NOT part of a size edit: a quantity change is a ledger movement
// (useRecordInventoryMovement -> record_inventory_movement). update_product_variant
// refuses a quantity key, so the schema used here leaves it out.
const variantDetailsUpdateSchema = variantUpdateSchema.omit({ quantity: true });

export interface VariantDetailsUpdate {
  size?: string;
  sku?: string | null;
  price?: number;
  min_stock?: number;
}

/** True for a failure to reach the server (offline, DNS, fetch aborted). */
export function isNetworkFailure(err: unknown): boolean {
  if (typeof navigator !== "undefined" && !navigator.onLine) return true;
  const message =
    typeof err === "object" && err !== null && "message" in err
      ? String((err as { message?: unknown }).message ?? "")
      : String(err ?? "");
  return /failed to fetch|networkerror|network request failed|load failed/i.test(
    message,
  );
}

/** supabase-js returns { error }, but a dropped connection can also throw. */
async function callRpc(
  run: () => PromiseLike<{ data: unknown; error: unknown }>,
): Promise<{ data: unknown; error: unknown }> {
  try {
    return await run();
  } catch (err) {
    return { data: null, error: err };
  }
}

/**
 * User-facing text for a variant RPC failure. The RPCs' own rule messages are
 * written as "Invalid <thing>: <reason>"; the reason is what the person needs.
 */
export function variantErrorMessage(err: unknown, fallback: string): string {
  const raw = extractMessage(err);
  const m = raw ? /^Invalid [a-z ]+: (.+)$/i.exec(raw.trim()) : null;
  if (m) return m[1].charAt(0).toUpperCase() + m[1].slice(1);
  return friendlyError(err, fallback);
}

export const variantKeys = {
  byShop: (shopId: string) => ["variants", "shop", shopId] as const,
  byProduct: (productId: string) => ["variants", "product", productId] as const,
};

// All variants for the active shop — RLS scopes this automatically.
// Falls back to IndexedDB when offline.
export function useShopVariants(shopId: string | null) {
  const supabase = createClient();
  return useQuery({
    queryKey: shopId ? variantKeys.byShop(shopId) : ["variants-disabled"],
    queryFn: async (): Promise<ProductVariant[]> => {
      try {
        const { data, error } = await supabase
          .from("product_variants")
          .select("*")
          .order("product_id")
          .order("size");
        if (error) throw error;
        const variants = (data ?? []) as ProductVariant[];

        // Pending local effects are applied (movements replayed one at a time)
        // and the local cache seeded in ONE transaction with the queue read.
        const { seedVariants } = await import("@/lib/db/instance");
        return await seedVariants(shopId!, variants);
      } catch {
        // Offline: the variants of THIS shop's products only (the local table holds every shop's
        // retained rows and has no shop_id of its own, so the shop's product ids decide).
        const db = getDb();
        const shopProductIds = new Set(
          (await db.products.where("shop_id").equals(shopId!).toArray()).map(
            (p) => p.id,
          ),
        );
        return (await db.product_variants.toArray()).filter((v) =>
          shopProductIds.has(v.product_id),
        );
      }
    },
    enabled: !!shopId,
    staleTime: 1000 * 60 * 2,
    // Same shop: keep the previous list while it refetches. Another shop: never show it.
    placeholderData: (prev, prevQuery) =>
      isSameScope(prevQuery, shopId) ? (prev ?? []) : [],
  });
}

// Variants for a single product (inventory management).
export function useProductVariants(productId: string | null) {
  const supabase = createClient();
  return useQuery({
    queryKey: productId
      ? variantKeys.byProduct(productId)
      : ["variants-disabled"],
    queryFn: async (): Promise<ProductVariant[]> => {
      try {
        const { data, error } = await supabase
          .from("product_variants")
          .select("*")
          .eq("product_id", productId!)
          .order("size");
        if (error) throw error;
        return (data ?? []) as ProductVariant[];
      } catch {
        const db = getDb();
        return db.product_variants
          .where("product_id")
          .equals(productId!)
          .toArray();
      }
    },
    enabled: !!productId,
    staleTime: 1000 * 60 * 2,
    // Same product: keep the previous list while it refetches. Another product: never show it.
    placeholderData: (prev, prevQuery) =>
      isSameScope(prevQuery, productId) ? (prev ?? []) : [],
  });
}

// Batch-create variants for a product - with offline fallback.
// Goes through create_product_variants (all-or-nothing, SECURITY DEFINER, checks
// shop membership itself); only a failure to reach the server is queued.
export function useCreateVariants(shopId: string | null) {
  const qc = useQueryClient();
  const supabase = createClient();

  return useMutation({
    mutationFn: async ({
      productId,
      variants,
    }: {
      productId: string;
      variants: Array<{
        size: string;
        sku?: string;
        price: number;
        quantity: number;
        min_stock: number;
      }>;
    }): Promise<{ offline: boolean; variants: ProductVariant[] }> => {
      const now = new Date().toISOString();
      const validatedVariants = variants.map((v) =>
        parseOrThrow(variantSchema, v),
      );
      const rows: ProductVariant[] = validatedVariants.map((v) => ({
        id: crypto.randomUUID(),
        product_id: productId,
        size: v.size,
        sku: v.sku ?? null,
        price: v.price,
        quantity: v.quantity,
        min_stock: v.min_stock,
        created_at: now,
      }));

      const { error } = await callRpc(() =>
        supabase.rpc("create_product_variants", {
          p_variants: rows as unknown as Json,
        }),
      );

      const db = getDb();

      if (error) {
        if (!isNetworkFailure(error)) throw error;
        // Offline: persist locally and queue for sync
        await db.product_variants.bulkPut(rows);
        if (shopId) {
          await enqueue(shopId, "CREATE_VARIANTS", {
            productId,
            variants: rows,
          });
        }
        return { offline: true, variants: rows };
      }

      // Online: seed local cache
      await db.product_variants.bulkPut(rows).catch(() => {});
      return { offline: false, variants: rows };
    },
    onSuccess: (_, { productId }) => {
      qc.invalidateQueries({ queryKey: variantKeys.byProduct(productId) });
      if (shopId)
        qc.invalidateQueries({ queryKey: variantKeys.byShop(shopId) });
    },
  });
}

/** Shown instead of queueing: editing or deleting a size needs a connection. */
export const VARIANT_OFFLINE_MESSAGE =
  "You are offline. Sizes can only be edited or deleted while you are online.";

// Edit a size's details (size, SKU, price, minimum stock) through
// update_product_variant. ONLINE-ONLY: there is no queue command for it and
// nothing is applied locally before the server answers; a failure to reach the
// server is reported and nothing changes. Only an owner can change a price (the
// function enforces it). Quantity is deliberately not accepted here: a stock
// change is a ledger movement (useRecordInventoryMovement), which has its own
// offline queue.
export function useUpdateVariant(shopId: string | null) {
  const qc = useQueryClient();
  const supabase = createClient();

  return useMutation({
    mutationFn: async ({
      variantId,
      productId,
      updates,
    }: {
      variantId: string;
      productId: string;
      updates: VariantDetailsUpdate;
    }) => {
      const parsed = parseOrThrow(variantDetailsUpdateSchema, updates);
      const changes = Object.fromEntries(
        Object.entries(parsed).filter(([, v]) => v !== undefined),
      );
      if (Object.keys(changes).length === 0) {
        return { variantId, productId, changed: false };
      }

      const { error } = await callRpc(() =>
        supabase.rpc("update_product_variant", {
          p_variant_id: variantId,
          p_changes: changes as Json,
        }),
      );
      if (error) {
        if (isNetworkFailure(error)) throw new Error(VARIANT_OFFLINE_MESSAGE);
        throw error;
      }

      // The server accepted it: only now refresh the local cache copy.
      await getDb()
        .product_variants.update(variantId, changes as Partial<ProductVariant>)
        .catch(() => {});
      return { variantId, productId, changed: true };
    },
    onSuccess: (_, { productId }) => {
      qc.invalidateQueries({ queryKey: variantKeys.byProduct(productId) });
      if (shopId)
        qc.invalidateQueries({ queryKey: variantKeys.byShop(shopId) });
    },
  });
}

// Delete a size through delete_product_variant (owner only; refused while the
// size has stock or sales / return / transfer history). ONLINE-ONLY, like the
// edit above: no queue command, no optimistic local delete.
export function useDeleteVariant(shopId: string | null) {
  const qc = useQueryClient();
  const supabase = createClient();

  return useMutation({
    mutationFn: async ({
      variantId,
      productId,
    }: {
      variantId: string;
      productId: string;
    }) => {
      const { data, error } = await callRpc(() =>
        supabase.rpc("delete_product_variant", { p_variant_id: variantId }),
      );
      if (error) {
        if (isNetworkFailure(error)) throw new Error(VARIANT_OFFLINE_MESSAGE);
        throw error;
      }

      // The server accepted it (false = it was already gone): drop the cached row.
      await getDb()
        .product_variants.delete(variantId)
        .catch(() => {});
      return { variantId, productId, deleted: data !== false };
    },
    onSuccess: (_, { productId }) => {
      qc.invalidateQueries({ queryKey: variantKeys.byProduct(productId) });
      if (shopId)
        qc.invalidateQueries({ queryKey: variantKeys.byShop(shopId) });
    },
  });
}
