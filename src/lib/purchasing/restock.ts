/**
 * Pure restock-workspace logic (no React, no network): the suggested quantity,
 * cost modes, grouping of lines by supplier and location, estimated totals and
 * review warnings. The database re-validates everything; this only shapes the
 * request and tells the user what is missing.
 *
 * Vocabulary (kept strictly apart):
 *   restock quantity   what the user intends to buy
 *   confirmed purchase a purchase row exists (status ordered)
 *   received quantity  goods that physically arrived (only this adds stock)
 */

import type { InvoiceStatus } from "@/lib/purchasing/invoiceStatus";

export const UNASSIGNED = "unassigned" as const;
/** "unset" = the owner has not chosen yet: it blocks saving so no default is ever applied silently. */
export type CostMode = "previous" | "new" | "unknown" | "unset";

export interface RestockLine {
  /** Stable key: productId:variantId:locationId */
  key: string;
  productId: string;
  variantId: string | null;
  name: string;
  size: string | null;
  sku: string | null;
  locationId: string;
  currentQty: number;
  minStock: number;
  quantity: number;
  /** true once the user typed a quantity: a suggestion never overrides it */
  quantityEdited: boolean;
  /** UNASSIGNED, an existing supplier id, or "new:<localId>" */
  supplierKey: string;
  costMode: CostMode;
  /** text as typed, so "10.5" is never reformatted while editing */
  unitCost: string;
  makePreferred: boolean;
}

export interface NewSupplierDraft {
  id: string;
  name: string;
  phone: string;
}

export interface InvoiceMeta {
  /** absent in workspaces saved before invoice statuses existed: treated as NOT_ISSUED */
  status?: InvoiceStatus;
  reference: string;
  date: string;
  notes: string;
}

export interface RestockContextRow {
  product_id: string;
  variant_id: string | null;
  location_id: string | null;
  /** stock at THIS location and size (not the product total); null when no location was asked for */
  current_qty: number | null;
  /** target for this location and size, and where it came from */
  target_stock: number | null;
  target_source: "location" | "legacy_product" | null;
  /** old product-level value that could not be applied to this location/size: shown, never used */
  legacy_product_target: number | null;
  /** max(0, target - current - outstanding), computed by the database; null without a target */
  suggested_qty: number | null;
  min_stock: number | null;
  last_cost: number | null;
  last_cost_at: string | null;
  last_supplier_id: string | null;
  last_supplier_name: string | null;
  preferred_supplier_id: string | null;
  preferred_supplier_name: string | null;
  outstanding_qty: number;
  draft_qty: number;
  avg_cost: number | null;
  suppliers: {
    supplier_id: string;
    supplier_name: string;
    last_cost: number | null;
    last_cost_at: string | null;
    is_preferred: boolean;
  }[];
}

export const lineKey = (
  productId: string,
  variantId: string | null,
  locationId: string,
): string => `${productId}:${variantId ?? ""}:${locationId}`;

/** Parses typed money: plain decimal, not negative, at most 4 places. Otherwise null. */
export function parseCostText(raw: string): number | null {
  const t = raw.trim();
  if (!/^[0-9]+(\.[0-9]{1,4})?$/.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) && n <= 1_000_000_000 ? n : null;
}

/** Line total in cents, rounded like the database (2 places, half away from zero). null = not estimable. */
export function lineCents(
  quantity: number,
  unitCostText: string,
): number | null {
  const cost = parseCostText(unitCostText);
  if (cost === null || !Number.isInteger(quantity) || quantity < 1) return null;
  const units = quantity * Math.round(cost * 10_000); // 4-decimal units
  if (!Number.isSafeInteger(units)) return null;
  return Math.floor((units + 50) / 100);
}

export function effectiveCost(line: RestockLine): number | null {
  return line.costMode === "unknown" || line.costMode === "unset"
    ? null
    : parseCostText(line.unitCost);
}

export interface Group {
  /** supplierKey|locationId */
  key: string;
  supplierKey: string;
  locationId: string;
  lines: RestockLine[];
}

/** One purchase per supplier and receiving location. */
export function groupLines(lines: readonly RestockLine[]): Group[] {
  const map = new Map<string, Group>();
  for (const l of lines) {
    const key = `${l.supplierKey}|${l.locationId}`;
    const g = map.get(key) ?? {
      key,
      supplierKey: l.supplierKey,
      locationId: l.locationId,
      lines: [],
    };
    g.lines.push(l);
    map.set(key, g);
  }
  return [...map.values()];
}

export interface GroupTotals {
  knownCents: number;
  unknownLines: number;
  /** true when at least one line has no cost, so the total is only an estimate */
  isEstimate: boolean;
}

export function groupTotals(g: Group): GroupTotals {
  let known = 0;
  let unknown = 0;
  for (const l of g.lines) {
    const c =
      l.costMode === "unknown" || l.costMode === "unset"
        ? null
        : lineCents(l.quantity, l.unitCost);
    if (c === null) unknown++;
    else known += c;
  }
  return { knownCents: known, unknownLines: unknown, isEstimate: unknown > 0 };
}

export type WarningKind = "no-supplier" | "no-cost" | "no-invoice" | "bad-line";
export interface Warning {
  kind: WarningKind;
  groupKey: string;
  message: string;
  /** blocks saving (a bad value), as opposed to merely informing */
  blocking: boolean;
}

export function reviewWarnings(
  groups: readonly Group[],
  invoices: Readonly<Record<string, InvoiceMeta | undefined>>,
): Warning[] {
  const out: Warning[] = [];
  for (const g of groups) {
    if (g.supplierKey === UNASSIGNED) {
      out.push({
        kind: "no-supplier",
        groupKey: g.key,
        blocking: false,
        message:
          "No supplier: this group can only be saved as a draft. Assign a supplier to confirm it.",
      });
    }
    for (const l of g.lines) {
      if (!Number.isInteger(l.quantity) || l.quantity < 1) {
        out.push({
          kind: "bad-line",
          groupKey: g.key,
          blocking: true,
          message: `${l.name}: quantity must be a whole number of at least 1.`,
        });
      }
      if (l.costMode === "unset") {
        out.push({
          kind: "bad-line",
          groupKey: g.key,
          blocking: true,
          message: `${l.name}: choose how to handle the cost (previous cost, new cost, or not known yet).`,
        });
      } else if (
        l.costMode !== "unknown" &&
        parseCostText(l.unitCost) === null
      ) {
        out.push({
          kind: "bad-line",
          groupKey: g.key,
          blocking: true,
          message: `${l.name}: enter a valid cost (up to 4 decimals) or choose "cost not known yet".`,
        });
      } else if (l.costMode === "unknown") {
        out.push({
          kind: "no-cost",
          groupKey: g.key,
          blocking: false,
          message: `${l.name}: cost not known yet. It will be flagged for completion and adds nothing to what you owe until entered.`,
        });
      }
    }
    if (g.supplierKey !== UNASSIGNED) {
      const inv = invoices[g.supplierKey];
      const status = inv?.status ?? "NOT_ISSUED";
      const hasRef = (inv?.reference ?? "").trim() !== "";
      if (status === "LOST") {
        out.push({
          kind: "no-invoice",
          groupKey: g.key,
          blocking: false,
          message:
            "Invoice marked as lost. Ask the supplier for a copy and mark it received when you have it.",
        });
      } else if (!hasRef && status !== "RECEIVED") {
        out.push({
          kind: "no-invoice",
          groupKey: g.key,
          blocking: false,
          message:
            status === "PENDING"
              ? "Invoice is pending and has no reference yet. You can add it later."
              : "No invoice yet (not issued). You can add it later.",
        });
      }
    }
  }
  return out;
}

export interface WorkspacePayloadInput {
  lines: readonly RestockLine[];
  newSuppliers: readonly NewSupplierDraft[];
  invoices: Readonly<Record<string, InvoiceMeta | undefined>>;
  groupIds: Readonly<Record<string, string>>;
  batchId: string;
  today: string;
  /** "draft" saves everything as draft; "ordered" confirms every group that has a supplier */
  mode: "draft" | "ordered";
}

export interface WorkspaceGroupPayload {
  purchase: Record<string, unknown>;
  items: Record<string, unknown>[];
  new_supplier?: Record<string, unknown>;
  make_preferred?: boolean;
}

export function buildWorkspacePayload(
  input: WorkspacePayloadInput,
): WorkspaceGroupPayload[] {
  return groupLines(input.lines).map((g): WorkspaceGroupPayload => {
    const isNew = g.supplierKey.startsWith("new:");
    const hasSupplier = g.supplierKey !== UNASSIGNED;
    const newSupplier = isNew
      ? input.newSuppliers.find((s) => `new:${s.id}` === g.supplierKey)
      : undefined;
    const inv = input.invoices[g.supplierKey];
    return {
      purchase: {
        id: input.groupIds[g.key],
        supplier_id: hasSupplier && !isNew ? g.supplierKey : null,
        location_id: g.locationId,
        status: input.mode === "ordered" && hasSupplier ? "ordered" : "draft",
        purchase_date: input.today,
        invoice_reference: inv?.reference.trim() || undefined,
        invoice_date: inv?.date || undefined,
        invoice_status: inv?.status,
        notes: inv?.notes.trim() || undefined,
        batch_id: input.batchId,
      },
      items: g.lines.map((l) =>
        l.costMode === "unknown"
          ? {
              product_id: l.productId,
              variant_id: l.variantId,
              quantity: l.quantity,
              cost_unknown: true,
            }
          : {
              product_id: l.productId,
              variant_id: l.variantId,
              quantity: l.quantity,
              unit_cost: parseCostText(l.unitCost),
              cost_source: l.costMode,
            },
      ),
      new_supplier: newSupplier
        ? {
            id: newSupplier.id,
            name: newSupplier.name.trim(),
            phone: newSupplier.phone.trim() || undefined,
          }
        : undefined,
      make_preferred:
        hasSupplier && g.lines.some((l) => l.makePreferred) ? true : undefined,
    };
  });
}

export const formatCents = (cents: number): string =>
  (cents / 100).toLocaleString("en-KE", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
