"use client";

import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { useMounted } from "@/hooks/useMounted";
import {
  useUpdateVariant,
  useDeleteVariant,
  variantErrorMessage,
  variantKeys,
  type VariantDetailsUpdate,
} from "@/hooks/useVariants";
import { useRecordInventoryMovement } from "@/hooks/useInventoryMovements";
import { useInventoryLevels } from "@/hooks/useInventoryLevels";
import { useRooms } from "@/hooks/useRooms";
import { resolveVariantStockTarget } from "@/lib/inventory/variantStockTarget";
import { useCan } from "@/hooks/useCan";
import { useCanSetPrices } from "@/hooks/useCanSetPrices";
import { formatCurrency } from "@/lib/utils";
import type { ProductVariant } from "@/types/app";

interface VariantCardProps {
  variant: ProductVariant;
  shopId: string | null;
}

export function VariantCard({ variant, shopId }: VariantCardProps) {
  const mounted = useMounted();
  const [mode, setMode] = useState<"view" | "edit" | "confirm-delete">("view");
  const [size, setSize] = useState(variant.size);
  const [sku, setSku] = useState(variant.sku ?? "");
  const [price, setPrice] = useState(variant.price);
  const [quantity, setQuantity] = useState(variant.quantity);
  const [minStock, setMinStock] = useState(variant.min_stock);

  const qc = useQueryClient();
  // Deleting a size needs the "delete / archive products" permission on the server too (delete_product_variant).
  const isOwner = useCan("manage_products");
  // Prices: owners and platform admins (shared policy, same as the product form).
  const canSetPrices = useCanSetPrices();
  const { mutateAsync: updateVariant, isPending: isSaving } =
    useUpdateVariant(shopId);
  const { mutateAsync: deleteVariant, isPending: isDeleting } =
    useDeleteVariant(shopId);
  const { mutateAsync: recordMovement, isPending: isMoving } =
    useRecordInventoryMovement();

  // A total-quantity edit is only meaningful when the stock sits in ONE location.
  // The movement RPC would otherwise apply it to the product's primary room, so
  // the room is resolved here and sent explicitly, or the edit is refused.
  const { data: levels } = useInventoryLevels(shopId);
  const { data: rooms } = useRooms(shopId);
  const stockTarget = resolveVariantStockTarget({
    variantId: variant.id,
    productId: variant.product_id,
    variantQuantity: variant.quantity,
    levels,
    rooms,
  });

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();

    if (!Number.isInteger(quantity) || quantity < 0) {
      toast.error("Enter a valid quantity");
      return;
    }

    // Only what changed is sent. Details (size, SKU, price, minimum stock) go
    // through update_product_variant; a quantity change is a ledger movement
    // (relative, so sales made since the form was opened are not overwritten).
    const updates: VariantDetailsUpdate = {};
    const nextSize = size.trim();
    if (nextSize !== variant.size) updates.size = nextSize;
    const nextSku = sku.trim() || null;
    if (nextSku !== (variant.sku ?? null)) updates.sku = nextSku;
    // Prices are an owner / platform-admin decision (update_product_variant
    // enforces it too); for staff the field is read-only and never sent.
    if (canSetPrices && price !== variant.price) updates.price = price;
    if (minStock !== variant.min_stock) updates.min_stock = minStock;
    const delta = quantity - variant.quantity;

    if (Object.keys(updates).length === 0 && delta === 0) {
      setMode("view");
      return;
    }

    // Never apply a total quantity to a location we have not identified.
    if (delta !== 0 && stockTarget.status !== "ready") {
      toast.error(
        stockTarget.status === "loading"
          ? "Stock locations are still loading. Try again in a moment."
          : stockTarget.reason,
      );
      return;
    }
    const targetRoomId =
      stockTarget.status === "ready" ? stockTarget.roomId : null;

    let detailsSaved = false;
    try {
      if (Object.keys(updates).length > 0) {
        await updateVariant({
          variantId: variant.id,
          productId: variant.product_id,
          updates,
        });
        detailsSaved = true;
      }

      if (delta !== 0) {
        if (!shopId) throw new Error("No shop selected");
        const result = await recordMovement({
          shop_id: shopId,
          product_id: variant.product_id,
          variant_id: variant.id,
          movement_type: delta > 0 ? "ADJUSTMENT_IN" : "ADJUSTMENT_OUT",
          quantity: Math.abs(delta),
          ...(targetRoomId ? { location_id: targetRoomId } : {}),
          reason: "Manual edit from the size card",
          reference_type: "variant_edit",
          metadata: {
            previous_quantity: variant.quantity,
            new_quantity: quantity,
          },
        });
        if (result.status === "error") throw result.error;
        qc.invalidateQueries({
          queryKey: variantKeys.byProduct(variant.product_id),
        });
        qc.invalidateQueries({ queryKey: ["variants", "shop"] });
      }

      toast.success("Size updated");
      setMode("view");
    } catch (err) {
      const reason = variantErrorMessage(err, "Failed to save changes");
      toast.error(
        detailsSaved
          ? `Details saved, but the stock change failed: ${reason}`
          : reason,
      );
    }
  }

  async function handleDelete() {
    try {
      await deleteVariant({
        variantId: variant.id,
        productId: variant.product_id,
      });
      toast.success(`Size "${variant.size}" deleted`);
    } catch (err) {
      toast.error(variantErrorMessage(err, "Failed to delete size"));
      setMode("view");
    }
  }

  const stockColor =
    variant.quantity === 0
      ? "var(--color-danger)"
      : variant.quantity <= variant.min_stock
        ? "var(--color-warning)"
        : "var(--color-success)";

  return (
    <div
      className="rounded-xl overflow-hidden"
      style={{ border: "1px solid var(--color-border-subtle)" }}
    >
      {/* View */}
      {mode === "view" && (
        <div className="p-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p
                className="font-medium"
                style={{ color: "var(--color-ink-primary)" }}
              >
                {variant.size}
              </p>
              {variant.sku && (
                <p
                  className="text-xs mt-0.5"
                  style={{
                    fontFamily: "var(--font-mono)",
                    color: "var(--color-ink-tertiary)",
                  }}
                >
                  {variant.sku}
                </p>
              )}
            </div>

            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() => setMode("edit")}
                className="btn btn-ghost btn-sm"
              >
                Edit
              </button>
              {isOwner && (
                <button
                  type="button"
                  onClick={() => setMode("confirm-delete")}
                  className="btn btn-ghost btn-sm"
                  style={{ color: "var(--color-danger)" }}
                >
                  Delete
                </button>
              )}
            </div>
          </div>
          <div className="flex items-center gap-4 mt-2 text-sm flex-wrap">
            <span style={{ fontWeight: 500 }}>
              {formatCurrency(variant.price)}
            </span>
            <span style={{ color: stockColor, fontWeight: 500 }}>
              {variant.quantity === 0
                ? "Out of stock"
                : `${variant.quantity} in stock`}
            </span>
            <span style={{ color: "var(--color-ink-ghost)" }}>
              min {variant.min_stock}
            </span>
          </div>
        </div>
      )}

      {/* Delete confirmation */}
      {mode === "confirm-delete" && (
        <div className="p-4">
          <p className="text-sm font-medium mb-1">
            Delete size &ldquo;{variant.size}&rdquo;?
          </p>
          <p
            className="text-xs mb-3"
            style={{ color: "var(--color-ink-tertiary)" }}
          >
            This cannot be undone. A size can only be deleted when it has no
            stock and no sales, return or transfer history.
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={handleDelete}
              disabled={isDeleting}
              className="btn btn-danger btn-sm"
            >
              {isDeleting ? "Deleting…" : "Delete"}
            </button>
            <button
              type="button"
              onClick={() => setMode("view")}
              className="btn btn-secondary btn-sm"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Edit form */}
      {mode === "edit" && (
        <form onSubmit={handleSave} className="p-4 space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium mb-1">Size *</label>
              <input
                className="input"
                required
                value={size}
                onChange={(e) => setSize(e.target.value)}
              />
            </div>
            <div>
              <label className="block text-xs font-medium mb-1">SKU</label>
              <input
                className="input"
                value={sku}
                onChange={(e) => setSku(e.target.value)}
                style={{ fontFamily: "var(--font-mono)", fontSize: 13 }}
              />
            </div>
            <div>
              <label className="block text-xs font-medium mb-1">
                Price (KES)
              </label>
              <input
                className="input"
                type="number"
                min={0}
                value={Number.isNaN(price) ? "" : price}
                disabled={!canSetPrices}
                title={
                  canSetPrices ? undefined : "Only owners can change prices"
                }
                onChange={(e) => setPrice(e.target.valueAsNumber)}
              />
            </div>
            <div>
              <label className="block text-xs font-medium mb-1">
                Quantity
                {quantity !== variant.quantity && (
                  <span
                    className="ml-1.5 text-xs font-normal"
                    style={{
                      color:
                        quantity > variant.quantity
                          ? "var(--color-success)"
                          : "var(--color-danger)",
                    }}
                  >
                    {quantity > variant.quantity
                      ? `+${quantity - variant.quantity}`
                      : quantity - variant.quantity}{" "}
                    delta
                  </span>
                )}
              </label>
              <input
                className="input"
                type="number"
                min={0}
                value={Number.isNaN(quantity) ? "" : quantity}
                disabled={stockTarget.status !== "ready"}
                onChange={(e) => setQuantity(e.target.valueAsNumber)}
              />
              {stockTarget.status === "loading" && (
                <p
                  className="text-xs mt-1"
                  style={{ color: "var(--color-ink-tertiary)" }}
                >
                  Checking stock locations…
                </p>
              )}
              {stockTarget.status === "ambiguous" && (
                <p
                  className="text-xs mt-1"
                  style={{ color: "var(--color-warning)" }}
                >
                  {stockTarget.reason}
                </p>
              )}
              {stockTarget.status === "ready" &&
                stockTarget.roomName &&
                (rooms?.length ?? 0) > 1 && (
                  <p
                    className="text-xs mt-1"
                    style={{ color: "var(--color-ink-tertiary)" }}
                  >
                    Applied to {stockTarget.roomName}
                  </p>
                )}
            </div>
            <div>
              <label className="block text-xs font-medium mb-1">
                Min stock
              </label>
              <input
                className="input"
                type="number"
                min={0}
                value={minStock}
                onChange={(e) =>
                  setMinStock(
                    Number.isNaN(e.target.valueAsNumber)
                      ? 0
                      : e.target.valueAsNumber,
                  )
                }
              />
            </div>
          </div>
          <div className="flex gap-2">
            <button
              type="submit"
              disabled={!mounted || isSaving || isMoving}
              className="btn btn-primary btn-sm"
            >
              {isSaving || isMoving ? "Saving…" : "Save"}
            </button>
            <button
              type="button"
              onClick={() => setMode("view")}
              className="btn btn-secondary btn-sm"
            >
              Cancel
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
