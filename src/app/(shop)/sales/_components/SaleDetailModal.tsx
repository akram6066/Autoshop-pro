"use client";

import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createClient } from "@/lib/supabase/client";
import { formatCurrency, formatDate } from "@/lib/utils";
import type { PaymentMethod } from "@/types/app";
import { PaymentBadge } from "./PaymentBadge";
import { useVoidSale } from "@/hooks/useSales";
import { friendlyError } from "@/lib/api/errors";
import { useAuthStore } from "@/stores/authStore";
import {
  PaperSizeSelector,
  ReceiptDocument,
  ReceiptPrint,
} from "./ReceiptPrint";
import {
  getReceiptPaperOption,
  useReceiptPaperSize,
} from "@/lib/receipt/paperSize";
import { CustomerReturnModal } from "@/components/customers/CustomerReturnModal";
import { useSaleReturns } from "@/hooks/useCustomers";
import { summarizeReturns } from "@/lib/sales/returnSummary";

export interface SaleSummary {
  id: string;
  total_amount: number;
  payment_method: PaymentMethod;
  created_at: string;
  staff_name: string;
  status?: string;
  amount_paid: number;
  delivery_address: string | null;
  invoice_number?: string | null;
}

interface SaleItem {
  id: string;
  quantity: number;
  unit_price: number;
  original_price: number | null;
  override_reason: string | null;
  products: { name: string; sku: string | null; size?: string | null } | null;
  product_variants?: { size: string | null; sku: string | null } | null;
}

const VARIANT_PRODUCT_MISMATCH_MESSAGE =
  "This sale has an item whose variant doesn't match its product, so it can't be voided. Please contact support.";

// void_sale raises SQLSTATE 23503 ("Sale item variant … does not belong to
// product …") when a sale item's variant belongs to a different product. Both
// the code and the message must match so unrelated 23503 errors keep their
// existing handling.
function isVariantProductMismatch(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const { code, message } = err as { code?: unknown; message?: unknown };
  return (
    code === "23503" &&
    typeof message === "string" &&
    /does not belong to product/i.test(message)
  );
}

async function fetchLocalSaleItems(saleId: string): Promise<SaleItem[]> {
  const { getDb } = await import("@/lib/db/instance");
  const db = getDb();
  const localItems = await db.sale_items
    .where("sale_id")
    .equals(saleId)
    .toArray();

  return Promise.all(
    localItems.map(async (item) => {
      const [product, variant] = await Promise.all([
        db.products.get(item.product_id),
        item.variant_id
          ? db.product_variants.get(item.variant_id)
          : Promise.resolve(undefined),
      ]);
      return {
        id: item.id,
        quantity: item.quantity,
        unit_price: item.unit_price,
        original_price: item.original_price ?? null,
        override_reason: item.override_reason ?? null,
        products: product
          ? { name: product.name, sku: product.sku, size: product.size }
          : null,
        product_variants: variant
          ? { size: variant.size, sku: variant.sku }
          : null,
      };
    }),
  );
}

export function SaleDetailModal({
  sale,
  shopId,
  canVoid,
  canReturn = true,
  onClose,
  onVoided,
}: {
  sale: SaleSummary;
  shopId: string;
  /** The member may void sales (owner, or staff the owner granted it to). */
  canVoid: boolean;
  /** The member may take returns (default on, as before permissions existed). */
  canReturn?: boolean;
  onClose: () => void;
  onVoided: () => void;
}) {
  const supabase = createClient();
  const shop = useAuthStore((s) => s.shop);
  const { mutateAsync: voidSale, isPending: isVoiding } = useVoidSale();
  const [confirmingVoid, setConfirmingVoid] = useState(false);
  const [voidError, setVoidError] = useState("");
  const [returnOpen, setReturnOpen] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  const [paperSize, setPaperSize] = useReceiptPaperSize();
  const paperOption = getReceiptPaperOption(paperSize);
  const isVoided = sale.status === "voided";
  const queryClient = useQueryClient();

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [onClose]);

  const { data: items = [], isLoading } = useQuery({
    queryKey: ["sale-items", sale.id],
    queryFn: async (): Promise<SaleItem[]> => {
      if (sale.status === "pending") {
        return fetchLocalSaleItems(sale.id);
      }

      try {
        const { data, error } = await supabase
          .from("sale_items")
          .select(
            "id, quantity, unit_price, original_price, override_reason, products(name, sku, size), product_variants(size, sku)",
          )
          .eq("sale_id", sale.id);
        if (error) throw error;
        return (data ?? []) as unknown as SaleItem[];
      } catch (err) {
        console.warn(
          "[SaleDetailModal] Supabase fetch items failed, using IndexedDB:",
          err,
        );
        return fetchLocalSaleItems(sale.id);
      }
    },
    staleTime: 1000 * 60 * 10,
  });

  const { data: returns = [] } = useSaleReturns(
    sale.id,
    sale.status !== "pending",
  );
  const returnSummary = summarizeReturns(items, returns);
  const { returnedByItem, refunded } = returnSummary;
  const netTotal = Math.max(0, sale.total_amount - refunded);

  async function handleVoid() {
    setVoidError("");
    try {
      await voidSale({ saleId: sale.id, shopId });
      onVoided();
      onClose();
    } catch (err: unknown) {
      console.error("[SaleDetailModal] voidSale error:", err);
      const msg = err instanceof Error ? err.message : String(err);
      setVoidError(
        isVariantProductMismatch(err)
          ? VARIANT_PRODUCT_MISMATCH_MESSAGE
          : friendlyError(err, `Failed to void sale: ${msg}`),
      );
    }
  }

  return (
    <>
      {/* Backdrop */}
      <div
        className="fixed inset-0 z-40"
        style={{ background: "rgba(0,0,0,0.6)", backdropFilter: "blur(2px)" }}
        onClick={onClose}
      />

      {/* Modal */}
      <div
        className={`fixed inset-x-3 sm:inset-x-4 top-1/2 z-50 mx-auto -translate-y-1/2 transition-all ${
          showPreview ? "max-w-3xl" : "max-w-lg"
        }`}
      >
        <div
          className="overflow-hidden flex flex-col rounded-2xl"
          style={{
            maxHeight: "90vh",
            background: "var(--color-popup-bg, #ffffff)",
            border: "1px solid var(--color-border)",
            boxShadow: "var(--color-popup-shadow, 0 8px 32px rgba(0,0,0,0.18))",
          }}
        >
          {/* ── Header ── */}
          <div
            className="flex flex-wrap items-start justify-between gap-3 p-4 sm:p-5"
            style={{ borderBottom: "1px solid var(--color-surface-2)" }}
          >
            <div>
              <p
                className="text-xs font-mono mb-0.5"
                style={{ color: "var(--color-ink-tertiary)" }}
              >
                {sale.invoice_number || `#${sale.id.slice(0, 8).toUpperCase()}`}
              </p>
              <div className="flex items-center gap-2">
                <h2
                  className="text-lg font-semibold"
                  style={{ color: "var(--color-ink-primary)" }}
                >
                  {showPreview ? "Receipt preview" : "Sale details"}
                </h2>
                {!isVoided && returnSummary.status !== "none" && (
                  <span
                    className="text-[11px] font-semibold px-2 py-0.5 rounded-full whitespace-nowrap"
                    style={{
                      background: "var(--color-warning-light, #fef3c7)",
                      color: "var(--color-warning, #b45309)",
                    }}
                  >
                    {returnSummary.status === "full"
                      ? "Fully returned"
                      : "Partially returned"}
                  </span>
                )}
                {isVoided && (
                  <span
                    className="text-xs font-bold px-2 py-0.5 rounded-full"
                    style={{
                      background: "var(--color-danger-light)",
                      color: "var(--color-danger)",
                    }}
                  >
                    VOIDED
                  </span>
                )}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {showPreview && (
                <PaperSizeSelector value={paperSize} onChange={setPaperSize} />
              )}
              <button
                type="button"
                onClick={() => setShowPreview((prev) => !prev)}
                disabled={isLoading}
                className="btn btn-secondary btn-sm"
              >
                {showPreview ? "Back to details" : "Preview"}
              </button>
              <button
                type="button"
                onClick={() => window.print()}
                disabled={isLoading}
                className="btn btn-primary btn-sm"
                aria-label="Print Receipt"
              >
                Print Receipt
              </button>
              <button
                type="button"
                onClick={onClose}
                className="btn btn-icon"
                aria-label="Close"
                style={{ marginTop: 2 }}
              >
                ✕
              </button>
            </div>
          </div>

          {showPreview ? (
            <div
              className="overflow-y-auto flex-1 p-3 sm:p-6"
              style={{ background: "var(--color-surface-2)" }}
            >
              <div
                className={`mx-auto ${paperOption.previewMaxWidthClass} rounded-xl bg-white ${paperOption.isThermal ? "p-3.5" : "p-4 sm:p-8"} shadow-sm border border-gray-200`}
              >
                <ReceiptDocument
                  sale={sale}
                  items={items}
                  shop={shop}
                  returns={returns}
                  paperSize={paperSize}
                />
              </div>
            </div>
          ) : (
            <>
              {/* ── Meta row ── */}
              <div
                className="flex flex-wrap items-center gap-3 px-5 py-3"
                style={{
                  borderBottom: "1px solid var(--color-surface-2)",
                  background: "var(--color-surface-1)",
                }}
              >
                <span className="inline-flex items-center gap-1.5">
                  <span
                    className="inline-flex items-center justify-center w-6 h-6 rounded-full text-xs font-semibold flex-shrink-0"
                    style={{
                      background: "var(--color-brand-100)",
                      color: "var(--color-brand-700)",
                    }}
                  >
                    {(sale.staff_name?.trim() || "Unknown Staff")
                      .charAt(0)
                      .toUpperCase()}
                  </span>
                  <span
                    className="text-sm"
                    style={{ color: "var(--color-ink-primary)" }}
                  >
                    {sale.staff_name?.trim() || "Unknown Staff"}
                  </span>
                </span>

                <span
                  className="text-xs"
                  style={{ color: "var(--color-ink-tertiary)" }}
                >
                  {formatDate(sale.created_at)}
                </span>

                <PaymentBadge method={sale.payment_method} />

                {sale.delivery_address && (
                  <span
                    className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md"
                    style={{
                      background: "var(--color-surface-2)",
                      color: "var(--color-ink-secondary)",
                      fontSize: 12,
                    }}
                  >
                    <svg width="12" height="12" fill="none" viewBox="0 0 24 24">
                      <path
                        stroke="currentColor"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth="2"
                        d="M3 10l7-7m0 0l7 7m-7-7v18"
                      />
                    </svg>
                    Delivery: {sale.delivery_address}
                  </span>
                )}
              </div>

              {/* ── Items ── */}
              <div
                className="overflow-y-auto flex-1 p-5"
                style={{ opacity: isVoided ? 0.5 : 1 }}
              >
                {isLoading ? (
                  <div className="space-y-3">
                    {Array.from({ length: 3 }).map((_, i) => (
                      <div
                        key={i}
                        className="h-12 rounded-lg animate-pulse-soft"
                        style={{ background: "var(--color-skeleton-subtle)" }}
                      />
                    ))}
                  </div>
                ) : items.length === 0 ? (
                  <p
                    className="text-sm text-center py-8"
                    style={{ color: "var(--color-ink-tertiary)" }}
                  >
                    No items found for this sale.
                  </p>
                ) : (
                  <table className="w-full">
                    <thead>
                      <tr>
                        {[
                          "Product",
                          "Qty",
                          "Unit",
                          returns.length > 0 ? "Net" : "Total",
                        ].map((h, i) => (
                          <th
                            key={h}
                            className="pb-3 font-medium"
                            style={{
                              fontSize: 11,
                              textTransform: "uppercase",
                              letterSpacing: "0.06em",
                              color: "var(--color-ink-tertiary)",
                              textAlign:
                                i === 0 ? "left" : i === 1 ? "center" : "right",
                            }}
                          >
                            {h}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {items.map((item) => {
                        const effectiveSku =
                          item.product_variants?.sku || item.products?.sku;
                        const effectiveSize =
                          item.product_variants?.size || item.products?.size;

                        return (
                          <tr
                            key={item.id}
                            style={{
                              borderTop: "1px solid var(--color-surface-2)",
                            }}
                          >
                            <td className="py-3 pr-3">
                              <p
                                className="text-sm font-medium"
                                style={{
                                  color: "var(--color-ink-primary)",
                                  textDecoration: isVoided
                                    ? "line-through"
                                    : "none",
                                }}
                              >
                                {item.products?.name ?? "Deleted product"}
                              </p>
                              {(effectiveSku || effectiveSize) && (
                                <p
                                  className="text-xs font-mono"
                                  style={{ color: "var(--color-ink-tertiary)" }}
                                >
                                  {[
                                    effectiveSku,
                                    effectiveSize
                                      ? `Size: ${effectiveSize}`
                                      : null,
                                  ]
                                    .filter(Boolean)
                                    .join(" · ")}
                                </p>
                              )}
                              {item.original_price != null &&
                                item.original_price !== item.unit_price && (
                                  <div className="mt-1 flex flex-col gap-0.5">
                                    <span className="text-[10px] uppercase font-bold text-orange-500 tracking-wider">
                                      Price Changed
                                    </span>
                                    <p className="text-xs text-orange-600/90 leading-tight">
                                      From {formatCurrency(item.original_price)}{" "}
                                      to {formatCurrency(item.unit_price)}
                                      {item.override_reason
                                        ? ` • ${item.override_reason}`
                                        : ""}
                                    </p>
                                  </div>
                                )}
                            </td>
                            <td
                              className="py-3 text-center text-sm"
                              style={{ color: "var(--color-ink-secondary)" }}
                            >
                              {item.quantity}
                              {(returnedByItem.get(item.id) ?? 0) > 0 && (
                                <span
                                  className="block text-[11px] font-medium whitespace-nowrap"
                                  style={{
                                    color: "var(--color-warning, #b45309)",
                                  }}
                                >
                                  {returnedByItem.get(item.id)} returned
                                </span>
                              )}
                            </td>
                            <td
                              className="py-3 text-right text-sm"
                              style={{ color: "var(--color-ink-secondary)" }}
                            >
                              {formatCurrency(item.unit_price)}
                            </td>
                            <td
                              className="py-3 text-right text-sm font-semibold"
                              style={{ color: "var(--color-ink-primary)" }}
                            >
                              {(returnedByItem.get(item.id) ?? 0) > 0 ? (
                                <>
                                  {formatCurrency(
                                    (item.quantity -
                                      (returnedByItem.get(item.id) ?? 0)) *
                                      item.unit_price,
                                  )}
                                  <span
                                    className="block text-[11px] font-normal line-through"
                                    style={{
                                      color: "var(--color-ink-tertiary)",
                                    }}
                                  >
                                    {formatCurrency(
                                      item.quantity * item.unit_price,
                                    )}
                                  </span>
                                </>
                              ) : (
                                formatCurrency(item.quantity * item.unit_price)
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}

                {returns.length > 0 && (
                  <section
                    className="mt-5 rounded-xl overflow-hidden"
                    style={{ border: "1px solid var(--color-border)" }}
                    aria-label="Returns"
                  >
                    <header
                      className="flex items-center justify-between gap-3 px-3 py-2"
                      style={{ background: "var(--color-surface-2)" }}
                    >
                      <h3
                        className="font-semibold"
                        style={{
                          fontSize: 11,
                          textTransform: "uppercase",
                          letterSpacing: "0.06em",
                          color: "var(--color-ink-secondary)",
                        }}
                      >
                        Returns ({returns.length})
                      </h3>
                      <span
                        className="text-xs font-semibold tabular-nums"
                        style={{ color: "var(--color-danger)" }}
                      >
                        −{formatCurrency(refunded)}
                      </span>
                    </header>
                    <ul
                      className="divide-y"
                      style={{ borderColor: "var(--color-border-subtle)" }}
                    >
                      {returns.map((r) => {
                        const line = items.find((i) => i.id === r.sale_item_id);
                        const meta = [
                          formatDate(r.created_at),
                          r.refund_method,
                          r.reason,
                        ]
                          .filter(Boolean)
                          .join(" · ");
                        return (
                          <li
                            key={r.id}
                            className="px-3 py-2 flex items-start justify-between gap-3"
                          >
                            <div className="min-w-0">
                              <p
                                className="text-[13px] font-medium leading-snug break-words"
                                style={{ color: "var(--color-ink-primary)" }}
                              >
                                <span className="tabular-nums">
                                  {r.quantity} ×
                                </span>{" "}
                                {line?.products?.name ?? "Item"}
                              </p>
                              <p
                                className="text-[11px] mt-0.5 leading-snug line-clamp-2 break-words"
                                style={{ color: "var(--color-ink-tertiary)" }}
                                title={meta}
                              >
                                {meta}
                              </p>
                            </div>
                            <span
                              className="text-[13px] font-semibold whitespace-nowrap tabular-nums"
                              style={{ color: "var(--color-danger)" }}
                            >
                              −{formatCurrency(r.refund_amount)}
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                )}
              </div>

              {/* ── Footer ── */}
              <div
                className="px-5 py-4"
                style={{
                  borderTop: "1px solid var(--color-surface-2)",
                  background: "var(--color-surface-1)",
                }}
              >
                {/* Total row */}
                <div className="flex flex-col gap-2 mb-4">
                  {refunded > 0 ? (
                    <>
                      {/* With returns: quiet breakdown, one emphasised result */}
                      <div className="flex items-center justify-between text-[13px]">
                        <span style={{ color: "var(--color-ink-tertiary)" }}>
                          Sale total
                        </span>
                        <span
                          className="tabular-nums"
                          style={{ color: "var(--color-ink-secondary)" }}
                        >
                          {formatCurrency(sale.total_amount)}
                        </span>
                      </div>
                      <div className="flex items-center justify-between text-[13px]">
                        <span style={{ color: "var(--color-ink-tertiary)" }}>
                          Refunded
                        </span>
                        <span
                          className="tabular-nums font-medium"
                          style={{ color: "var(--color-danger)" }}
                        >
                          −{formatCurrency(refunded)}
                        </span>
                      </div>
                      <div
                        className="flex items-center justify-between pt-2"
                        style={{ borderTop: "1px solid var(--color-border)" }}
                      >
                        <span
                          className="text-sm font-semibold"
                          style={{ color: "var(--color-ink-primary)" }}
                        >
                          Net total
                        </span>
                        <span
                          className="text-base font-semibold tabular-nums"
                          style={{ color: "var(--color-ink-primary)" }}
                        >
                          {formatCurrency(netTotal)}
                        </span>
                      </div>
                    </>
                  ) : (
                    <div className="flex items-center justify-between">
                      <span
                        className="text-base font-bold"
                        style={{ color: "var(--color-ink-primary)" }}
                      >
                        TOTAL
                      </span>
                      <span
                        className="text-lg font-bold"
                        style={{
                          color: "var(--color-ink-primary)",
                          textDecoration: isVoided ? "line-through" : "none",
                          opacity: isVoided ? 0.5 : 1,
                        }}
                      >
                        {formatCurrency(sale.total_amount)}
                      </span>
                    </div>
                  )}

                  {sale.amount_paid != null &&
                    sale.amount_paid < sale.total_amount && (
                      <>
                        <div className="flex items-center justify-between text-sm">
                          <span style={{ color: "var(--color-ink-tertiary)" }}>
                            Amount Paid
                          </span>
                          <span style={{ color: "var(--color-ink-secondary)" }}>
                            {formatCurrency(sale.amount_paid)}
                          </span>
                        </div>
                        <div className="flex items-center justify-between text-sm">
                          <span style={{ color: "var(--color-danger)" }}>
                            Credit/Unpaid
                          </span>
                          <span
                            style={{
                              color: "var(--color-danger)",
                              fontWeight: 600,
                            }}
                          >
                            {formatCurrency(
                              sale.total_amount - sale.amount_paid,
                            )}
                          </span>
                        </div>
                      </>
                    )}
                </div>

                {/* Return — any member, completed (synced) sales only. Works for
                walk-in sales too: no customer account is needed. */}
                {!isVoided &&
                  sale.status !== "pending" &&
                  canReturn &&
                  returnSummary.status !== "full" && (
                    <button
                      type="button"
                      onClick={() => setReturnOpen(true)}
                      className="btn btn-secondary w-full"
                    >
                      Return item
                    </button>
                  )}

                {/* Void section — needs the void-sales permission, not if already voided */}
                {!isVoided && returnSummary.status !== "none" && canVoid && (
                  <p
                    className="text-xs text-center mt-3"
                    style={{ color: "var(--color-ink-tertiary)" }}
                  >
                    {returnSummary.status === "full"
                      ? "Every item was returned, so this sale can't be voided."
                      : "Items from this sale were returned, so it can't be voided."}
                  </p>
                )}

                {canVoid && !isVoided && returnSummary.status === "none" && (
                  <>
                    {sale.status === "pending" ? (
                      <div
                        className="rounded-xl p-3"
                        style={{
                          background: "var(--color-surface-2)",
                          border: "1px solid var(--color-surface-3)",
                          textAlign: "center",
                        }}
                      >
                        <p
                          className="text-sm font-medium"
                          style={{ color: "var(--color-ink-tertiary)" }}
                        >
                          Cannot void an offline sale. Please wait for it to
                          sync.
                        </p>
                      </div>
                    ) : (
                      <>
                        {voidError && (
                          <p
                            className="text-sm mb-3"
                            style={{ color: "var(--color-danger)" }}
                          >
                            {voidError}
                          </p>
                        )}

                        {confirmingVoid ? (
                          <div
                            className="rounded-xl p-3"
                            style={{
                              background: "var(--color-danger-light)",
                              border: "1px solid var(--color-danger)",
                            }}
                          >
                            <p
                              className="text-sm font-medium mb-3"
                              style={{ color: "var(--color-danger)" }}
                            >
                              Void this sale? Stock will be restored and this
                              cannot be undone.
                            </p>
                            <div className="flex gap-2">
                              <button
                                type="button"
                                onClick={handleVoid}
                                disabled={isVoiding}
                                className="btn btn-sm flex-1"
                                style={{
                                  background: "var(--color-danger)",
                                  color: "#fff",
                                  opacity: isVoiding ? 0.7 : 1,
                                }}
                              >
                                {isVoiding ? "Voiding…" : "Yes, void sale"}
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setConfirmingVoid(false);
                                  setVoidError("");
                                }}
                                disabled={isVoiding}
                                className="btn btn-secondary btn-sm flex-1"
                              >
                                Cancel
                              </button>
                            </div>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmingVoid(true)}
                            className="btn btn-sm w-full"
                            style={{
                              color: "var(--color-danger)",
                              border: "1px solid var(--color-danger)",
                              background: "transparent",
                            }}
                          >
                            Void sale
                          </button>
                        )}
                      </>
                    )}
                  </>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {returnOpen && (
        <CustomerReturnModal
          customer={null}
          shopId={shopId}
          sales={[
            {
              id: sale.id,
              total_amount: sale.total_amount,
              amount_paid: sale.amount_paid,
              payment_method: sale.payment_method,
              created_at: sale.created_at,
            },
          ]}
          preselectedSaleId={sale.id}
          onClose={() => setReturnOpen(false)}
          onSuccess={() => {
            queryClient.invalidateQueries({
              queryKey: ["sale-returns", sale.id],
            });
            onVoided();
          }}
        />
      )}

      {/* Hidden Printable Receipt */}
      <ReceiptPrint
        sale={sale}
        items={items}
        shop={shop}
        returns={returns}
        paperSize={paperSize}
      />
    </>
  );
}
