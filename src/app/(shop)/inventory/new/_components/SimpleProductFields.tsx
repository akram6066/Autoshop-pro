"use client";

import { NumInput } from "./NumInput";
import { PriceInput } from "./PriceInput";
import { CostInput } from "./CostInput";
import { generateSku } from "@/lib/sku";

interface Props {
  sku: string;
  size: string;
  quantity: number;
  minStock: number;
  price: number;
  /** Optional cost price as typed ("" = unknown). Owners only. */
  costPrice?: string;
  canSetCost?: boolean;
  useVariants: boolean;
  productName: string;
  category?: string;
  existingSkus?: string[] | Set<string>;
  onSkuChange: (v: string) => void;
  onSizeChange: (v: string) => void;
  onQuantityChange: (v: number) => void;
  onMinStockChange: (v: number) => void;
  onPriceChange: (v: number) => void;
  onCostPriceChange?: (v: string) => void;
}

export function SimpleProductFields({
  sku,
  size,
  quantity,
  minStock,
  price,
  costPrice = "",
  canSetCost = false,
  useVariants,
  productName,
  category,
  existingSkus,
  onSkuChange,
  onSizeChange,
  onQuantityChange,
  onMinStockChange,
  onPriceChange,
  onCostPriceChange,
}: Props) {
  function autoFillSku() {
    if (!sku.trim() && productName.trim()) {
      onSkuChange(
        generateSku(productName, size, {
          category,
          existingSkus,
        }),
      );
    }
  }

  return (
    <>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className="block text-sm font-medium mb-1.5">
            Size{" "}
            <span style={{ color: "var(--color-ink-ghost)", fontWeight: 400 }}>
              (optional)
            </span>
          </label>
          <input
            className="input"
            type="text"
            placeholder="e.g. 245/40R18"
            value={size}
            onChange={(e) => onSizeChange(e.target.value)}
            onBlur={autoFillSku}
          />
        </div>
        <div>
          <label className="block text-sm font-medium mb-1.5">
            SKU{" "}
            <span style={{ color: "var(--color-ink-ghost)", fontWeight: 400 }}>
              (optional)
            </span>
          </label>
          <input
            className="input"
            type="text"
            value={sku}
            onChange={(e) => onSkuChange(e.target.value)}
            placeholder="Auto-generated from name + size"
            style={{ fontFamily: "var(--font-mono)", fontSize: 13 }}
          />
          {sku && (
            <p
              className="text-xs mt-1"
              style={{ color: "var(--color-ink-tertiary)" }}
            >
              Clear to regenerate automatically
            </p>
          )}
        </div>
      </div>

      {/* items-end keeps every box on one line even if a label wraps on a narrow screen. */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 items-end">
        <div>
          <label className="block text-sm font-medium mb-1.5">
            Initial qty
          </label>
          <NumInput value={quantity} onChange={onQuantityChange} />
        </div>
        <div>
          <label className="block text-sm font-medium mb-1.5">Min stock</label>
          <NumInput value={minStock} onChange={onMinStockChange} />
        </div>
        <div>
          <label className="block text-sm font-medium mb-1.5">
            Price (KES)
          </label>
          <PriceInput value={price} onChange={onPriceChange} />
        </div>
        {canSetCost && onCostPriceChange && (
          <div>
            <label className="block text-sm font-medium mb-1.5 whitespace-nowrap">
              Cost price (KES)
            </label>
            <CostInput value={costPrice} onChange={onCostPriceChange} />
          </div>
        )}
      </div>
    </>
  );
}
