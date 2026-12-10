/**
 * Pure logic for "paste / upload many lines" on a purchase (no React, no I/O).
 *
 * Input: a table (header row optional) with SKU and/or name + size, quantity, and cost.
 * Output: one result per row saying exactly what happened, so the screen can show a preview and
 * the owner confirms before anything touches the purchase. Nothing is ever guessed:
 *   - a SKU is matched EXACTLY (case-insensitive), never by "contains" ("ABC1" must not hit "ABC12")
 *   - a SKU shared by several sizes is "ambiguous" unless name/size narrows it to one
 *   - an unknown item is "not found"; an archived product never matches
 *   - a blank cost is filled from what this supplier last charged, else left blank and flagged
 */
import { costEntryProblem, normalizeCostCell } from "@/lib/inventory/costCell";
import { normText, type PickerOption } from "./productPicker";

/** A purchase holds at most this many lines (database rule). */
export const MAX_PURCHASE_LINES = 200;

export interface RawBulkRow {
  /** 1-based position in what the user pasted (header excluded), for messages. */
  rowNo: number;
  sku: string;
  name: string;
  size: string;
  quantity: string;
  cost: string;
}

export type BulkStatus =
  | "ok"
  | "needs_cost"
  | "not_found"
  | "ambiguous"
  | "invalid"
  | "conflict";

export interface BulkResult {
  rowNo: number;
  status: BulkStatus;
  /** Plain-language reason for anything that is not "ok". */
  message: string;
  option?: PickerOption;
  quantity: number;
  /** "" when the cost is not known. */
  cost: string;
  /** What the row said, for display. */
  label: string;
  /** True when this row's quantity was added to an earlier row for the same item. */
  merged?: boolean;
}

type Column = keyof Omit<RawBulkRow, "rowNo">;

const ALIASES: Record<Column, string[]> = {
  sku: [
    "sku",
    "code",
    "item_code",
    "product_code",
    "part_number",
    "part_no",
    "barcode",
  ],
  name: ["name", "product", "product_name", "item", "item_name", "description"],
  size: ["size", "dimension", "dimensions", "spec"],
  quantity: ["quantity", "qty", "units", "pcs", "pieces", "count", "nos"],
  cost: [
    "cost",
    "unit_cost",
    "buying_cost",
    "buying_price",
    "buy_price",
    "purchase_price",
    "cost_price",
    "price",
    "rate",
    "unit_price",
  ],
};

const headerKey = (h: string) =>
  h
    .trim()
    .toLowerCase()
    .replace(/[\s\-./]+/g, "_")
    .replace(/[^a-z0-9_]/g, "");

function columnOf(header: string): Column | null {
  const k = headerKey(header);
  for (const col of Object.keys(ALIASES) as Column[])
    if (ALIASES[col].includes(k)) return col;
  return null;
}

/**
 * Turns a parsed table into rows. If the first row looks like a header (at least two cells are
 * known column names) it maps by name; otherwise the order is SKU, Qty, Cost.
 */
export function readBulkTable(table: readonly (readonly unknown[])[]): {
  rows: RawBulkRow[];
  usedHeader: boolean;
} {
  const cells = table.map((r) => r.map((c) => String(c ?? "").trim()));
  const nonBlank = cells.filter((r) => r.some((c) => c !== ""));
  if (nonBlank.length === 0) return { rows: [], usedHeader: false };

  const first = nonBlank[0].map(columnOf);
  const usedHeader = first.filter(Boolean).length >= 2;
  const index = new Map<Column, number>();
  if (usedHeader)
    first.forEach((c, i) => c && !index.has(c) && index.set(c, i));
  else
    (["sku", "quantity", "cost"] as Column[]).forEach((c, i) =>
      index.set(c, i),
    );

  const body = usedHeader ? nonBlank.slice(1) : nonBlank;
  const get = (r: string[], c: Column) =>
    index.has(c) ? (r[index.get(c)!] ?? "") : "";
  return {
    usedHeader,
    rows: body.map((r, i) => ({
      rowNo: i + 1,
      sku: get(r, "sku"),
      name: get(r, "name"),
      size: get(r, "size"),
      quantity: get(r, "quantity"),
      cost: get(r, "cost"),
    })),
  };
}

function findOption(
  row: RawBulkRow,
  options: readonly PickerOption[],
): { option?: PickerOption; problem?: "not_found" | "ambiguous" } {
  const live = options.filter((o) => !o.archived);
  const sku = row.sku.trim().toLowerCase();
  const name = normText(row.name);
  const size = normText(row.size);

  let pool = live;
  if (sku) {
    pool = live.filter((o) => o.skuKey === sku);
    // Narrow a shared SKU by whatever else the row says.
    if (pool.length > 1 && name) pool = pool.filter((o) => o.nameKey === name);
    if (pool.length > 1 && size) pool = pool.filter((o) => o.sizeKey === size);
  } else if (name) {
    pool = live.filter((o) => o.nameKey === name);
    if (size) pool = pool.filter((o) => o.sizeKey === size);
  } else {
    return { problem: "not_found" };
  }
  if (pool.length === 1) return { option: pool[0] };
  return { problem: pool.length === 0 ? "not_found" : "ambiguous" };
}

const labelOf = (r: RawBulkRow) =>
  [r.sku, r.name, r.size].filter(Boolean).join(" · ") || `row ${r.rowNo}`;

export function matchBulkRows(
  rows: readonly RawBulkRow[],
  options: readonly PickerOption[],
  lastCosts: Readonly<Record<string, number>> = {},
): BulkResult[] {
  const out: BulkResult[] = [];
  const firstIndex = new Map<string, number>(); // option key -> index in `out`

  for (const r of rows) {
    const base = { rowNo: r.rowNo, label: labelOf(r) };
    const qtyText = r.quantity.trim();
    const qty = Number(qtyText);
    if (
      qtyText === "" ||
      !/^[0-9]+$/.test(qtyText) ||
      !Number.isInteger(qty) ||
      qty < 1
    ) {
      out.push({
        ...base,
        status: "invalid",
        message: "Quantity must be a whole number of 1 or more.",
        quantity: 0,
        cost: "",
      });
      continue;
    }
    const cost = normalizeCostCell(r.cost);
    const costProblem = costEntryProblem(cost);
    if (costProblem) {
      out.push({
        ...base,
        status: "invalid",
        message: "Cost must be a plain number like 6000 or 6000.50.",
        quantity: qty,
        cost: "",
      });
      continue;
    }
    const found = findOption(r, options);
    if (!found.option) {
      out.push({
        ...base,
        quantity: qty,
        cost,
        status: found.problem === "ambiguous" ? "ambiguous" : "not_found",
        message:
          found.problem === "ambiguous"
            ? "More than one product or size has this SKU. Add the name and size to the row, or add it by hand."
            : "No product with this SKU or name and size. Add it in Inventory first (or fix the row).",
      });
      continue;
    }
    const o = found.option;
    const prev = firstIndex.get(o.key);
    if (prev !== undefined) {
      const p = out[prev];
      // Same item twice: add the quantities when the cost agrees, otherwise ask the owner.
      if (p.cost === cost || cost === "" || p.cost === "") {
        p.quantity += qty;
        if (p.cost === "" && cost !== "") p.cost = cost;
        out.push({
          ...base,
          quantity: qty,
          cost,
          option: o,
          status: "ok",
          merged: true,
          message: `Added to row ${p.rowNo} (same item).`,
        });
      } else {
        out.push({
          ...base,
          quantity: qty,
          cost,
          option: o,
          status: "conflict",
          message: `Same item as row ${p.rowNo} but a different cost. Keep one row.`,
        });
      }
      continue;
    }
    const last = lastCosts[o.key];
    const finalCost =
      cost !== "" ? cost : last !== undefined ? String(last) : "";
    const res: BulkResult = {
      ...base,
      option: o,
      quantity: qty,
      cost: finalCost,
      status: finalCost === "" ? "needs_cost" : "ok",
      message:
        finalCost === ""
          ? "No cost given and no earlier price from this supplier. It will be added without a cost: enter it before saving."
          : cost === ""
            ? `Cost filled from the last price paid (${finalCost}).`
            : "",
    };
    firstIndex.set(o.key, out.length);
    out.push(res);
  }
  return out;
}

/** A merged duplicate row carries no line of its own (its quantity went into the first row). */
export const isMerged = (r: BulkResult): boolean => r.merged === true;

/** The rows that become purchase lines: matched, not merged, not blocked. */
export function addableRows(results: readonly BulkResult[]): BulkResult[] {
  return results.filter(
    (r) =>
      r.option &&
      (r.status === "ok" || r.status === "needs_cost") &&
      !isMerged(r),
  );
}
