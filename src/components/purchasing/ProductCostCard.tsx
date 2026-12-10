"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { createClient } from "@/lib/supabase/client";
import { useInventoryLevels } from "@/hooks/useInventoryLevels";
import { useRooms } from "@/hooks/useRooms";
import { useProductVariants } from "@/hooks/useVariants";
import {
  parseOptionalCost,
  saveOpeningCosts,
} from "@/lib/inventory/openingCost";
import { formatCurrency } from "@/lib/utils";

interface CostRow {
  room_id: string;
  variant_id: string | null;
  avg_cost: string;
}

/**
 * Owner-only: the average cost of this product per location (and size), with a
 * way to enter or correct it. Blank = cost unknown, which is allowed.
 * Purchases update these automatically (weighted average).
 */
export function ProductCostCard({
  shopId,
  productId,
}: {
  shopId: string;
  productId: string;
}) {
  const qc = useQueryClient();
  const { data: levels = [] } = useInventoryLevels(shopId);
  const { data: rooms = [] } = useRooms(shopId);
  const { data: variants = [] } = useProductVariants(productId);
  const [edit, setEdit] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);

  const { data: costs = [], isError } = useQuery({
    queryKey: ["inventory-costs", shopId, productId],
    queryFn: async (): Promise<CostRow[]> => {
      const { data, error } = await (
        createClient() as unknown as {
          from(t: string): {
            select(c: string): {
              eq(
                c: string,
                v: string,
              ): PromiseLike<{ data: unknown; error: unknown }>;
            };
          };
        }
      )
        .from("inventory_costs")
        .select("room_id, variant_id, avg_cost")
        .eq("product_id", productId);
      if (error) throw error;
      return (data ?? []) as CostRow[];
    },
  });

  const rows = levels.filter(
    (l) =>
      l.product_id === productId && !(variants.length > 0 && !l.variant_id),
  );
  if (isError || rows.length === 0) return null;

  const key = (room: string, variant: string | null) =>
    `${room}:${variant ?? ""}`;
  const costOf = (room: string, variant: string | null) =>
    costs.find((c) => c.room_id === room && (c.variant_id ?? null) === variant)
      ?.avg_cost;

  async function save(room: string, variant: string | null) {
    const k = key(room, variant);
    const raw = edit[k] ?? "";
    const cost = parseOptionalCost(raw);
    if (raw.trim() !== "" && cost === null) {
      toast.error("Enter a cost of 0 or more.");
      return;
    }
    setBusy(k);
    try {
      const { failed } = await saveOpeningCosts(shopId, room, [
        { productId, variantId: variant, cost },
      ]);
      if (failed > 0)
        toast.error(
          "Could not save the cost. Check your connection and try again.",
        );
      else {
        toast.success("Cost saved.");
        setEdit((e) => {
          const n = { ...e };
          delete n[k];
          return n;
        });
        qc.invalidateQueries({
          queryKey: ["inventory-costs", shopId, productId],
        });
      }
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="card p-4 sm:p-6 mt-4">
      <h3 className="font-semibold mb-1">Cost price (owner only)</h3>
      <p
        className="text-xs mb-3"
        style={{ color: "var(--color-ink-tertiary)" }}
      >
        Optional. Receiving a purchase updates this as a weighted average. It
        never changes your selling price.
      </p>
      <div className="space-y-2">
        {rows.map((l) => {
          const k = key(l.room_id, l.variant_id ?? null);
          const current = costOf(l.room_id, l.variant_id ?? null);
          const size = l.variant_id
            ? variants.find((v) => v.id === l.variant_id)?.size
            : null;
          return (
            <div key={k} className="flex flex-wrap items-center gap-2 text-sm">
              <span className="flex-1 min-w-32">
                {rooms.find((r) => r.id === l.room_id)?.name ?? "Location"}
                {size ? ` · ${size}` : ""}{" "}
                <span style={{ color: "var(--color-ink-tertiary)" }}>
                  ({l.quantity} in stock) ·{" "}
                  {current !== undefined
                    ? `avg ${formatCurrency(Number(current))}`
                    : "cost not set"}
                </span>
              </span>
              <input
                className="input w-28"
                type="number"
                min={0}
                step="any"
                placeholder="Cost"
                aria-label="Cost price"
                value={edit[k] ?? ""}
                onChange={(e) =>
                  setEdit((s) => ({ ...s, [k]: e.target.value }))
                }
              />
              <button
                className="btn btn-secondary btn-sm"
                disabled={busy === k || (edit[k] ?? "").trim() === ""}
                onClick={() => save(l.room_id, l.variant_id ?? null)}
              >
                {busy === k ? "Saving…" : "Save"}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
