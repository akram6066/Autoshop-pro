"use client";

/**
 * Restock workspace data: previous costs, preferred suppliers, outstanding
 * quantities (get_restock_context) and the save / complete-later mutations.
 * ONLINE-ONLY like the rest of purchasing: the server validates and applies
 * everything atomically; nothing here changes stock (only receiving does).
 */
import { useMutation, useQuery } from "@tanstack/react-query";
import { rpc, useInvalidatePurchasing } from "@/hooks/usePurchasing";
import type { InvoiceStatus } from "@/lib/purchasing/invoiceStatus";
import {
  lineKey,
  type RestockContextRow,
  type WorkspaceGroupPayload,
} from "@/lib/purchasing/restock";

export interface ContextRequest {
  productId: string;
  variantId: string | null;
  locationId: string;
}

export function useRestockContext(
  shopId: string | null,
  requests: readonly ContextRequest[],
  enabled: boolean,
) {
  const signature = requests
    .map((r) => lineKey(r.productId, r.variantId, r.locationId))
    .sort()
    .join(",");
  return useQuery({
    queryKey: ["restock-context", shopId, signature],
    enabled: enabled && !!shopId && requests.length > 0,
    staleTime: 30_000,
    queryFn: async (): Promise<Record<string, RestockContextRow>> => {
      const rows = await rpc<RestockContextRow[]>("get_restock_context", {
        p_shop_id: shopId,
        p_items: requests.map((r) => ({
          product_id: r.productId,
          variant_id: r.variantId,
          location_id: r.locationId,
        })),
      });
      const out: Record<string, RestockContextRow> = {};
      for (const row of rows ?? []) {
        // location_id comes back from the request, so the key matches the workspace line.
        out[lineKey(row.product_id, row.variant_id, row.location_id ?? "")] =
          row;
      }
      return out;
    },
  });
}

export interface SavedGroup {
  purchase_id: string;
  supplier_id: string | null;
  status: string;
  batch_id: string;
}

export function useSaveRestockWorkspace(shopId: string | null) {
  const invalidate = useInvalidatePurchasing(shopId);
  return useMutation({
    mutationFn: (groups: WorkspaceGroupPayload[]) =>
      rpc<SavedGroup[]>("save_restock_workspace", {
        p_shop_id: shopId,
        p_groups: groups,
      }),
    onSuccess: invalidate,
  });
}

/** Reorder target for ONE location and size (null removes it). */
export function useSetStockTarget(shopId: string | null) {
  const invalidate = useInvalidatePurchasing(shopId);
  return useMutation({
    mutationFn: (v: {
      roomId: string;
      productId: string;
      variantId: string | null;
      target: number | null;
    }) =>
      rpc<void>("set_stock_target", {
        p_shop_id: shopId,
        p_room_id: v.roomId,
        p_product_id: v.productId,
        p_variant_id: v.variantId,
        p_target: v.target,
      }),
    onSuccess: invalidate,
  });
}

export function useSetPurchaseItemCost(shopId: string | null) {
  const invalidate = useInvalidatePurchasing(shopId);
  return useMutation({
    mutationFn: (v: {
      poItemId: string;
      unitCost: number;
      source?: "previous" | "new";
    }) =>
      rpc<void>("set_purchase_item_cost", {
        p_shop_id: shopId,
        p_po_item_id: v.poItemId,
        p_unit_cost: v.unitCost,
        p_cost_source: v.source ?? "new",
      }),
    onSuccess: invalidate,
  });
}

export function useSetPurchaseInvoice(shopId: string | null) {
  const invalidate = useInvalidatePurchasing(shopId);
  return useMutation({
    // Patch semantics: a field that is not given is left exactly as stored; null clears it.
    mutationFn: (v: {
      purchaseId: string;
      reference?: string | null;
      date?: string | null;
      status?: InvoiceStatus;
    }) => {
      const changes: Record<string, string | null> = {};
      if (v.reference !== undefined) changes.reference = v.reference;
      if (v.date !== undefined) changes.date = v.date;
      if (v.status !== undefined) changes.status = v.status;
      return rpc<{ changed: string[] }>("update_purchase_invoice", {
        p_shop_id: shopId,
        p_purchase_id: v.purchaseId,
        p_changes: changes,
      });
    },
    onSuccess: invalidate,
  });
}
