"use client";

import { useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { formatCurrency, formatDateTime } from "@/lib/utils";
import { PAYMENT_METHOD_LABELS, type Shop } from "@/types/app";
import type { SaleSummary } from "./SaleDetailModal";
import { summarizeReturns, type ReturnLike } from "@/lib/sales/returnSummary";

export interface ReceiptSaleItem {
  id: string;
  quantity: number;
  unit_price: number;
  original_price: number | null;
  override_reason: string | null;
  products: { name: string; sku: string | null } | null;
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
}

/**
 * Responsive, US Letter-proportioned receipt layout used both for on-screen
 * previewing and for full-page Letter printing.
 */
export function ReceiptDocument({
  sale,
  items,
  shop,
  returns = [],
}: ReceiptPrintProps) {
  const total = sale.total_amount;
  const { returnedByItem, refunded } = summarizeReturns(items, returns);
  const isVoided = sale.status === "voided";
  const hasPartialBalance =
    sale.amount_paid != null && sale.amount_paid < total && !isVoided;
  const hasDeliveryFee = sale.delivery_fee != null && sale.delivery_fee > 0;
  const invoiceRef =
    sale.invoice_number || `#${sale.id.slice(0, 8).toUpperCase()}`;
  const paymentLabel =
    PAYMENT_METHOD_LABELS[sale.payment_method] ?? sale.payment_method;
  const statusLabel = isVoided
    ? "Voided"
    : hasPartialBalance
      ? "Balance Due"
      : "Paid";

  return (
    <article
      className="w-full bg-white text-gray-900"
      style={{ fontFamily: "var(--font-sans), system-ui, sans-serif" }}
    >
      {/* Letterhead */}
      <header className="flex flex-col sm:flex-row print:flex-row sm:items-start print:items-start justify-between gap-4 pb-5 border-b-2 border-gray-900">
        <div className="min-w-0">
          <h1 className="text-xl sm:text-2xl print:text-2xl font-bold uppercase tracking-tight text-gray-900 break-words">
            {shop?.name ?? "Kazivida"}
          </h1>
          {shop?.address && (
            <p className="mt-1 text-xs sm:text-sm print:text-xs text-gray-600 whitespace-pre-line">
              {shop.address}
            </p>
          )}
        </div>

        <div className="sm:text-right print:text-right shrink-0">
          <div className="inline-flex items-center gap-2">
            <span className="text-xs font-semibold uppercase tracking-widest text-gray-500">
              Sales Receipt
            </span>
            {isVoided && (
              <span className="px-2 py-0.5 text-[11px] font-bold uppercase tracking-wider text-red-700 border border-red-600 rounded">
                Voided
              </span>
            )}
          </div>
          <p
            className="mt-1 text-base sm:text-lg print:text-base font-bold text-gray-900"
            style={{ fontFamily: "var(--font-mono), monospace" }}
          >
            {invoiceRef}
          </p>
          <p className="mt-0.5 text-xs text-gray-600">
            {formatDateTime(sale.created_at)}
          </p>
        </div>
      </header>

      {/* Sale Metadata */}
      <section className="mt-5 rounded-lg border border-gray-200 bg-gray-50 p-3 sm:p-4 print:p-3.5 text-xs sm:text-sm print:text-xs">
        <div className="grid grid-cols-2 sm:grid-cols-4 print:grid-cols-4 gap-3">
          <div>
            <p className="text-[11px] uppercase tracking-wider text-gray-500 font-medium">
              Cashier
            </p>
            <p className="mt-0.5 font-medium text-gray-900 break-words">
              {sale.staff_name?.trim() || "Staff"}
            </p>
          </div>

          <div>
            <p className="text-[11px] uppercase tracking-wider text-gray-500 font-medium">
              Payment
            </p>
            <p className="mt-0.5 font-medium text-gray-900">{paymentLabel}</p>
          </div>

          <div>
            <p className="text-[11px] uppercase tracking-wider text-gray-500 font-medium">
              Status
            </p>
            <p
              className={`mt-0.5 font-semibold ${
                isVoided
                  ? "text-red-700"
                  : hasPartialBalance
                    ? "text-amber-700"
                    : "text-gray-900"
              }`}
            >
              {statusLabel}
            </p>
          </div>

          <div>
            <p className="text-[11px] uppercase tracking-wider text-gray-500 font-medium">
              {sale.customer_name ? "Customer" : "Reference"}
            </p>
            <p className="mt-0.5 font-medium text-gray-900 break-words">
              {sale.customer_name || `#${sale.id.slice(0, 8).toUpperCase()}`}
            </p>
          </div>
        </div>

        {sale.delivery_address && (
          <div className="mt-3 pt-3 border-t border-gray-200">
            <p className="text-[11px] uppercase tracking-wider text-gray-500 font-medium">
              Delivery Address
            </p>
            <p className="mt-0.5 text-gray-800 whitespace-pre-wrap break-words">
              {sale.delivery_address}
            </p>
          </div>
        )}
      </section>

      {/* Line Items Table */}
      <section className="mt-6">
        <table className="w-full border-collapse text-xs sm:text-sm print:text-xs">
          <thead>
            <tr className="border-b-2 border-gray-900 text-[11px] uppercase tracking-wider text-gray-600">
              <th className="hidden sm:table-cell print:table-cell py-2 pr-2 text-left font-semibold w-8">
                #
              </th>
              <th className="py-2 pr-3 text-left font-semibold">Item</th>
              <th className="py-2 px-2 text-center font-semibold w-14">Qty</th>
              <th className="py-2 px-2 text-right font-semibold whitespace-nowrap w-24 sm:w-28 print:w-28">
                Unit Price
              </th>
              <th className="py-2 pl-2 text-right font-semibold whitespace-nowrap w-24 sm:w-28 print:w-28">
                Total
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-200">
            {items.length === 0 ? (
              <tr>
                <td
                  colSpan={5}
                  className="py-6 text-center text-xs text-gray-500"
                >
                  No line items recorded for this sale.
                </td>
              </tr>
            ) : (
              items.map((item, idx) => (
                <tr key={item.id}>
                  <td className="hidden sm:table-cell print:table-cell py-2.5 pr-2 align-top text-gray-400 tabular-nums">
                    {idx + 1}
                  </td>
                  <td className="py-2.5 pr-3 align-top">
                    <p
                      className={`font-medium text-gray-900 break-words leading-snug ${
                        isVoided ? "line-through text-gray-500" : ""
                      }`}
                    >
                      {item.products?.name ?? "Unknown"}
                    </p>
                    {item.products?.sku && (
                      <p
                        className="mt-0.5 text-[11px] text-gray-500"
                        style={{ fontFamily: "var(--font-mono), monospace" }}
                      >
                        SKU: {item.products.sku}
                      </p>
                    )}
                    {item.original_price != null &&
                      item.original_price !== item.unit_price && (
                        <p className="mt-0.5 text-[11px] text-amber-700">
                          Adjusted from {formatCurrency(item.original_price)}
                          {item.override_reason
                            ? ` • ${item.override_reason}`
                            : ""}
                        </p>
                      )}
                  </td>
                  <td className="py-2.5 px-2 align-top text-center text-gray-800 tabular-nums">
                    {item.quantity}
                    {(returnedByItem.get(item.id) ?? 0) > 0 && (
                      <span className="block text-[11px] text-amber-700">
                        {returnedByItem.get(item.id)} returned
                      </span>
                    )}
                  </td>
                  <td className="py-2.5 px-2 align-top text-right text-gray-700 tabular-nums whitespace-nowrap">
                    {formatCurrency(item.unit_price)}
                  </td>
                  <td
                    className={`py-2.5 pl-2 align-top text-right font-semibold text-gray-900 tabular-nums whitespace-nowrap ${
                      isVoided ? "line-through text-gray-500" : ""
                    }`}
                  >
                    {formatCurrency(item.quantity * item.unit_price)}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </section>

      {/* Totals Summary */}
      <section className="receipt-avoid-break mt-6 flex justify-end">
        <div className="w-full sm:w-72 print:w-72 border-t-2 border-gray-900 pt-3 space-y-2 text-xs sm:text-sm print:text-xs">
          {hasDeliveryFee && (
            <>
              <div className="flex items-center justify-between text-gray-600">
                <span>Items Subtotal</span>
                <span className="tabular-nums">
                  {formatCurrency(total - (sale.delivery_fee ?? 0))}
                </span>
              </div>
              <div className="flex items-center justify-between text-gray-600">
                <span>Delivery Fee</span>
                <span className="tabular-nums">
                  {formatCurrency(sale.delivery_fee ?? 0)}
                </span>
              </div>
            </>
          )}

          <div className="flex items-center justify-between text-base sm:text-lg print:text-base font-bold text-gray-900">
            <span>TOTAL</span>
            <span
              className={`tabular-nums ${
                isVoided ? "line-through text-gray-500" : ""
              }`}
            >
              {formatCurrency(total)}
            </span>
          </div>

          {refunded > 0 && (
            <>
              <div className="flex items-center justify-between text-red-700">
                <span>Refunded</span>
                <span className="tabular-nums">
                  −{formatCurrency(refunded)}
                </span>
              </div>
              <div className="flex items-center justify-between font-bold text-gray-900">
                <span>NET TOTAL</span>
                <span className="tabular-nums">
                  {formatCurrency(Math.max(0, total - refunded))}
                </span>
              </div>
            </>
          )}

          {hasPartialBalance && (
            <div className="pt-2 border-t border-gray-200 space-y-1">
              <div className="flex items-center justify-between text-gray-700">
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
      <footer className="receipt-avoid-break mt-8 pt-4 border-t border-gray-200 text-center text-xs text-gray-500">
        <p className="font-semibold text-gray-800">
          Thank you for your business!
        </p>
        <p className="mt-1">
          Please retain this receipt for your records and returns.
        </p>
      </footer>
    </article>
  );
}

const emptySubscribe = () => () => {};

/**
 * Portals the printable Letter receipt directly onto document.body so
 * app layout sidebars, modals, and scroll containers never clip or add
 * blank pages during printing.
 */
export function ReceiptPrint({
  sale,
  items,
  shop,
  returns,
}: ReceiptPrintProps) {
  const isClient = useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false,
  );

  if (!isClient || typeof document === "undefined") {
    return null;
  }

  return createPortal(
    <div
      id="printable-receipt"
      className="hidden print:block bg-white text-gray-900"
    >
      <ReceiptDocument
        sale={sale}
        items={items}
        shop={shop}
        returns={returns}
      />
    </div>,
    document.body,
  );
}
