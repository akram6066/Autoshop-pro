"use client";

import { useState } from "react";
import { formatCurrency } from "@/lib/utils";
import type { CartItem } from "@/types/app";
import { isUnpriced } from "@/lib/pos/unpriced";
import { UnpricedBadge } from "./UnpricedBadge";

export function CartRow({
  item,
  roomName,
  onQtyChange,
  onRemove,
  onPriceEdit,
}: {
  item: CartItem;
  roomName?: string | null;
  onQtyChange: (qty: number) => void;
  onRemove: () => void;
  onPriceEdit: (price: number, reason: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draftPrice, setDraftPrice] = useState("");
  const [draftReason, setDraftReason] = useState("");
  const [errors, setErrors] = useState<{ price?: string; reason?: string }>({});

  const isOverridden = item.unit_price !== item.product.price;

  function openEdit() {
    setDraftPrice(String(item.unit_price));
    setDraftReason(item.overrideReason ?? "");
    setErrors({});
    setEditing(true);
  }

  function cancelEdit() {
    setEditing(false);
    setErrors({});
  }

  function confirmEdit() {
    const parsed = parseFloat(draftPrice);
    const next: { price?: string; reason?: string } = {};
    if (!draftPrice.trim() || isNaN(parsed) || parsed <= 0) {
      next.price = "Enter a valid price above 0";
    }
    if (!draftReason.trim()) {
      next.reason = "Reason is required";
    }
    if (next.price || next.reason) {
      setErrors(next);
      return;
    }
    onPriceEdit(parsed, draftReason.trim());
    setEditing(false);
  }

  return (
    <div style={{ borderBottom: "1px solid var(--color-border-subtle)" }}>
      <div className="py-3">
        {/* Line 1: full product name (wraps to two lines) and remove */}
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <p
              className="line-clamp-2 break-words text-sm font-medium"
              style={{ color: "var(--color-ink-primary)" }}
              title={item.product.name}
            >
              {item.product.name}
            </p>
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              {roomName && (
                <span
                  className="inline-block rounded px-1.5 py-0.5 text-[10px] font-medium"
                  style={{
                    background: "var(--color-surface-2)",
                    color: "var(--color-ink-secondary)",
                  }}
                >
                  {roomName}
                </span>
              )}
              {item.variantSize && (
                <span
                  className="rounded-md px-1.5 py-px text-xs font-medium"
                  style={{
                    background: "var(--color-brand-50)",
                    color: "var(--color-brand-700)",
                  }}
                >
                  {item.variantSize}
                </span>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={onRemove}
            className="btn btn-ghost btn-sm btn-icon flex-shrink-0"
            style={{ color: "var(--color-ink-ghost)" }}
            aria-label="Remove item"
          >
            <svg width="14" height="14" fill="none" viewBox="0 0 24 24">
              <path
                d="M18 6L6 18M6 6l12 12"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
              />
            </svg>
          </button>
        </div>

        {/* Line 2: quantity stepper (left) and the line total (right), shown once */}
        <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <div className="flex flex-shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => onQtyChange(item.quantity - 1)}
              aria-label="Decrease quantity"
              className="flex h-8 w-8 select-none items-center justify-center rounded-md text-sm font-semibold transition-all hover:bg-[var(--color-surface-3)] active:scale-90"
              style={{
                background: "var(--color-surface-2)",
                color: "var(--color-ink-secondary)",
                border: "1px solid var(--color-border-input)",
              }}
            >
              −
            </button>
            <span
              className="w-8 select-none text-center text-sm font-bold"
              style={{ color: "var(--color-ink-primary)" }}
            >
              {item.quantity}
            </span>
            <button
              type="button"
              onClick={() => onQtyChange(item.quantity + 1)}
              disabled={item.quantity >= item.maxQuantity}
              aria-label="Increase quantity"
              className="flex h-8 w-8 select-none items-center justify-center rounded-md text-sm font-semibold transition-all hover:bg-[var(--color-surface-3)] active:scale-90"
              style={{
                background: "var(--color-surface-2)",
                color: "var(--color-ink-secondary)",
                border: "1px solid var(--color-border-input)",
              }}
            >
              +
            </button>
          </div>

          <span
            className="ml-auto whitespace-nowrap text-right text-sm font-semibold"
            style={{ color: "var(--color-ink-primary)" }}
          >
            {formatCurrency(item.quantity * item.unit_price)}
          </span>
        </div>

        {/* Line 3: a visible Edit price button; the unit price is only repeated when it differs from the total */}
        <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1.5">
          <button
            type="button"
            onClick={openEdit}
            title="Override price"
            aria-label={`Edit price of ${item.product.name}`}
            aria-expanded={editing}
            className="inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors hover:bg-[var(--color-surface-3)]"
            style={{
              background: "var(--color-surface-2)",
              color: "var(--color-brand-600)",
              border: "1px solid var(--color-border)",
            }}
          >
            <svg width="12" height="12" fill="none" viewBox="0 0 24 24">
              <path
                d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"
                stroke="currentColor"
                strokeWidth="1.75"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            Edit price
          </button>
          {item.quantity > 1 && (
            <span
              className="whitespace-nowrap text-xs"
              style={{ color: "var(--color-ink-tertiary)" }}
            >
              {formatCurrency(item.unit_price)} each
            </span>
          )}
          {isUnpriced(item.unit_price) && <UnpricedBadge />}
          {isOverridden && (
            <span
              className="rounded px-1.5 py-0.5 text-xs"
              style={{
                background: "var(--color-warning-light)",
                color: "var(--color-warning)",
                fontWeight: 500,
              }}
            >
              edited
            </span>
          )}
        </div>
      </div>

      {editing && (
        <div className="pb-3">
          <div
            className="rounded-lg p-3"
            style={{
              background: "var(--color-surface-2)",
              border: "1px solid var(--color-border)",
            }}
          >
            <p
              className="text-xs font-medium mb-2"
              style={{ color: "var(--color-ink-secondary)" }}
            >
              Override price
            </p>
            <div className="flex flex-col gap-2">
              <div>
                <input
                  type="number"
                  min="0.01"
                  step="0.01"
                  placeholder="New price"
                  value={draftPrice}
                  onChange={(e) => {
                    setDraftPrice(e.target.value);
                    if (errors.price)
                      setErrors((p) => ({ ...p, price: undefined }));
                  }}
                  className="input w-full text-sm"
                  autoFocus
                />
                {errors.price && (
                  <p
                    className="text-xs mt-1"
                    style={{ color: "var(--color-danger)" }}
                  >
                    {errors.price}
                  </p>
                )}
              </div>
              <div>
                <input
                  type="text"
                  placeholder="Reason (required)"
                  value={draftReason}
                  onChange={(e) => {
                    setDraftReason(e.target.value);
                    if (errors.reason)
                      setErrors((p) => ({ ...p, reason: undefined }));
                  }}
                  className="input w-full text-sm"
                  onKeyDown={(e) => {
                    if (e.key === "Enter") confirmEdit();
                  }}
                />
                {errors.reason && (
                  <p
                    className="text-xs mt-1"
                    style={{ color: "var(--color-danger)" }}
                  >
                    {errors.reason}
                  </p>
                )}
              </div>
              <div className="flex gap-2 pt-1">
                <button
                  type="button"
                  onClick={cancelEdit}
                  className="btn btn-secondary btn-sm flex-1"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={confirmEdit}
                  className="btn btn-primary btn-sm flex-1"
                >
                  Save
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
