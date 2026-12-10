"use client";

/**
 * Suppliers, purchases and supplier payments.
 *
 * ONLINE-ONLY by design: receiving stock, costing and payments are validated and
 * applied atomically on the server (SECURITY DEFINER RPCs, owner-only). They are
 * not queued offline, so a half-applied receipt can never exist on a device.
 * Every write sends a client-generated id, so a retry after a dropped
 * connection is a no-op instead of a duplicate.
 */
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import type { InvoiceStatus } from "@/lib/purchasing/invoiceStatus";
import { createClient } from "@/lib/supabase/client";

// ─── Types ────────────────────────────────────────────────────────────────────

export type PurchaseStatus =
  | "draft"
  | "ordered"
  | "partial"
  | "received"
  | "cancelled";

export interface Supplier {
  id: string;
  shop_id: string;
  name: string;
  contact_person: string | null;
  phone: string | null;
  email: string | null;
  address: string | null;
  tax_pin: string | null;
  notes: string | null;
  is_active: boolean;
  created_at: string;
}

export interface SupplierSummary {
  supplier_id: string;
  total_purchases: number;
  total_payments: number;
  outstanding: number;
  /** received/partial purchase lines whose cost is still unknown: totals understate by these */
  unpriced_lines: number;
}

export interface Purchase {
  id: string;
  shop_id: string;
  supplier_id: string | null;
  supplier_name: string;
  status: PurchaseStatus;
  reference: string | null;
  purchase_date: string | null;
  location_id: string | null;
  notes: string | null;
  subtotal: number;
  discount: number;
  tax: number;
  other_charges: number;
  grand_total: number;
  invoice_reference: string | null;
  /** NOT_ISSUED | PENDING | RECEIVED | LOST (see lib/purchasing/invoiceStatus) */
  invoice_status: InvoiceStatus;
  invoice_date: string | null;
  invoice_attachment_path: string | null;
  batch_id: string | null;
  created_at: string;
}

export interface PurchaseItem {
  id: string;
  po_id: string;
  product_id: string;
  variant_id: string | null;
  qty_expected: number;
  qty_received: number;
  /** null = cost not known yet (never 0) */
  unit_cost: number | null;
  cost_source: "previous" | "new" | "unknown" | null;
  discount: number;
}

export interface SupplierPayment {
  id: string;
  supplier_id: string;
  purchase_id: string | null;
  amount: number;
  paid_on: string;
  method: string;
  reference: string | null;
  notes: string | null;
  created_at: string;
}

/** Old debt entered when a supplier is owed money from before the shop used the app. */
export interface SupplierOpeningBalance {
  id: string;
  supplier_id: string;
  amount: number;
  as_of: string;
  note: string | null;
  created_at: string;
  voided_at: string | null;
  void_reason: string | null;
}

export interface PurchaseItemInput {
  product_id: string;
  variant_id?: string | null;
  quantity: number;
  unit_cost?: number;
  /** explicit "cost not known yet": the line is stored with no cost */
  cost_unknown?: boolean;
  cost_source?: "previous" | "new";
  discount?: number;
}

export interface PurchaseInput {
  id?: string;
  supplier_id: string;
  reference?: string;
  purchase_date: string;
  location_id: string;
  notes?: string;
  discount?: number;
  tax?: number;
  other_charges?: number;
  invoice_reference?: string;
  invoice_status?: InvoiceStatus;
  invoice_date?: string;
  status: "draft" | "ordered";
}

// Tables and RPCs added by 20261203100000 are not in the generated types yet.
interface LooseQuery extends PromiseLike<{ data: unknown; error: unknown }> {
  select(cols: string): LooseQuery;
  eq(col: string, v: unknown): LooseQuery;
  in(col: string, v: unknown[]): LooseQuery;
  order(col: string, o?: { ascending: boolean }): LooseQuery;
  limit(n: number): LooseQuery;
}
interface LooseClient {
  from(table: string): LooseQuery;
  rpc(
    fn: string,
    args?: Record<string, unknown>,
  ): PromiseLike<{ data: unknown; error: unknown }>;
}
const db = () => createClient() as unknown as LooseClient;

const num = (v: unknown) => Number(v ?? 0);

/**
 * The purchasing RPCs raise plain-English business messages (they are written to
 * be shown). Anything that looks like a raw PostgreSQL / driver error is NEVER
 * shown: it is mapped to a friendly message when the cause is known, otherwise
 * replaced by `fallback`. The raw error always goes to the diagnostics log.
 */
const KNOWN_DB_ERRORS: [RegExp, string][] = [
  [
    /numeric field overflow|out of range/i,
    "One of the amounts or quantities is too large.",
  ],
  [
    /invalid input syntax|invalid input value|malformed/i,
    "One of the values is not valid. Check the numbers and dates and try again.",
  ],
  [
    /duplicate key|unique constraint|already exists/i,
    "That record already exists.",
  ],
  [
    /foreign key|violates foreign/i,
    "This item is linked to other records and cannot be changed this way.",
  ],
  [
    /violates check constraint/i,
    "One of the values is outside the allowed range.",
  ],
  [
    /row-level security|permission denied|not authorized/i,
    "You do not have permission to do that.",
  ],
  [
    /jwt|session|not authenticated|unauthenticated/i,
    "Your session has expired. Please sign in again.",
  ],
  [
    /deadlock|could not serialize|lock timeout|canceling statement/i,
    "The system was busy. Please try again.",
  ],
];
const RAW_DB_SHAPE =
  /violates|constraint|syntax|relation "|column "|function public\.|pg_|sqlstate|ERROR:|SELECT |INSERT |UPDATE |DELETE |jsonb|plpgsql|schema "|type [a-z_]+.*does not exist/i;

export function purchasingError(err: unknown, fallback: string): string {
  const raw =
    err && typeof err === "object" && "message" in err
      ? String((err as { message: unknown }).message)
      : "";
  if (!raw) return fallback;
  if (/failed to fetch|network|fetch failed|offline/i.test(raw)) {
    return "You appear to be offline. Suppliers, purchases and payments need an internet connection.";
  }
  for (const [re, msg] of KNOWN_DB_ERRORS) {
    if (re.test(raw)) {
      reportPurchasingError(err);
      return msg;
    }
  }
  if (RAW_DB_SHAPE.test(raw)) {
    reportPurchasingError(err);
    return fallback;
  }
  return raw;
}

/** Diagnostics only (Sentry in production, console in development). Never shown to users. */
function reportPurchasingError(err: unknown) {
  try {
    if (process.env.NODE_ENV !== "production")
      console.error("[purchasing]", err);
    void import("@sentry/nextjs")
      .then((Sentry) =>
        Sentry.captureException(err, { tags: { area: "purchasing" } }),
      )
      .catch(() => undefined);
  } catch {
    /* logging must never break the UI */
  }
}

export async function rpc<T>(
  fn: string,
  args: Record<string, unknown>,
): Promise<T> {
  const { data, error } = await db().rpc(fn, args);
  if (error) throw error;
  return data as T;
}

// ─── Keys ─────────────────────────────────────────────────────────────────────

export const purchasingKeys = {
  suppliers: (s: string) => ["suppliers", s] as const,
  summaries: (s: string) => ["supplier-summaries", s] as const,
  purchases: (s: string) => ["purchases", s] as const,
  purchase: (s: string, id: string) => ["purchases", s, id] as const,
  payments: (s: string, supplierId: string) =>
    ["supplier-payments", s, supplierId] as const,
  opening: (s: string, supplierId: string) =>
    ["supplier-opening", s, supplierId] as const,
};

// ─── Queries ──────────────────────────────────────────────────────────────────

export function useSuppliers(shopId: string | null) {
  return useQuery({
    queryKey: shopId ? purchasingKeys.suppliers(shopId) : ["suppliers-off"],
    enabled: !!shopId,
    queryFn: async (): Promise<Supplier[]> => {
      const { data, error } = await db()
        .from("suppliers")
        .select("*")
        .eq("shop_id", shopId!)
        .order("name");
      if (error) throw error;
      return (data ?? []) as Supplier[];
    },
  });
}

export function useSupplierSummaries(shopId: string | null) {
  return useQuery({
    queryKey: shopId ? purchasingKeys.summaries(shopId) : ["summaries-off"],
    enabled: !!shopId,
    queryFn: async (): Promise<Record<string, SupplierSummary>> => {
      const rows = await rpc<SupplierSummary[]>("get_supplier_summaries", {
        p_shop_id: shopId,
      });
      const out: Record<string, SupplierSummary> = {};
      for (const r of rows ?? []) {
        out[r.supplier_id] = {
          supplier_id: r.supplier_id,
          total_purchases: num(r.total_purchases),
          total_payments: num(r.total_payments),
          outstanding: num(r.outstanding),
          unpriced_lines: num(r.unpriced_lines),
        };
      }
      return out;
    },
  });
}

export function usePurchases(shopId: string | null) {
  return useQuery({
    queryKey: shopId ? purchasingKeys.purchases(shopId) : ["purchases-off"],
    enabled: !!shopId,
    queryFn: async (): Promise<Purchase[]> => {
      const { data, error } = await db()
        .from("purchase_orders")
        .select("*")
        .eq("shop_id", shopId!)
        .order("created_at", { ascending: false })
        .limit(500);
      if (error) throw error;
      return ((data ?? []) as Purchase[]).map((p) => ({
        ...p,
        subtotal: num(p.subtotal),
        discount: num(p.discount),
        tax: num(p.tax),
        other_charges: num(p.other_charges),
        grand_total: num(p.grand_total),
      }));
    },
  });
}

export function usePurchaseDetail(shopId: string | null, id: string | null) {
  return useQuery({
    queryKey:
      shopId && id ? purchasingKeys.purchase(shopId, id) : ["purchase-off"],
    enabled: !!shopId && !!id,
    queryFn: async (): Promise<{
      purchase: Purchase;
      items: PurchaseItem[];
      payments: SupplierPayment[];
    }> => {
      const [po, items, pays] = await Promise.all([
        db()
          .from("purchase_orders")
          .select("*")
          .eq("id", id!)
          .eq("shop_id", shopId!),
        db().from("po_items").select("*").eq("po_id", id!).order("id"),
        db()
          .from("supplier_payments")
          .select("*")
          .eq("purchase_id", id!)
          .order("paid_on", { ascending: false }),
      ]);
      if (po.error) throw po.error;
      if (items.error) throw items.error;
      if (pays.error) throw pays.error;
      const purchase = ((po.data ?? []) as Purchase[])[0];
      if (!purchase) throw new Error("Purchase not found");
      return {
        purchase: {
          ...purchase,
          subtotal: num(purchase.subtotal),
          discount: num(purchase.discount),
          tax: num(purchase.tax),
          other_charges: num(purchase.other_charges),
          grand_total: num(purchase.grand_total),
        },
        items: ((items.data ?? []) as PurchaseItem[]).map((i) => ({
          ...i,
          unit_cost:
            i.unit_cost === null || i.unit_cost === undefined
              ? null
              : num(i.unit_cost),
          discount: num(i.discount),
        })),
        payments: ((pays.data ?? []) as SupplierPayment[]).map((p) => ({
          ...p,
          amount: num(p.amount),
        })),
      };
    },
  });
}

export function useSupplierPayments(
  shopId: string | null,
  supplierId: string | null,
) {
  return useQuery({
    queryKey:
      shopId && supplierId
        ? purchasingKeys.payments(shopId, supplierId)
        : ["payments-off"],
    enabled: !!shopId && !!supplierId,
    queryFn: async (): Promise<SupplierPayment[]> => {
      const { data, error } = await db()
        .from("supplier_payments")
        .select("*")
        .eq("supplier_id", supplierId!)
        .order("paid_on", { ascending: false })
        .limit(500);
      if (error) throw error;
      return ((data ?? []) as SupplierPayment[]).map((p) => ({
        ...p,
        amount: num(p.amount),
      }));
    },
  });
}

/**
 * What we last paid THIS supplier for each product / size, keyed `${productId}|${variantId}`.
 * Used to pre-fill the unit cost on a new purchase line. Owner-only table (RLS).
 */
export function useSupplierLastCosts(
  shopId: string | null,
  supplierId: string | null,
) {
  return useQuery({
    queryKey:
      shopId && supplierId
        ? (["supplier-last-costs", shopId, supplierId] as const)
        : ["last-costs-off"],
    enabled: !!shopId && !!supplierId,
    queryFn: async (): Promise<Record<string, number>> => {
      const { data, error } = await db()
        .from("supplier_products")
        .select("product_id, variant_id, last_cost")
        .eq("supplier_id", supplierId!);
      if (error) throw error;
      const out: Record<string, number> = {};
      for (const r of (data ?? []) as Array<{
        product_id: string;
        variant_id: string | null;
        last_cost: number | string | null;
      }>) {
        if (r.last_cost === null || r.last_cost === undefined) continue;
        out[`${r.product_id}|${r.variant_id ?? ""}`] = num(r.last_cost);
      }
      return out;
    },
  });
}

export function useSupplierOpeningBalances(
  shopId: string | null,
  supplierId: string | null,
) {
  return useQuery({
    queryKey:
      shopId && supplierId
        ? purchasingKeys.opening(shopId, supplierId)
        : ["opening-off"],
    enabled: !!shopId && !!supplierId,
    queryFn: async (): Promise<SupplierOpeningBalance[]> => {
      const { data, error } = await db()
        .from("supplier_opening_balances")
        .select("*")
        .eq("supplier_id", supplierId!)
        .order("as_of", { ascending: false })
        .limit(200);
      if (error) throw error;
      return ((data ?? []) as SupplierOpeningBalance[]).map((e) => ({
        ...e,
        amount: num(e.amount),
      }));
    },
  });
}

// ─── Mutations ────────────────────────────────────────────────────────────────

export interface SupplierProductRow {
  product_id: string | null;
  variant_id: string | null;
  product_name: string;
  size: string | null;
  sku: string | null;
  /** Units that actually arrived. */
  qty_received: number;
  /** What those units cost, net of discounts. */
  spent: number;
  /** Units still expected (ordered / partly received). */
  on_order: number;
  /** Purchases that brought at least one unit. */
  orders: number;
  last_unit_cost: number | null;
  last_bought: string | null;
  /** Received units saved without a cost (they add nothing to `spent`). */
  cost_unknown_qty: number;
}

/** Everything bought from one supplier, one row per product / size. Owner-only RPC. */
export function useSupplierProducts(
  shopId: string | null,
  supplierId: string | null,
) {
  return useQuery({
    queryKey:
      shopId && supplierId
        ? (["supplier-products", shopId, supplierId] as const)
        : ["supplier-products-off"],
    enabled: !!shopId && !!supplierId,
    queryFn: async (): Promise<SupplierProductRow[]> => {
      const rows = await rpc<Array<Record<string, unknown>>>(
        "get_supplier_product_summary",
        {
          p_shop_id: shopId,
          p_supplier_id: supplierId,
        },
      );
      return (rows ?? []).map((r) => ({
        product_id: (r.product_id as string | null) ?? null,
        variant_id: (r.variant_id as string | null) ?? null,
        product_name: String(r.product_name ?? ""),
        size: (r.size as string | null) ?? null,
        sku: (r.sku as string | null) ?? null,
        qty_received: num(r.qty_received),
        spent: num(r.spent),
        on_order: num(r.on_order),
        orders: num(r.orders),
        last_unit_cost:
          r.last_unit_cost === null || r.last_unit_cost === undefined
            ? null
            : num(r.last_unit_cost),
        last_bought: (r.last_bought as string | null) ?? null,
        cost_unknown_qty: num(r.cost_unknown_qty),
      }));
    },
  });
}

export function useInvalidatePurchasing(shopId: string | null) {
  const qc = useQueryClient();
  return () => {
    if (!shopId) return;
    for (const key of [
      ["suppliers", shopId],
      ["supplier-summaries", shopId],
      ["purchases", shopId],
      ["supplier-payments", shopId],
      ["supplier-opening", shopId],
      ["supplier-last-costs", shopId],
      ["supplier-products", shopId],
      ["products", shopId],
      ["inventory-levels", shopId],
      ["variants"],
      ["restock-context", shopId],
    ]) {
      qc.invalidateQueries({ queryKey: key });
    }
  };
}

export function useSaveSupplier(shopId: string | null) {
  const invalidate = useInvalidatePurchasing(shopId);
  return useMutation({
    mutationFn: (s: Partial<Supplier> & { name: string }) =>
      rpc<string>("save_supplier", { p_supplier: { ...s, shop_id: shopId } }),
    onSuccess: invalidate,
  });
}

export interface OpeningBalanceInput {
  /** Client-generated: a retry after a dropped connection is a no-op, not a second debt. */
  id: string;
  supplier_id: string;
  amount: number;
  as_of?: string;
  note?: string;
}

export function useAddOpeningBalance(shopId: string | null) {
  const invalidate = useInvalidatePurchasing(shopId);
  return useMutation({
    mutationFn: (e: OpeningBalanceInput) =>
      rpc<string>("add_supplier_opening_balance", {
        p_entry: { ...e, shop_id: shopId },
      }),
    onSuccess: invalidate,
  });
}

export function useVoidOpeningBalance(shopId: string | null) {
  const invalidate = useInvalidatePurchasing(shopId);
  return useMutation({
    mutationFn: ({ entryId, reason }: { entryId: string; reason?: string }) =>
      rpc<void>("void_supplier_opening_balance", {
        p_shop_id: shopId,
        p_entry_id: entryId,
        p_reason: reason ?? null,
      }),
    onSuccess: invalidate,
  });
}

/**
 * Saves a purchase AND receives all of it in one server transaction (stock + cost + supplier
 * balance), for "I just bought it" on a new product. Ids are client-generated, so a retry is a no-op.
 */
export function useRecordReceivedPurchase(shopId: string | null) {
  const invalidate = useInvalidatePurchasing(shopId);
  return useMutation({
    mutationFn: ({
      purchase,
      items,
      receiptId,
    }: {
      purchase: Omit<PurchaseInput, "status">;
      items: PurchaseItemInput[];
      receiptId: string;
    }) =>
      rpc<string>("record_received_purchase", {
        p_purchase: { ...purchase, shop_id: shopId },
        p_items: items,
        p_receipt_id: receiptId,
      }),
    onSuccess: invalidate,
  });
}

export function useDeleteSupplier(shopId: string | null) {
  const invalidate = useInvalidatePurchasing(shopId);
  return useMutation({
    mutationFn: (supplierId: string) =>
      rpc<void>("delete_supplier", {
        p_shop_id: shopId,
        p_supplier_id: supplierId,
      }),
    onSuccess: invalidate,
  });
}

export function useSavePurchase(shopId: string | null) {
  const invalidate = useInvalidatePurchasing(shopId);
  return useMutation({
    mutationFn: ({
      purchase,
      items,
    }: {
      purchase: PurchaseInput;
      items: PurchaseItemInput[];
    }) =>
      rpc<string>("save_purchase", {
        p_purchase: { ...purchase, shop_id: shopId },
        p_items: items,
      }),
    onSuccess: invalidate,
  });
}

export function useSetPurchaseStatus(shopId: string | null) {
  const invalidate = useInvalidatePurchasing(shopId);
  return useMutation({
    mutationFn: ({
      purchaseId,
      status,
    }: {
      purchaseId: string;
      status: "ordered" | "cancelled";
    }) =>
      rpc<void>("set_purchase_status", {
        p_shop_id: shopId,
        p_purchase_id: purchaseId,
        p_status: status,
      }),
    onSuccess: invalidate,
  });
}

export function useReceivePurchase(shopId: string | null) {
  const invalidate = useInvalidatePurchasing(shopId);
  return useMutation({
    // receiptId is generated once per attempt by the caller and reused on retry.
    mutationFn: ({
      purchaseId,
      receiptId,
      lines,
    }: {
      purchaseId: string;
      receiptId: string;
      lines: { item_id: string; quantity: number }[];
    }) =>
      rpc<string>("receive_purchase", {
        p_shop_id: shopId,
        p_purchase_id: purchaseId,
        p_receipt_id: receiptId,
        p_lines: lines,
      }),
    onSuccess: invalidate,
  });
}

export function useRecordSupplierPayment(shopId: string | null) {
  const invalidate = useInvalidatePurchasing(shopId);
  return useMutation({
    mutationFn: (p: {
      id: string;
      supplier_id: string;
      purchase_id?: string | null;
      amount: number;
      paid_on: string;
      method: string;
      reference?: string;
      notes?: string;
    }) =>
      rpc<string>("record_supplier_payment", {
        p_payment: { ...p, shop_id: shopId },
      }),
    onSuccess: invalidate,
  });
}
