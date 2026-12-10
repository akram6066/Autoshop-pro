"use client";

import { useState, useEffect, useMemo } from "react";
import {
  useProcessCustomerReturn,
  useSaleItemsForReturn,
  type CustomerSaleRow,
} from "@/hooks/useCustomers";
import { useRooms } from "@/hooks/useRooms";
import { formatCurrency, formatDate } from "@/lib/utils";
import { friendlyError } from "@/lib/api/errors";
import type { Customer, RefundMethod } from "@/types/app";

interface Props {
  /** null = walk-in sale (no customer account): refunds are cash/M-Pesa only. */
  customer: Customer | null;
  shopId: string;
  sales: CustomerSaleRow[];
  preselectedSaleId?: string | null;
  onClose: () => void;
  onSuccess?: () => void;
}

const RETURN_REASONS = [
  "Defective / Damaged",
  "Wrong size / fit",
  "Customer changed mind",
  "Incorrect item delivered",
  "Exchange / Replacement",
  "Other",
];

export function CustomerReturnModal({
  customer,
  shopId,
  sales,
  preselectedSaleId,
  onClose,
  onSuccess,
}: Props) {
  const { data: rooms = [] } = useRooms(shopId);
  const { mutateAsync: processReturn, isPending } = useProcessCustomerReturn();

  const [selectedSaleId, setSelectedSaleId] = useState<string>(
    preselectedSaleId || (sales.length > 0 ? sales[0].id : ""),
  );
  const [userSelectedItemId, setUserSelectedItemId] = useState<string | null>(
    null,
  );
  const [returnQty, setReturnQty] = useState<number>(1);
  const [userRoomId, setUserRoomId] = useState<string | null>(null);
  const [refundMethod, setRefundMethod] = useState<RefundMethod>(
    customer ? "credit" : "cash",
  );
  const [reasonPreset, setReasonPreset] = useState<string>(RETURN_REASONS[0]);
  const [reasonNote, setReasonNote] = useState<string>("");
  const [error, setError] = useState<string>("");
  const [succeeded, setSucceeded] = useState<boolean>(false);

  // Load sale items
  const { data: saleItems = [], isLoading: isLoadingItems } =
    useSaleItemsForReturn(selectedSaleId || null);

  // Returnable items (items that still have remaining qty to return)
  const returnableItems = useMemo(
    () =>
      saleItems.map((item) => {
        const remaining = Math.max(
          0,
          item.quantity - item.already_returned_qty,
        );
        return { ...item, remaining };
      }),
    [saleItems],
  );

  const activeItem = useMemo(() => {
    if (userSelectedItemId) {
      const match = returnableItems.find((i) => i.id === userSelectedItemId);
      if (match) return match;
    }
    return (
      returnableItems.find((i) => i.remaining > 0) ?? returnableItems[0] ?? null
    );
  }, [returnableItems, userSelectedItemId]);

  const selectedItemId = activeItem?.id ?? "";
  const roomId =
    userRoomId ?? activeItem?.room_id ?? (rooms.length > 0 ? rooms[0].id : "");

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape" && !isPending) onClose();
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose, isPending]);

  useEffect(() => {
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = "";
    };
  }, []);

  const refundTotal = (activeItem?.unit_price ?? 0) * returnQty;
  const isQtyValid =
    activeItem &&
    returnQty > 0 &&
    returnQty <= activeItem.remaining &&
    Number.isInteger(returnQty);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!activeItem || !isQtyValid) {
      setError("Please select a valid return quantity");
      return;
    }
    setError("");

    const finalReason =
      reasonPreset === "Other"
        ? reasonNote.trim() || "Other reason"
        : reasonNote.trim()
          ? `${reasonPreset}: ${reasonNote.trim()}`
          : reasonPreset;

    try {
      await processReturn({
        shop_id: shopId,
        customer_id: customer?.id ?? null,
        // The sale line is authoritative for which sale is being returned.
        sale_id: activeItem.sale_id,
        sale_item_id: activeItem.id,
        product_id: activeItem.product_id,
        variant_id: activeItem.variant_id,
        room_id: roomId || activeItem.room_id || null,
        quantity: returnQty,
        unit_price: activeItem.unit_price,
        refund_amount: refundTotal,
        refund_method: refundMethod,
        reason: finalReason,
      });

      setSucceeded(true);
      setTimeout(() => {
        onSuccess?.();
        onClose();
      }, 1200);
    } catch (err: unknown) {
      setError(friendlyError(err, "Failed to process customer return"));
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="customer-return-title"
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-4"
      style={{ background: "rgba(0,0,0,0.6)" }}
      onClick={() => !isPending && !succeeded && onClose()}
    >
      <div
        className="w-full max-w-lg p-6 rounded-2xl max-h-[92vh] overflow-y-auto"
        style={{
          background: "var(--color-popup-bg, #ffffff)",
          border: "1px solid var(--color-border)",
          boxShadow: "var(--color-popup-shadow, 0 8px 32px rgba(0,0,0,0.18))",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between mb-4">
          <div>
            <h2
              id="customer-return-title"
              className="text-lg font-semibold"
              style={{ color: "var(--color-ink-primary)" }}
            >
              Customer Return
            </h2>
            <p
              className="text-xs sm:text-sm mt-0.5"
              style={{ color: "var(--color-ink-tertiary)" }}
            >
              Restock returned product to inventory ·{" "}
              {customer?.name ?? "Walk-in sale"}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isPending || succeeded}
            className="p-1 rounded-md text-[var(--color-ink-tertiary)] hover:bg-[var(--color-surface-2)]"
            aria-label="Close"
          >
            ✕
          </button>
        </div>

        {succeeded ? (
          <div className="py-8 text-center space-y-3">
            <div
              className="w-12 h-12 rounded-full mx-auto flex items-center justify-center text-xl font-bold"
              style={{
                background: "var(--color-success-light, #dcfce7)",
                color: "var(--color-success, #16a34a)",
              }}
            >
              ✓
            </div>
            <p
              className="text-base font-semibold"
              style={{ color: "var(--color-ink-primary)" }}
            >
              Return Processed Successfully
            </p>
            <p
              className="text-sm"
              style={{ color: "var(--color-ink-secondary)" }}
            >
              Product has been returned to inventory and{" "}
              <strong>{formatCurrency(refundTotal)}</strong> settled via{" "}
              {refundMethod === "credit"
                ? "customer store credit"
                : refundMethod}
              .
            </p>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4">
            {sales.length === 0 ? (
              <div
                className="p-4 rounded-xl text-center"
                style={{ background: "var(--color-surface-2)" }}
              >
                <p
                  className="text-sm"
                  style={{ color: "var(--color-ink-secondary)" }}
                >
                  No past sales found to return from.
                </p>
              </div>
            ) : (
              <>
                {/* Sale selector */}
                <div>
                  <label
                    className="block text-xs font-semibold uppercase tracking-wider mb-1.5"
                    style={{ color: "var(--color-ink-tertiary)" }}
                  >
                    Select Sale
                  </label>
                  <select
                    className="input w-full text-sm"
                    value={selectedSaleId}
                    onChange={(e) => {
                      setSelectedSaleId(e.target.value);
                      setUserSelectedItemId(null);
                      setUserRoomId(null);
                    }}
                    disabled={isPending}
                  >
                    {sales.map((s) => (
                      <option key={s.id} value={s.id}>
                        {formatDate(s.created_at)} —{" "}
                        {formatCurrency(s.total_amount)} ({s.payment_method})
                      </option>
                    ))}
                  </select>
                </div>

                {/* Items in sale */}
                <div>
                  <label
                    className="block text-xs font-semibold uppercase tracking-wider mb-1.5"
                    style={{ color: "var(--color-ink-tertiary)" }}
                  >
                    Product To Return
                  </label>
                  {isLoadingItems ? (
                    <div
                      className="h-10 rounded-lg animate-pulse-soft"
                      style={{ background: "var(--color-surface-2)" }}
                    />
                  ) : returnableItems.length === 0 ? (
                    <p className="text-xs text-amber-600 bg-amber-50 dark:bg-amber-950/20 p-2.5 rounded-lg">
                      No items found for this sale.
                    </p>
                  ) : (
                    <div className="space-y-2 max-h-40 overflow-y-auto pr-1">
                      {returnableItems.map((item) => {
                        const isSelected = item.id === selectedItemId;
                        const isExhausted = item.remaining === 0;

                        return (
                          <div
                            key={item.id}
                            onClick={() => {
                              if (!isExhausted) {
                                setUserSelectedItemId(item.id);
                                setReturnQty(1);
                                if (item.room_id) setUserRoomId(item.room_id);
                              }
                            }}
                            className={`p-2.5 rounded-xl border text-sm flex items-center justify-between gap-2 transition-all ${
                              isExhausted
                                ? "opacity-50 cursor-not-allowed bg-[var(--color-surface-2)]"
                                : isSelected
                                  ? "border-[var(--color-brand-500)] bg-[var(--color-brand-50)] cursor-pointer"
                                  : "border-[var(--color-border)] hover:bg-[var(--color-surface-2)] cursor-pointer"
                            }`}
                          >
                            <div className="min-w-0 flex-1">
                              <p
                                className="font-medium truncate"
                                style={{ color: "var(--color-ink-primary)" }}
                              >
                                {item.product_name}
                              </p>
                              <p
                                className="text-xs"
                                style={{ color: "var(--color-ink-tertiary)" }}
                              >
                                {item.size ? `Size: ${item.size} · ` : ""}
                                {item.sku ? `SKU: ${item.sku} · ` : ""}
                                Sold: {item.quantity} ×{" "}
                                {formatCurrency(item.unit_price)}
                              </p>
                            </div>
                            <div className="text-right flex-shrink-0">
                              {isExhausted ? (
                                <span className="text-xs px-2 py-0.5 rounded font-medium text-amber-700 bg-amber-100 dark:bg-amber-950/40">
                                  Already returned
                                </span>
                              ) : (
                                <span
                                  className="text-xs font-semibold px-2 py-0.5 rounded-md"
                                  style={{
                                    background: "var(--color-surface-2)",
                                    color: "var(--color-ink-secondary)",
                                  }}
                                >
                                  {item.remaining} returnable
                                </span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {activeItem && activeItem.remaining > 0 && (
                  <>
                    {/* Return Qty + Location */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label
                          className="block text-xs font-semibold uppercase tracking-wider mb-1.5"
                          style={{ color: "var(--color-ink-tertiary)" }}
                        >
                          Return Quantity
                        </label>
                        <div className="flex items-center gap-2">
                          <input
                            type="number"
                            min="1"
                            max={activeItem.remaining}
                            value={returnQty}
                            onChange={(e) => {
                              const val = parseInt(e.target.value, 10);
                              setReturnQty(
                                isNaN(val)
                                  ? 1
                                  : Math.max(
                                      1,
                                      Math.min(activeItem.remaining, val),
                                    ),
                              );
                            }}
                            className="input w-full"
                            required
                          />
                          <span
                            className="text-xs flex-shrink-0"
                            style={{ color: "var(--color-ink-tertiary)" }}
                          >
                            / {activeItem.remaining} max
                          </span>
                        </div>
                      </div>

                      <div>
                        <label
                          className="block text-xs font-semibold uppercase tracking-wider mb-1.5"
                          style={{ color: "var(--color-ink-tertiary)" }}
                        >
                          Restock Location
                        </label>
                        <select
                          className="input w-full text-sm"
                          value={roomId}
                          onChange={(e) => setUserRoomId(e.target.value)}
                        >
                          {rooms.map((r) => (
                            <option key={r.id} value={r.id}>
                              {r.name}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>

                    {/* Refund Method */}
                    <div>
                      <label
                        className="block text-xs font-semibold uppercase tracking-wider mb-1.5"
                        style={{ color: "var(--color-ink-tertiary)" }}
                      >
                        Refund / Settlement Option
                      </label>
                      <div className="grid grid-cols-3 gap-2">
                        {[
                          {
                            key: "credit",
                            label: "Store Credit",
                            desc: "Deduct debt / add credit",
                          },
                          {
                            key: "cash",
                            label: "Cash Payout",
                            desc: "Cash refund to customer",
                          },
                          {
                            key: "mpesa",
                            label: "M-Pesa",
                            desc: "Mobile refund payment",
                          },
                        ]
                          .filter((m) => customer || m.key !== "credit")
                          .map((m) => (
                            <button
                              key={m.key}
                              type="button"
                              onClick={() =>
                                setRefundMethod(m.key as RefundMethod)
                              }
                              className={`p-2.5 rounded-xl border text-left transition-all ${
                                refundMethod === m.key
                                  ? "border-[var(--color-brand-500)] bg-[var(--color-brand-50)] ring-1 ring-[var(--color-brand-500)]"
                                  : "border-[var(--color-border)] hover:bg-[var(--color-surface-2)]"
                              }`}
                            >
                              <p
                                className="font-semibold text-xs"
                                style={{ color: "var(--color-ink-primary)" }}
                              >
                                {m.label}
                              </p>
                              <p
                                className="text-[10px] mt-0.5 line-clamp-1"
                                style={{ color: "var(--color-ink-tertiary)" }}
                              >
                                {m.desc}
                              </p>
                            </button>
                          ))}
                      </div>
                    </div>

                    {/* Reason */}
                    <div>
                      <label
                        className="block text-xs font-semibold uppercase tracking-wider mb-1.5"
                        style={{ color: "var(--color-ink-tertiary)" }}
                      >
                        Return Reason
                      </label>
                      <select
                        className="input w-full text-sm mb-2"
                        value={reasonPreset}
                        onChange={(e) => setReasonPreset(e.target.value)}
                      >
                        {RETURN_REASONS.map((r) => (
                          <option key={r} value={r}>
                            {r}
                          </option>
                        ))}
                      </select>
                      <input
                        type="text"
                        className="input w-full text-sm"
                        placeholder="Additional details / serial number / condition (optional)…"
                        value={reasonNote}
                        onChange={(e) => setReasonNote(e.target.value)}
                      />
                    </div>

                    {/* Summary box */}
                    <div
                      className="p-3.5 rounded-xl border flex flex-col gap-1.5"
                      style={{
                        background: "var(--color-surface-2)",
                        borderColor: "var(--color-border)",
                      }}
                    >
                      <div className="flex items-center justify-between">
                        <span
                          className="text-xs"
                          style={{ color: "var(--color-ink-tertiary)" }}
                        >
                          Total Refund Amount:
                        </span>
                        <span className="text-base font-bold text-emerald-600">
                          {formatCurrency(refundTotal)}
                        </span>
                      </div>
                      <p
                        className="text-xs"
                        style={{ color: "var(--color-ink-secondary)" }}
                      >
                        📦 <strong>+{returnQty}</strong> will be added back to{" "}
                        <strong>
                          {rooms.find((r) => r.id === roomId)?.name ||
                            "selected room"}
                        </strong>{" "}
                        inventory.
                      </p>
                      {refundMethod === "credit" && (
                        <p className="text-xs text-blue-600 dark:text-blue-400">
                          💳 Customer balance will be credited by{" "}
                          {formatCurrency(refundTotal)} (reducing any
                          outstanding debt).
                        </p>
                      )}
                    </div>
                  </>
                )}

                {error && (
                  <p
                    className="text-xs font-medium"
                    style={{ color: "var(--color-danger)" }}
                  >
                    {error}
                  </p>
                )}

                <div className="flex gap-3 pt-2">
                  <button
                    type="submit"
                    disabled={
                      isPending ||
                      !activeItem ||
                      activeItem.remaining === 0 ||
                      !isQtyValid
                    }
                    className="btn btn-primary btn-sm flex-1"
                  >
                    {isPending
                      ? "Processing Return…"
                      : "Confirm Return & Restock"}
                  </button>
                  <button
                    type="button"
                    onClick={onClose}
                    disabled={isPending}
                    className="btn btn-secondary btn-sm"
                  >
                    Cancel
                  </button>
                </div>
              </>
            )}
          </form>
        )}
      </div>
    </div>
  );
}
