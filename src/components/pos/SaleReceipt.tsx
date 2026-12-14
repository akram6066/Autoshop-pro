"use client";

import { useEffect, useState } from "react";
import { formatCurrency } from "@/lib/utils";
import {
  PAYMENT_METHOD_LABELS,
  type PaymentMethod,
  type CartItem,
} from "@/types/app";
import { useAuthStore } from "@/stores/authStore";
import {
  PaperSizeSelector,
  ReceiptDocument,
  ReceiptPrint,
} from "@/app/(shop)/sales/_components/ReceiptPrint";
import {
  getReceiptPaperOption,
  useReceiptPaperSize,
} from "@/lib/receipt/paperSize";

export interface ReceiptData {
  saleId: string;
  total: number;
  paymentMethod: PaymentMethod;
  deliveryAddress?: string;
  deliveryFee?: number;
  customerName?: string;
  amountPaid?: number;
  invoice_number?: string;
  items: CartItem[];
}

export function SaleReceipt({
  receipt,
  onDismiss,
}: {
  receipt: ReceiptData;
  onDismiss: () => void;
}) {
  const shop = useAuthStore((s) => s.shop);
  const profile = useAuthStore((s) => s.profile);
  const staffName = profile?.full_name || "Staff";
  const [createdAt] = useState(() => new Date().toISOString());
  const [showPreview, setShowPreview] = useState(false);
  const [paperSize, setPaperSize] = useReceiptPaperSize();
  const paperOption = getReceiptPaperOption(paperSize);

  useEffect(() => {
    if (!showPreview) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setShowPreview(false);
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [showPreview]);

  const debt =
    receipt.amountPaid !== undefined ? receipt.total - receipt.amountPaid : 0;

  // Map CartItems to SaleItems format for the ReceiptPrint component
  const receiptItems = receipt.items.map((item, index) => ({
    id: item.cartKey || String(index),
    quantity: item.quantity,
    unit_price: item.unit_price,
    original_price: item.product?.price ?? null,
    override_reason: item.overrideReason ?? null,
    products: {
      name: item.product?.name ?? "Unknown",
      sku: item.product?.sku ?? null,
      size: item.variantSize ?? item.product?.size ?? null,
    },
  }));

  const printableSale = {
    id: receipt.saleId,
    invoice_number: receipt.invoice_number,
    total_amount: receipt.total,
    payment_method: receipt.paymentMethod,
    created_at: createdAt,
    staff_name: staffName,
    amount_paid: receipt.amountPaid ?? receipt.total,
    delivery_address: receipt.deliveryAddress ?? null,
    customer_name: receipt.customerName ?? null,
    delivery_fee: receipt.deliveryFee ?? null,
  };

  return (
    <div className="flex items-center justify-center min-h-[60vh] px-4">
      <div className="card p-6 sm:p-8 text-center max-w-sm w-full animate-scale-in mx-auto shadow-xl">
        <div
          className="w-14 h-14 rounded-full flex items-center justify-center mx-auto mb-4"
          style={{ background: "var(--color-success-light)" }}
        >
          <svg width="28" height="28" fill="none" viewBox="0 0 24 24">
            <path
              d="M5 12l5 5L20 7"
              stroke="var(--color-success)"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </div>
        <h2 className="text-xl font-medium mb-1">Sale complete</h2>
        <p
          className="text-3xl font-semibold mt-3 mb-1"
          style={{ color: "var(--color-brand-600)" }}
        >
          {formatCurrency(receipt.total)}
        </p>
        <p
          className="text-xs mt-1"
          style={{
            color: "var(--color-ink-tertiary)",
            fontFamily: "var(--font-mono)",
          }}
        >
          {receipt.invoice_number ||
            `#${receipt.saleId.slice(0, 8).toUpperCase()}`}
        </p>
        <div className="mt-1 mb-6 flex flex-col gap-0.5">
          <p className="text-xs" style={{ color: "var(--color-ink-tertiary)" }}>
            via {PAYMENT_METHOD_LABELS[receipt.paymentMethod]}
          </p>
          {receipt.deliveryAddress && (
            <p
              className="text-xs"
              style={{ color: "var(--color-ink-tertiary)" }}
            >
              Delivery → {receipt.deliveryAddress}
            </p>
          )}
          {receipt.customerName && receipt.paymentMethod === "credit" && (
            <p
              className="text-xs"
              style={{ color: "var(--color-ink-tertiary)" }}
            >
              Full credit to {receipt.customerName}
            </p>
          )}
          {receipt.customerName &&
            receipt.paymentMethod === "partial" &&
            receipt.amountPaid !== undefined && (
              <>
                <p
                  className="text-xs"
                  style={{ color: "var(--color-ink-tertiary)" }}
                >
                  Paid: {formatCurrency(receipt.amountPaid)}
                </p>
                {debt > 0 && (
                  <p
                    className="text-xs"
                    style={{ color: "var(--color-danger)" }}
                  >
                    Debt: {formatCurrency(debt)} → {receipt.customerName}
                  </p>
                )}
              </>
            )}
        </div>
        <div className="mb-4 flex items-center justify-center">
          <PaperSizeSelector value={paperSize} onChange={setPaperSize} />
        </div>
        <div className="flex flex-col sm:flex-row gap-2.5">
          <button
            type="button"
            onClick={() => setShowPreview(true)}
            className="btn btn-secondary flex-1"
          >
            Preview
          </button>
          <button
            type="button"
            onClick={() => window.print()}
            className="btn btn-secondary flex-1"
          >
            Print receipt
          </button>
          <button
            type="button"
            onClick={onDismiss}
            className="btn btn-primary flex-1"
          >
            New sale
          </button>
        </div>
      </div>

      {/* Responsive Screen Preview Modal */}
      {showPreview && (
        <>
          <div
            className="fixed inset-0 z-40"
            style={{
              background: "rgba(0,0,0,0.6)",
              backdropFilter: "blur(2px)",
            }}
            onClick={() => setShowPreview(false)}
          />
          <div className="fixed inset-x-3 sm:inset-x-4 top-1/2 z-50 mx-auto max-w-3xl -translate-y-1/2">
            <div
              className="overflow-hidden flex flex-col rounded-2xl"
              style={{
                maxHeight: "90vh",
                background: "var(--color-popup-bg, #ffffff)",
                border: "1px solid var(--color-border)",
                boxShadow:
                  "var(--color-popup-shadow, 0 8px 32px rgba(0,0,0,0.18))",
              }}
            >
              <div
                className="flex flex-wrap items-center justify-between gap-3 p-4 sm:p-5"
                style={{ borderBottom: "1px solid var(--color-surface-2)" }}
              >
                <div>
                  <p
                    className="text-xs font-mono"
                    style={{ color: "var(--color-ink-tertiary)" }}
                  >
                    {receipt.invoice_number ||
                      `#${receipt.saleId.slice(0, 8).toUpperCase()}`}
                  </p>
                  <h3
                    className="text-base sm:text-lg font-semibold"
                    style={{ color: "var(--color-ink-primary)" }}
                  >
                    Receipt preview
                  </h3>
                </div>
                <div className="flex flex-wrap items-center gap-2 sm:gap-3">
                  <PaperSizeSelector
                    value={paperSize}
                    onChange={setPaperSize}
                  />
                  <button
                    type="button"
                    onClick={() => window.print()}
                    className="btn btn-primary btn-sm"
                  >
                    Print receipt
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowPreview(false)}
                    className="btn btn-icon"
                    aria-label="Close preview"
                  >
                    ✕
                  </button>
                </div>
              </div>
              <div
                className="overflow-y-auto flex-1 p-3 sm:p-6"
                style={{ background: "var(--color-surface-2)" }}
              >
                <div
                  className={`mx-auto ${paperOption.previewMaxWidthClass} rounded-xl bg-white ${paperOption.isThermal ? "p-3.5" : "p-4 sm:p-8"} shadow-sm border border-gray-200`}
                >
                  <ReceiptDocument
                    sale={printableSale}
                    items={receiptItems}
                    shop={shop}
                    paperSize={paperSize}
                  />
                </div>
              </div>
            </div>
          </div>
        </>
      )}

      {/* Hidden Printable Receipt */}
      <ReceiptPrint
        sale={printableSale}
        items={receiptItems}
        shop={shop}
        paperSize={paperSize}
      />
    </div>
  );
}
