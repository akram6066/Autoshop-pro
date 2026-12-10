"use client";

import { useEffect, useRef } from "react";
import type { PricedLine } from "@/lib/pos/unpriced";

/**
 * Shown before a sale that contains lines priced at KES 0. Nothing is charged
 * at 0 unless the cashier explicitly confirms; the default action goes back to
 * the cart to set a price.
 */
export function ZeroPriceSaleModal({
  lines,
  totalIsZero,
  onBack,
  onConfirm,
}: {
  lines: PricedLine[];
  totalIsZero: boolean;
  onBack: () => void;
  onConfirm: () => void;
}) {
  const backRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    backRef.current?.focus();
  }, []);

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center p-4"
      style={{ background: "rgba(0,0,0,0.45)" }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="zero-price-title"
        className="card w-full max-w-md p-5"
      >
        <h2
          id="zero-price-title"
          className="text-base font-semibold mb-2"
          style={{ color: "var(--color-ink-primary)" }}
        >
          {totalIsZero ? "This sale totals KES 0" : "Some items have no price"}
        </h2>
        <p
          className="text-sm mb-3"
          style={{ color: "var(--color-ink-secondary)" }}
        >
          These items would be charged at KES 0. Tap the price on the line to
          enter what the customer is paying, or confirm that they are free.
        </p>
        <ul className="text-sm mb-4 space-y-1" data-testid="zero-price-lines">
          {lines.map((l) => (
            <li key={l.cartKey} style={{ color: "var(--color-ink-primary)" }}>
              {l.product.name}
              {l.variantSize ? ` (${l.variantSize})` : ""} × {l.quantity}
            </li>
          ))}
        </ul>
        <div className="flex gap-2 justify-end">
          <button
            ref={backRef}
            type="button"
            className="btn btn-primary btn-sm"
            onClick={onBack}
          >
            Go back and set price
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={onConfirm}
          >
            Sell at KES 0
          </button>
        </div>
      </div>
    </div>
  );
}
