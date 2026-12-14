"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/client";
import { friendlyError } from "@/lib/api/errors";

/**
 * Cross-shop transfers the DESTINATION shop approves (migration 20261213100000).
 * Online only: a request or a decision is a live decision between two shops, so it
 * is never queued offline (the screens say so instead of pretending it happened).
 */

export type TransferRequestStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "cancelled";

export interface ShopTransferRequest {
  id: string;
  from_shop_id: string;
  to_shop_id: string;
  source_product_id: string | null;
  variant_id: string | null;
  from_room_id: string | null;
  quantity: number;
  reason: string;
  status: TransferRequestStatus;
  requested_by: string;
  requested_at: string;
  decided_by: string | null;
  decided_at: string | null;
  decision_note: string | null;
  dest_room_id: string | null;
  product_name: string;
  variant_size: string | null;
  sku: string | null;
  from_shop_name: string;
  to_shop_name: string;
  from_room_name: string;
  dest_room_name: string | null;
  requested_by_name: string;
  decided_by_name: string | null;
}

export interface TransferDestination {
  id: string;
  name: string;
}

export const transferRequestKeys = {
  all: (shopId: string) => ["shop-transfer-requests", shopId] as const,
  destinations: (shopId: string) => ["transfer-destinations", shopId] as const,
};

// The generated database types predate this table and its functions.
const db = (): SupabaseClient => createClient() as unknown as SupabaseClient;

type RequestRow = Omit<
  ShopTransferRequest,
  "requested_by_name" | "decided_by_name"
>;

/** Requests the caller may see for this shop (as sender or receiver), newest first. */
export function useShopTransferRequests(shopId: string | null) {
  return useQuery({
    queryKey: shopId
      ? transferRequestKeys.all(shopId)
      : ["shop-transfer-requests-disabled"],
    enabled: !!shopId,
    staleTime: 15_000,
    queryFn: async (): Promise<ShopTransferRequest[]> => {
      const supabase = db();
      const { data, error } = await supabase
        .from("shop_transfer_requests")
        .select("*")
        .or(`from_shop_id.eq.${shopId},to_shop_id.eq.${shopId}`)
        .order("requested_at", { ascending: false })
        .limit(100);
      if (error) throw error;
      const rows = (data ?? []) as RequestRow[];

      const ids = [
        ...new Set(
          rows.flatMap((r) => [r.requested_by, r.decided_by]).filter(Boolean),
        ),
      ] as string[];
      const names = new Map<string, string>();
      if (ids.length > 0) {
        const { data: profiles } = await supabase
          .from("profiles")
          .select("id, full_name")
          .in("id", ids);
        for (const p of (profiles ?? []) as {
          id: string;
          full_name: string | null;
        }[]) {
          if (p.full_name) names.set(p.id, p.full_name);
        }
      }
      return rows.map((r) => ({
        ...r,
        requested_by_name: names.get(r.requested_by) ?? "Staff",
        decided_by_name: r.decided_by
          ? (names.get(r.decided_by) ?? "Staff")
          : null,
      }));
    },
  });
}

/** Shops this member may send stock to (same owner). Empty when none or not permitted. */
export function useTransferDestinations(
  shopId: string | null,
  enabled: boolean,
) {
  return useQuery({
    queryKey: shopId
      ? transferRequestKeys.destinations(shopId)
      : ["transfer-destinations-disabled"],
    enabled: !!shopId && enabled,
    staleTime: 60_000,
    queryFn: async (): Promise<TransferDestination[]> => {
      const { data, error } = await db().rpc("list_transfer_destinations", {
        p_shop_id: shopId,
      });
      if (error) throw error;
      return (data ?? []) as TransferDestination[];
    },
  });
}

function useAfterDecision() {
  const qc = useQueryClient();
  return () => {
    qc.invalidateQueries({ queryKey: ["shop-transfer-requests"] });
    qc.invalidateQueries({ queryKey: ["stock-transfers"] });
    qc.invalidateQueries({ queryKey: ["inventory-levels"] });
    qc.invalidateQueries({ queryKey: ["products"] });
    qc.invalidateQueries({ queryKey: ["stock-ledger"] });
    qc.invalidateQueries({ queryKey: ["notifications"] });
  };
}

export interface RequestTransferInput {
  requestId: string;
  sourceProductId: string;
  variantId: string | null;
  fromRoomId: string;
  destShopId: string;
  quantity: number;
  reason: string;
}

export function useRequestShopTransfer() {
  const done = useAfterDecision();
  return useMutation({
    mutationFn: async (i: RequestTransferInput) => {
      const { error } = await db().rpc("request_shop_transfer", {
        p_request_id: i.requestId,
        p_source_product_id: i.sourceProductId,
        p_variant_id: i.variantId,
        p_from_room_id: i.fromRoomId,
        p_dest_shop_id: i.destShopId,
        p_quantity: i.quantity,
        p_reason: i.reason,
      });
      if (error) throw new Error(friendlyError(error));
    },
    onSuccess: done,
  });
}

export function useApproveShopTransfer() {
  const done = useAfterDecision();
  return useMutation({
    mutationFn: async (i: { requestId: string; destRoomId: string }) => {
      const { error } = await db().rpc("approve_shop_transfer", {
        p_request_id: i.requestId,
        p_dest_room_id: i.destRoomId,
      });
      if (error) throw new Error(friendlyError(error));
    },
    onSuccess: done,
  });
}

export function useRejectShopTransfer() {
  const done = useAfterDecision();
  return useMutation({
    mutationFn: async (i: { requestId: string; note: string }) => {
      const { error } = await db().rpc("reject_shop_transfer", {
        p_request_id: i.requestId,
        p_note: i.note || null,
      });
      if (error) throw new Error(friendlyError(error));
    },
    onSuccess: done,
  });
}

export function useCancelShopTransfer() {
  const done = useAfterDecision();
  return useMutation({
    mutationFn: async (requestId: string) => {
      const { error } = await db().rpc("cancel_shop_transfer", {
        p_request_id: requestId,
      });
      if (error) throw new Error(friendlyError(error));
    },
    onSuccess: done,
  });
}
