"use client";

import { useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { formatCurrency, formatDateTime } from "@/lib/utils";
import { PAYMENT_METHOD_LABELS, type Shop } from "@/types/app";
import type { SaleSummary } from "./SaleDetailModal";
import { summarizeReturns, type ReturnLike } from "@/lib/sales/returnSummary";
import {
  getReceiptPaperOption,
  RECEIPT_PAPER_OPTIONS,
  type ReceiptPaperSize,
} from "@/lib/receipt/paperSize";

export interface ReceiptSaleItem {
  id: string;
  quantity: number;
  unit_price: number;
  original_price: number | null;
  override_reason: string | null;
  products: { name: string; sku: string | null; size?: string | null } | null;
  product_variants?: { size: string | null; sku: string | null } | null;
}

export interface PrintableSale extends SaleSummary {
  customer_name?: string | null;
  delivery_fee?: number | null;
}

interface ReceiptPrintProps {
  sale: PrintableSale;
  items: ReceiptSaleItem[];
  shop: Shop | null;
  /** Returns recorded against this sale; the original lines stay as sold. */
  returns?: ReturnLike[];
  /** Target print/preview paper format (defaults to US Letter). */
  paperSize?: ReceiptPaperSize;
}

interface ComputedReceiptMeta {
  total: number;
  returnedByItem: Map<string, number>;
  refunded: number;
  isVoided: boolean;
  hasPartialBalance: boolean;
  hasDeliveryFee: boolean;
  invoiceRef: string;
  shortRef: string;
  paymentLabel: string;
  statusLabel: string;
  shopAddress: string | null;
  shopPhone: string | null;
  customerName: string | null;
  deliveryAddress: string | null;
  totalUnits: number;
}

function computeReceiptMeta({
  sale,
  items,
  shop,
  returns = [],
}: Omit<ReceiptPrintProps, "paperSize">): ComputedReceiptMeta {
  const total = sale.total_amount;
  const { returnedByItem, refunded } = summarizeReturns(items, returns);
  const isVoided = sale.status === "voided";
  const hasPartialBalance =
    sale.amount_paid != null && sale.amount_paid < total && !isVoided;
  const hasDeliveryFee = sale.delivery_fee != null && sale.delivery_fee > 0;
  const invoiceRef =
    sale.invoice_number || `#${sale.id.slice(0, 8).toUpperCase()}`;
  const shortRef = `#${sale.id.slice(0, 8).toUpperCase()}`;
  const paymentLabel =
    PAYMENT_METHOD_LABELS[sale.payment_method] ?? sale.payment_method;
  const statusLabel = isVoided
    ? "Voided"
    : hasPartialBalance
      ? "Balance Due"
      : "Paid";

  return {
    total,
    returnedByItem,
    refunded,
    isVoided,
    hasPartialBalance,
    hasDeliveryFee,
    invoiceRef,
    shortRef,
    paymentLabel,
    statusLabel,
    shopAddress: shop?.address?.trim() || null,
    shopPhone: shop?.phone?.trim() || null,
    customerName: sale.customer_name?.trim() || null,
    deliveryAddress: sale.delivery_address?.trim() || null,
    totalUnits: items.reduce((sum, item) => sum + item.quantity, 0),
  };
}

const THERMAL_SCALE: Record<
  Exclude<ReceiptPaperSize, "letter">,
  {
    root: string;
    title: string;
    total: string;
    sub: string;
    padY: string;
  }
> = {
  "80mm": {
    root: "text-[11px] leading-snug",
    title: "text-sm",
    total: "text-sm",
    sub: "text-[10px]",
    padY: "py-1.5",
  },
  "58mm": {
    root: "text-[10px] leading-tight",
    title: "text-xs",
    total: "text-xs",
    sub: "text-[9px]",
    padY: "py-1",
  },
  "50mm": {
    root: "text-[9px] leading-tight",
    title: "text-[11px]",
    total: "text-[11px]",
    sub: "text-[8.5px]",
    padY: "py-1",
  },
};

function ThermalReceiptDocument({
  sale,
  items,
  shop,
  meta,
  paperSize,
}: {
  sale: PrintableSale;
  items: ReceiptSaleItem[];
  shop: Shop | null;
  meta: ComputedReceiptMeta;
  paperSize: Exclude<ReceiptPaperSize, "letter">;
}) {
  const s = THERMAL_SCALE[paperSize];
  const {
    total,
    returnedByItem,
    refunded,
    isVoided,
    hasPartialBalance,
    hasDeliveryFee,
    invoiceRef,
    paymentLabel,
    statusLabel,
    shopAddress,
    shopPhone,
    customerName,
    deliveryAddress,
    totalUnits,
  } = meta;

  return (
    <article
      data-paper={paperSize}
      className={`w-full bg-white text-slate-900 ${s.root}`}
      style={{ fontFamily: "var(--font-sans), system-ui, sans-serif" }}
    >
      {/* Thermal Store Header */}
      <header className="text-center pb-2 border-b border-dashed border-slate-400">
        <h1
          className={`${s.title} font-bold uppercase tracking-tight text-slate-900 break-words`}
        >
          {shop?.name ?? "Kazivida"}
        </h1>
        {shopAddress && (
          <p className={`mt-0.5 ${s.sub} text-slate-600 whitespace-pre-line`}>
            {shopAddress}
          </p>
        )}
        {shopPhone && (
          <p className={`mt-0.5 ${s.sub} font-medium text-slate-700`}>
            Tel: {shopPhone}
          </p>
        )}
      </header>

      {/* Receipt & Transaction Info */}
      <section className="py-2 border-b border-dashed border-slate-400 space-y-0.5">
        <div className="flex items-center justify-between gap-2">
          <span className="font-bold uppercase tracking-wider text-slate-700">
            Sales Receipt
          </span>
          {isVoided ? (
            <span className="px-1 font-bold uppercase text-red-700 border border-red-700">
              Voided
            </span>
          ) : (
            <span
              className={`font-bold uppercase ${
                hasPartialBalance ? "text-amber-700" : "text-slate-800"
              }`}
            >
              {statusLabel}
            </span>
          )}
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="text-slate-500">Receipt No</span>
          <span
            className="font-semibold text-slate-900"
            style={{ fontFamily: "var(--font-mono), monospace" }}
          >
            {invoiceRef}
          </span>
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="text-slate-500">Date</span>
          <span className="text-slate-800 text-right">
            {formatDateTime(sale.created_at)}
          </span>
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="text-slate-500">Served By</span>
          <span className="text-slate-800 break-words text-right">
            {sale.staff_name?.trim() || "Staff"}
          </span>
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="text-slate-500">Payment</span>
          <span className="text-slate-800">{paymentLabel}</span>
        </div>
        {customerName && (
          <div className="flex items-center justify-between gap-2">
            <span className="text-slate-500">Customer</span>
            <span className="font-medium text-slate-900 break-words text-right">
              {customerName}
            </span>
          </div>
        )}
        {deliveryAddress && (
          <div className="pt-0.5">
            <span className="text-slate-500 block">Delivery:</span>
            <span className="text-slate-800 whitespace-pre-wrap break-words">
              {deliveryAddress}
            </span>
          </div>
        )}
      </section>

      {/* Thermal Line Items */}
      <section className="py-1.5 border-b border-dashed border-slate-400">
        <div
          className={`flex items-center justify-between ${s.sub} font-bold uppercase tracking-wider text-slate-600 pb-1 border-b border-slate-300`}
        >
          <span>Item</span>
          <span>Amount</span>
        </div>
        {items.length === 0 ? (
          <p className="py-3 text-center text-slate-500">
            No line items recorded.
          </p>
        ) : (
          <ul className="divide-y divide-dotted divide-slate-300">
            {items.map((item) => {
              const effectiveSku =
                item.product_variants?.sku || item.products?.sku;
              const effectiveSize =
                item.product_variants?.size || item.products?.size;
              const returnedQty = returnedByItem.get(item.id) ?? 0;

              return (
                <li key={item.id} className={s.padY}>
                  <p
                    className={`font-medium text-slate-900 break-words ${
                      isVoided ? "line-through text-slate-500" : ""
                    }`}
                  >
                    {item.products?.name ?? "Unknown"}
                    {effectiveSize ? ` (${effectiveSize})` : ""}
                  </p>
                  {effectiveSku && (
                    <p
                      className={`${s.sub} text-slate-500`}
                      style={{ fontFamily: "var(--font-mono), monospace" }}
                    >
                      SKU: {effectiveSku}
                    </p>
                  )}
                  <div className="flex items-center justify-between gap-2 mt-0.5 tabular-nums">
                    <span className="text-slate-600">
                      {item.quantity} × {formatCurrency(item.unit_price)}
                      {returnedQty > 0 && (
                        <span className="ml-1 text-amber-700">
                          ({returnedQty} ret.)
                        </span>
                      )}
                    </span>
                    <span
                      className={`font-semibold text-slate-900 whitespace-nowrap ${
                        isVoided ? "line-through text-slate-500" : ""
                      }`}
                    >
                      {formatCurrency(item.quantity * item.unit_price)}
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* Thermal Totals */}
      <section className="py-2 border-b border-dashed border-slate-400 space-y-1">
        <div className="flex items-center justify-between text-slate-600">
          <span>Items ({totalUnits})</span>
          <span className="tabular-nums">
            {formatCurrency(
              hasDeliveryFee ? total - (sale.delivery_fee ?? 0) : total,
            )}
          </span>
        </div>
        {hasDeliveryFee && (
          <div className="flex items-center justify-between text-slate-600">
            <span>Delivery Fee</span>
            <span className="tabular-nums">
              {formatCurrency(sale.delivery_fee ?? 0)}
            </span>
          </div>
        )}
        <div
          className={`flex items-center justify-between ${s.total} font-bold text-slate-900 pt-1 border-t border-slate-400`}
        >
          <span>TOTAL</span>
          <span
            className={`tabular-nums ${
              isVoided ? "line-through text-slate-500" : ""
            }`}
          >
            {formatCurrency(total)}
          </span>
        </div>
        {!hasPartialBalance && !isVoided && (
          <div className="flex items-center justify-between text-slate-700">
            <span>Paid ({paymentLabel})</span>
            <span className="tabular-nums font-medium">
              {formatCurrency(total)}
            </span>
          </div>
        )}
        {refunded > 0 && (
          <>
            <div className="flex items-center justify-between text-red-700">
              <span>Refunded</span>
              <span className="tabular-nums">−{formatCurrency(refunded)}</span>
            </div>
            <div className="flex items-center justify-between font-bold text-slate-900">
              <span>NET TOTAL</span>
              <span className="tabular-nums">
                {formatCurrency(Math.max(0, total - refunded))}
              </span>
            </div>
          </>
        )}
        {hasPartialBalance && (
          <>
            <div className="flex items-center justify-between text-slate-700">
              <span>Amount Paid</span>
              <span className="tabular-nums">
                {formatCurrency(sale.amount_paid)}
              </span>
            </div>
            <div className="flex items-center justify-between font-bold text-red-700">
              <span>Balance Due</span>
              <span className="tabular-nums">
                {formatCurrency(total - sale.amount_paid)}
              </span>
            </div>
          </>
        )}
      </section>

      {/* Thermal Footer */}
      <footer
        className={`receipt-avoid-break pt-2 text-center ${s.sub} text-slate-600`}
      >
        <p className="font-semibold text-slate-800">
          Thank you for shopping with us!
        </p>
        <p className="mt-0.5">
          Retain receipt for returns or exchanges.
          {shopPhone ? ` Tel: ${shopPhone}` : ""}
        </p>
      </footer>
    </article>
  );
}

/**
 * Responsive receipt layout supporting US Letter (default) as well as
 * 80mm, 58mm, and 50mm thermal roll paper, fitting height automatically.
 */
export function ReceiptDocument({
  sale,
  items,
  shop,
  returns = [],
  paperSize = "letter",
}: ReceiptPrintProps) {
  const meta = computeReceiptMeta({ sale, items, shop, returns });

  if (paperSize !== "letter") {
    return (
      <ThermalReceiptDocument
        sale={sale}
        items={items}
        shop={shop}
        meta={meta}
        paperSize={paperSize}
      />
    );
  }

  const {
    total,
    returnedByItem,
    refunded,
    isVoided,
    hasPartialBalance,
    hasDeliveryFee,
    invoiceRef,
    shortRef,
    paymentLabel,
    statusLabel,
    shopAddress,
    shopPhone,
    customerName,
    deliveryAddress,
    totalUnits,
  } = meta;

  return (
    <article
      data-paper="letter"
      className="w-full bg-white text-slate-900 border-t-4 border-slate-900 pt-5 print:pt-3"
      style={{ fontFamily: "var(--font-sans), system-ui, sans-serif" }}
    >
      {/* Store / Company Letterhead */}
      <header className="flex flex-col sm:flex-row print:flex-row sm:items-start print:items-start justify-between gap-5 pb-4 print:pb-3">
        <div className="min-w-0">
          <h1 className="text-xl sm:text-2xl print:text-2xl font-bold uppercase tracking-tight text-slate-900 break-words">
            {shop?.name ?? "Kazivida"}
          </h1>
          {shopAddress && (
            <p className="mt-1 text-xs sm:text-sm print:text-xs text-slate-600 whitespace-pre-line leading-relaxed">
              {shopAddress}
            </p>
          )}
          {shopPhone && (
            <p
              className={`${shopAddress ? "mt-0.5" : "mt-1"} text-xs sm:text-sm print:text-xs font-medium text-slate-700`}
            >
              Tel: {shopPhone}
            </p>
          )}
        </div>

        <div className="sm:text-right print:text-right shrink-0">
          <div className="inline-flex items-center gap-2">
            <span className="text-[11px] font-bold uppercase tracking-[0.18em] text-slate-500">
              Sales Receipt
            </span>
            {isVoided && (
              <span className="px-2 py-0.5 text-[10px] font-bold uppercase tracking-widest text-red-700 border-2 border-red-700">
                Voided
              </span>
            )}
          </div>
          <p
            className="mt-1 text-lg sm:text-xl print:text-lg font-bold text-slate-900 tracking-tight"
            style={{ fontFamily: "var(--font-mono), monospace" }}
          >
            {invoiceRef}
          </p>
          <p className="mt-0.5 text-xs text-slate-600">
            {formatDateTime(sale.created_at)}
          </p>
          {sale.invoice_number && (
            <p
              className="mt-0.5 text-[11px] text-slate-500"
              style={{ fontFamily: "var(--font-mono), monospace" }}
            >
              Ref: {shortRef}
            </p>
          )}
        </div>
      </header>

      {/* Transaction Details */}
      <section className="border-y border-slate-300 bg-slate-50/60 px-3 py-2.5 print:py-2 text-xs sm:text-sm print:text-xs">
        <div className="grid grid-cols-2 sm:grid-cols-4 print:grid-cols-4 gap-3">
          <div>
            <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
              Served By
            </p>
            <p className="mt-0.5 font-medium text-slate-900 break-words">
              {sale.staff_name?.trim() || "Staff"}
            </p>
          </div>

          <div>
            <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
              Payment
            </p>
            <p className="mt-0.5 font-medium text-slate-900">{paymentLabel}</p>
          </div>

          <div>
            <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
              Status
            </p>
            <p
              className={`mt-0.5 font-bold uppercase tracking-wide text-[11px] ${
                isVoided
                  ? "text-red-700"
                  : hasPartialBalance
                    ? "text-amber-700"
                    : "text-emerald-800"
              }`}
            >
              {statusLabel}
            </p>
          </div>

          <div>
            <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
              Items
            </p>
            <p className="mt-0.5 font-medium text-slate-900 tabular-nums">
              {totalUnits} {totalUnits === 1 ? "item" : "items"}
            </p>
          </div>
        </div>

        {(customerName || deliveryAddress) && (
          <div className="mt-2.5 pt-2.5 border-t border-slate-200 grid grid-cols-1 sm:grid-cols-2 print:grid-cols-2 gap-3">
            {customerName && (
              <div>
                <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                  Customer
                </p>
                <p className="mt-0.5 font-semibold text-slate-900 break-words">
                  {customerName}
                </p>
              </div>
            )}
            {deliveryAddress && (
              <div>
                <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                  Delivery Address
                </p>
                <p className="mt-0.5 text-slate-700 whitespace-pre-wrap break-words">
                  {deliveryAddress}
                </p>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Line Items Table */}
      <section className="mt-5 print:mt-3.5">
        <table className="w-full border-collapse text-xs sm:text-sm print:text-xs">
          <thead>
            <tr className="border-b-2 border-slate-900 text-[10px] sm:text-[11px] uppercase tracking-wider text-slate-600">
              <th className="hidden sm:table-cell print:table-cell py-2 pr-2 text-left font-bold w-8">
                #
              </th>
              <th className="py-2 pr-3 text-left font-bold">Item</th>
              <th className="py-2 px-2 text-center font-bold w-14">Qty</th>
              <th className="py-2 px-2 text-right font-bold whitespace-nowrap w-24 sm:w-28 print:w-28">
                Unit Price
              </th>
              <th className="py-2 pl-2 text-right font-bold whitespace-nowrap w-24 sm:w-28 print:w-28">
                Total
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200 border-b border-slate-300">
            {items.length === 0 ? (
              <tr>
                <td
                  colSpan={5}
                  className="py-6 text-center text-xs text-slate-500"
                >
                  No line items recorded for this sale.
                </td>
              </tr>
            ) : (
              items.map((item, idx) => {
                const effectiveSku =
                  item.product_variants?.sku || item.products?.sku;
                const effectiveSize =
                  item.product_variants?.size || item.products?.size;

                return (
                  <tr key={item.id}>
                    <td className="hidden sm:table-cell print:table-cell py-2.5 print:py-1.5 pr-2 align-top text-slate-400 tabular-nums">
                      {idx + 1}
                    </td>
                    <td className="py-2.5 print:py-1.5 pr-3 align-top">
                      <p
                        className={`font-medium text-slate-900 break-words leading-snug ${
                          isVoided ? "line-through text-slate-500" : ""
                        }`}
                      >
                        {item.products?.name ?? "Unknown"}
                        {effectiveSize && (
                          <span className="ml-1.5 font-normal text-slate-600">
                            ({effectiveSize})
                          </span>
                        )}
                      </p>
                      {effectiveSku && (
                        <p
                          className="mt-0.5 text-[11px] text-slate-500"
                          style={{ fontFamily: "var(--font-mono), monospace" }}
                        >
                          SKU: {effectiveSku}
                        </p>
                      )}
                    </td>
                    <td className="py-2.5 print:py-1.5 px-2 align-top text-center text-slate-800 tabular-nums">
                      {item.quantity}
                      {(returnedByItem.get(item.id) ?? 0) > 0 && (
                        <span className="block text-[10px] font-medium text-amber-700">
                          {returnedByItem.get(item.id)} returned
                        </span>
                      )}
                    </td>
                    <td className="py-2.5 print:py-1.5 px-2 align-top text-right text-slate-700 tabular-nums whitespace-nowrap">
                      {formatCurrency(item.unit_price)}
                    </td>
                    <td
                      className={`py-2.5 print:py-1.5 pl-2 align-top text-right font-semibold text-slate-900 tabular-nums whitespace-nowrap ${
                        isVoided ? "line-through text-slate-500" : ""
                      }`}
                    >
                      {formatCurrency(item.quantity * item.unit_price)}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </section>

      {/* Totals Summary */}
      <section className="receipt-avoid-break mt-5 print:mt-4 flex justify-end">
        <div className="w-full sm:w-72 print:w-72 space-y-2 text-xs sm:text-sm print:text-xs">
          {hasDeliveryFee && (
            <div className="space-y-1.5 pb-2">
              <div className="flex items-center justify-between text-slate-600">
                <span>Items Subtotal</span>
                <span className="tabular-nums">
                  {formatCurrency(total - (sale.delivery_fee ?? 0))}
                </span>
              </div>
              <div className="flex items-center justify-between text-slate-600">
                <span>Delivery Fee</span>
                <span className="tabular-nums">
                  {formatCurrency(sale.delivery_fee ?? 0)}
                </span>
              </div>
            </div>
          )}

          <div className="flex items-center justify-between border-y-2 border-slate-900 py-2 text-base sm:text-lg print:text-base font-bold text-slate-900">
            <span>TOTAL</span>
            <span
              className={`tabular-nums ${
                isVoided ? "line-through text-slate-500" : ""
              }`}
            >
              {formatCurrency(total)}
            </span>
          </div>

          {!hasPartialBalance && !isVoided && (
            <div className="flex items-center justify-between text-xs text-slate-600 pt-0.5">
              <span>Paid ({paymentLabel})</span>
              <span className="tabular-nums font-medium text-slate-800">
                {formatCurrency(total)}
              </span>
            </div>
          )}

          {refunded > 0 && (
            <div className="pt-1.5 border-t border-slate-200 space-y-1">
              <div className="flex items-center justify-between text-red-700">
                <span>Refunded</span>
                <span className="tabular-nums">
                  −{formatCurrency(refunded)}
                </span>
              </div>
              <div className="flex items-center justify-between font-bold text-slate-900">
                <span>NET TOTAL</span>
                <span className="tabular-nums">
                  {formatCurrency(Math.max(0, total - refunded))}
                </span>
              </div>
            </div>
          )}

          {hasPartialBalance && (
            <div className="pt-1.5 space-y-1">
              <div className="flex items-center justify-between text-slate-700">
                <span>Amount Paid</span>
                <span className="tabular-nums">
                  {formatCurrency(sale.amount_paid)}
                </span>
              </div>
              <div className="flex items-center justify-between font-bold text-red-700">
                <span>Balance Due</span>
                <span className="tabular-nums">
                  {formatCurrency(total - sale.amount_paid)}
                </span>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Footer */}
      <footer className="receipt-avoid-break mt-8 print:mt-5 pt-4 print:pt-3 border-t border-slate-300 text-center text-xs text-slate-500">
        <p className="font-semibold text-slate-800">
          Thank you for shopping with us!
        </p>
        <p className="mt-1 text-[11px] text-slate-500">
          Please retain this receipt for returns or exchanges.
          {shopPhone ? ` Customer Care: ${shopPhone}` : ""}
        </p>
      </footer>
    </article>
  );
}

/** Compact segmented selector for choosing receipt paper size (Letter / 80mm / 58mm / 50mm). */
export function PaperSizeSelector({
  value,
  onChange,
}: {
  value: ReceiptPaperSize;
  onChange: (size: ReceiptPaperSize) => void;
}) {
  return (
    <div
      className="inline-flex items-center rounded-lg p-0.5"
      role="group"
      aria-label="Receipt paper size"
      style={{
        background: "var(--color-surface-2)",
        border: "1px solid var(--color-border)",
      }}
    >
      {RECEIPT_PAPER_OPTIONS.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            onClick={() => onChange(opt.value)}
            aria-pressed={active}
            className="px-2 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap"
            style={{
              background: active ? "var(--color-surface-0)" : "transparent",
              color: active
                ? "var(--color-ink-primary)"
                : "var(--color-ink-tertiary)",
              boxShadow: active ? "0 1px 2px rgba(0,0,0,0.08)" : "none",
            }}
          >
            {opt.shortLabel}
          </button>
        );
      })}
    </div>
  );
}

const emptySubscribe = () => () => {};

/**
 * Portals the printable receipt directly onto document.body so app layout
 * sidebars, modals, and scroll containers never clip or add blank pages
 * during printing. Supports US Letter and 80mm–50mm thermal roll sizes.
 */
export function ReceiptPrint({
  sale,
  items,
  shop,
  returns,
  paperSize = "letter",
}: ReceiptPrintProps) {
  const isClient = useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false,
  );

  if (!isClient || typeof document === "undefined") {
    return null;
  }

  const paperOption = getReceiptPaperOption(paperSize);

  return createPortal(
    <div
      id="printable-receipt"
      data-paper={paperSize}
      className="hidden print:block bg-white text-gray-900"
    >
      {paperSize !== "letter" && (
        <style>{`@page { size: ${paperOption.pageWidth}; margin: ${paperOption.pageMargin}; }`}</style>
      )}
      <ReceiptDocument
        sale={sale}
        items={items}
        shop={shop}
        returns={returns}
        paperSize={paperSize}
      />
    </div>,
    document.body,
  );
}
