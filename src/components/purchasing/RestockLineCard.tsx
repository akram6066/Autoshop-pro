"use client";

import {
  UNASSIGNED,
  parseCostText,
  type CostMode,
  type NewSupplierDraft,
  type RestockContextRow,
  type RestockLine,
} from "@/lib/purchasing/restock";
import { formatCurrency, formatDate } from "@/lib/utils";

interface SupplierOption {
  id: string;
  name: string;
}

interface Props {
  line: RestockLine;
  context: RestockContextRow | undefined;
  suppliers: readonly SupplierOption[];
  newSuppliers: readonly NewSupplierDraft[];
  rooms: readonly { id: string; name: string }[];
  onChange: (
    patch: Partial<Omit<RestockLine, "key" | "productId" | "variantId">>,
  ) => void;
  onQuantity: (q: number) => void;
  onRemove: () => void;
  onTarget: (target: number | null) => void;
}

/** The previous cost for the chosen supplier if it has one, else the product's last known cost. */
export function previousCostFor(
  line: RestockLine,
  ctx: RestockContextRow | undefined,
): { cost: number; date: string | null; supplierName: string | null } | null {
  if (!ctx) return null;
  const mine = ctx.suppliers.find(
    (s) => s.supplier_id === line.supplierKey && s.last_cost !== null,
  );
  if (mine && mine.last_cost !== null) {
    return {
      cost: mine.last_cost,
      date: mine.last_cost_at,
      supplierName: mine.supplier_name,
    };
  }
  if (ctx.last_cost !== null) {
    return {
      cost: ctx.last_cost,
      date: ctx.last_cost_at,
      supplierName: ctx.last_supplier_name,
    };
  }
  return null;
}

export function RestockLineCard({
  line,
  context,
  suppliers,
  newSuppliers,
  rooms,
  onChange,
  onQuantity,
  onRemove,
  onTarget,
}: Props) {
  const previous = previousCostFor(line, context);
  const outstanding = context?.outstanding_qty ?? 0;
  // Stock and target are those of THIS location and size, read by the database.
  const inStock = context?.current_qty ?? line.currentQty;
  // max(0, target - stock here - outstanding), computed by the database (null without a target).
  const suggestion = context?.suggested_qty ?? null;
  const label = `${line.name}${line.size ? ` — ${line.size}` : ""}`;

  function chooseMode(mode: CostMode) {
    if (mode === "previous" && previous) {
      onChange({ costMode: mode, unitCost: String(previous.cost) });
    } else if (mode === "unknown") {
      onChange({ costMode: mode, unitCost: "" });
    } else {
      onChange({ costMode: mode });
    }
  }

  return (
    <div className="card p-4 space-y-3" data-testid="restock-line">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="font-medium">{label}</p>
          <p className="text-xs" style={{ color: "var(--color-ink-tertiary)" }}>
            {line.sku ? `SKU ${line.sku} · ` : ""}In stock here: {inStock} ·
            Minimum: {context?.min_stock ?? line.minStock}
            {context?.target_stock != null
              ? ` · Target here: ${context.target_stock}`
              : ""}
          </p>
          {context?.legacy_product_target != null && (
            <p className="text-xs" style={{ color: "var(--color-warning)" }}>
              An old product-wide target of {context.legacy_product_target}{" "}
              exists but is not applied to this location or size. Set a target
              below for it to count.
            </p>
          )}
          {outstanding > 0 && (
            <p
              className="text-xs font-medium"
              style={{ color: "var(--color-warning)" }}
            >
              {outstanding} already on order and not yet received. Check before
              ordering more.
            </p>
          )}
          {(context?.draft_qty ?? 0) > 0 && (
            <p
              className="text-xs"
              style={{ color: "var(--color-ink-tertiary)" }}
            >
              {context?.draft_qty} more sit in draft purchases (not counted as
              on order).
            </p>
          )}
        </div>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={onRemove}
          aria-label={`Remove ${label}`}
        >
          Remove
        </button>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <label className="block text-sm">
          <span className="block font-medium mb-1">Quantity to order</span>
          <input
            className="input w-full"
            type="number"
            min={1}
            step={1}
            value={Number.isFinite(line.quantity) ? line.quantity : ""}
            onChange={(e) =>
              onQuantity(e.target.value === "" ? 0 : Number(e.target.value))
            }
          />
          {suggestion !== null ? (
            <button
              type="button"
              className="text-xs underline mt-1"
              onClick={() => onQuantity(Math.max(1, suggestion))}
              disabled={suggestion === 0}
            >
              {suggestion === 0
                ? "Target already covered"
                : `Use suggested ${suggestion}`}
            </button>
          ) : (
            <span
              className="text-xs block mt-1"
              style={{ color: "var(--color-ink-tertiary)" }}
            >
              No target set for this location{line.variantId ? " and size" : ""}
              : nothing to suggest.
            </span>
          )}
        </label>

        <label className="block text-sm">
          <span className="block font-medium mb-1">Supplier</span>
          <select
            className="input w-full"
            value={line.supplierKey}
            onChange={(e) => onChange({ supplierKey: e.target.value })}
          >
            <option value={UNASSIGNED}>Unassigned (decide later)</option>
            {suppliers.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
                {context?.preferred_supplier_id === s.id ? " (preferred)" : ""}
              </option>
            ))}
            {newSuppliers.map((s) => (
              <option key={s.id} value={`new:${s.id}`}>
                {s.name} (new)
              </option>
            ))}
          </select>
        </label>

        <label className="block text-sm">
          <span className="block font-medium mb-1">Receiving location</span>
          <select
            className="input w-full"
            value={line.locationId}
            onChange={(e) => onChange({ locationId: e.target.value })}
          >
            {rooms.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
        </label>
      </div>

      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">Purchase cost</legend>
        <label className="flex items-start gap-2 text-sm">
          <input
            type="radio"
            name={`cost-${line.key}`}
            checked={line.costMode === "previous"}
            disabled={!previous}
            onChange={() => chooseMode("previous")}
          />
          <span>
            Use previous cost
            {previous ? (
              <span style={{ color: "var(--color-ink-secondary)" }}>
                {" "}
                {formatCurrency(previous.cost)}
                {previous.date ? ` on ${formatDate(previous.date)}` : ""}
                {previous.supplierName ? ` from ${previous.supplierName}` : ""}.
                This is history, not a guaranteed current price.
              </span>
            ) : (
              <span style={{ color: "var(--color-ink-tertiary)" }}>
                {" "}
                (no earlier purchase cost)
              </span>
            )}
          </span>
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input
            type="radio"
            name={`cost-${line.key}`}
            checked={line.costMode === "new"}
            onChange={() => chooseMode("new")}
          />
          <span>Enter the current supplier price</span>
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input
            type="radio"
            name={`cost-${line.key}`}
            checked={line.costMode === "unknown"}
            onChange={() => chooseMode("unknown")}
          />
          <span>
            Cost not known yet (flagged to complete later; never treated as
            zero)
          </span>
        </label>
        {(line.costMode === "previous" || line.costMode === "new") && (
          <input
            className="input w-full sm:w-48"
            inputMode="decimal"
            aria-label={`Unit cost for ${label}`}
            placeholder="Unit cost"
            value={line.unitCost}
            onChange={(e) => onChange({ unitCost: e.target.value })}
            aria-invalid={
              line.unitCost !== "" && parseCostText(line.unitCost) === null
            }
          />
        )}
      </fieldset>

      <label
        className="flex items-center gap-2 text-xs"
        style={{ color: "var(--color-ink-secondary)" }}
      >
        Target for this location{line.variantId ? " and size" : ""} (optional)
        <input
          className="input w-24"
          type="number"
          min={0}
          step={1}
          defaultValue={context?.target_stock ?? ""}
          key={`${line.key}-${context?.target_stock ?? "none"}`}
          onBlur={(e) => {
            const v = e.target.value.trim();
            const next = v === "" ? null : Number(v);
            if (next !== null && (!Number.isInteger(next) || next < 0)) return;
            if (next !== (context?.target_stock ?? null)) onTarget(next);
          }}
        />
      </label>
    </div>
  );
}
