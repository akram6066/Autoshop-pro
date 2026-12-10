"use client";

import { useState } from "react";
import { useSuppliers } from "@/hooks/usePurchasing";
import { SupplierFormModal } from "@/components/purchasing/SupplierFormModal";

export type StockSourceMode = "have" | "bought";

interface Props {
  shopId: string | null;
  mode: StockSourceMode;
  onModeChange: (m: StockSourceMode) => void;
  supplierId: string;
  onSupplierChange: (id: string) => void;
  isOnline: boolean;
}

/**
 * One plain question for the stock typed on a NEW product:
 *   "Already in my shop"  -> just counted (opening stock): no supplier, no cost, no debt.
 *   "I just bought it"    -> a purchase from a supplier is recorded and received for them
 *                            (stock + cost + what they owe), so nobody counts the same stock twice.
 * Shown only to owners, only when purchasing is on, only when a quantity was typed.
 */
export function OpeningStockSource({
  shopId,
  mode,
  onModeChange,
  supplierId,
  onSupplierChange,
  isOnline,
}: Props) {
  const { data: suppliers = [] } = useSuppliers(shopId);
  const [supplierOpen, setSupplierOpen] = useState(false);
  const active = suppliers.filter((s) => s.is_active);

  const option = (value: StockSourceMode, title: string, hint: string) => (
    <label
      className="flex items-start gap-3 rounded-xl p-3 cursor-pointer"
      style={{
        border: `1px solid ${mode === value ? "var(--color-brand-500)" : "var(--color-border-input)"}`,
        background: mode === value ? "var(--color-surface-1)" : undefined,
      }}
    >
      <input
        type="radio"
        name="stock-source"
        className="mt-1"
        checked={mode === value}
        onChange={() => onModeChange(value)}
      />
      <span>
        <span className="block text-sm font-medium">{title}</span>
        <span
          className="block text-xs"
          style={{ color: "var(--color-ink-tertiary)" }}
        >
          {hint}
        </span>
      </span>
    </label>
  );

  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium mb-1">
        Where did this stock come from?
      </legend>
      {option(
        "have",
        "Already in my shop",
        "It is on your shelves now. It is only counted: no supplier, no cost, no debt.",
      )}
      {option(
        "bought",
        "I just bought it from a supplier",
        "We record the purchase for you: stock, buying cost and what you owe the supplier.",
      )}
      {mode === "bought" && (
        <div className="space-y-2 pl-1">
          <div className="flex gap-2">
            <select
              className="input flex-1"
              aria-label="Supplier"
              value={supplierId}
              onChange={(e) => onSupplierChange(e.target.value)}
            >
              <option value="">Choose supplier…</option>
              {active.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setSupplierOpen(true)}
            >
              New
            </button>
          </div>
          <p className="text-xs" style={{ color: "var(--color-ink-tertiary)" }}>
            The buying cost is the “Cost price” you type for this product. Leave
            it empty if you don’t know it yet.
          </p>
          {!isOnline && (
            <p
              className="text-xs"
              role="alert"
              style={{ color: "var(--color-danger)" }}
            >
              You are offline. Recording a purchase needs an internet
              connection. Connect, or choose “Already in my shop”.
            </p>
          )}
        </div>
      )}
      <SupplierFormModal
        shopId={shopId}
        supplier={null}
        isOpen={supplierOpen}
        onClose={() => setSupplierOpen(false)}
        onSaved={(id) => onSupplierChange(id)}
      />
    </fieldset>
  );
}
