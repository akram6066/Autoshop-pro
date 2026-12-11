"use client";

import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { createClient } from "@/lib/supabase/client";
import { isDefinitiveRefusal } from "@/lib/api/refusal";
import { enqueue } from "@/lib/sync/queue";
import {
  customerSchema,
  customerReturnSchema,
  paymentSchema,
  parseOrThrow,
} from "@/lib/validations/domain";
import type { Customer, CustomerReturnInput } from "@/types/app";
import type { Json } from "@/types/database";

// ─── Query Keys ───────────────────────────────────────────────────────────────

export const customerKeys = {
  all: (shopId: string) => ["customers", shopId] as const,
  detail: (shopId: string, id: string) => ["customers", shopId, id] as const,
  sales: (shopId: string, id: string) =>
    ["customer-sales", shopId, id] as const,
  payments: (shopId: string, id: string) =>
    ["customer-payments", shopId, id] as const,
  returns: (shopId: string, id: string) =>
    ["customer-returns", shopId, id] as const,
};

// ─── Queries ──────────────────────────────────────────────────────────────────

export function useCustomers(shopId: string | null) {
  const supabase = createClient();
  return useQuery({
    queryKey: shopId ? customerKeys.all(shopId) : ["customers-disabled"],
    queryFn: async (): Promise<Customer[]> => {
      try {
        if (!navigator.onLine) throw new Error("Offline");
        const { data, error } = await supabase
          .from("customers")
          .select("*")
          .eq("shop_id", shopId!)
          .order("balance", { ascending: true });
        if (error) throw error;

        // Background seed
        import("@/lib/db/instance").then((m) =>
          m.seedCustomers(shopId!, data as Customer[]).catch(console.warn),
        );
        return data as Customer[];
      } catch {
        const { getDb, seedCustomers } = await import("@/lib/db/instance");
        // Read local customers and apply any pending offline commands
        const local = await getDb()
          .customers.where("shop_id")
          .equals(shopId!)
          .toArray();
        const adjusted = await seedCustomers(shopId!, local);
        return adjusted.sort((a, b) => a.balance - b.balance);
      }
    },
    enabled: !!shopId,
    staleTime: 1000 * 30,
  });
}

export function useCustomer(shopId: string | null, customerId: string) {
  const supabase = createClient();
  return useQuery({
    queryKey: shopId
      ? customerKeys.detail(shopId, customerId)
      : ["customer-disabled"],
    queryFn: async (): Promise<Customer> => {
      try {
        if (!navigator.onLine) throw new Error("Offline");
        const { data, error } = await supabase
          .from("customers")
          .select("*")
          .eq("id", customerId)
          .eq("shop_id", shopId!)
          .single();
        if (error) throw error;

        // Background seed
        import("@/lib/db/instance").then(async (m) => {
          const local = await m
            .getDb()
            .customers.where("shop_id")
            .equals(shopId!)
            .toArray();
          const existingIdx = local.findIndex((c) => c.id === data.id);
          if (existingIdx >= 0) local[existingIdx] = data as Customer;
          else local.push(data as Customer);
          m.seedCustomers(shopId!, local).catch(console.warn);
        });

        return data as Customer;
      } catch {
        const { getDb, seedCustomers } = await import("@/lib/db/instance");
        const local = await getDb()
          .customers.where("shop_id")
          .equals(shopId!)
          .toArray();
        const adjusted = await seedCustomers(shopId!, local);
        const match = adjusted.find((c) => c.id === customerId);
        if (!match) throw new Error("Customer not found offline");
        return match;
      }
    },
    enabled: !!shopId && !!customerId,
  });
}

interface CustomerSaleRow {
  id: string;
  total_amount: number;
  amount_paid: number;
  payment_method: string;
  created_at: string;
  status?: string | null;
}

export function useCustomerSales(shopId: string | null, customerId: string) {
  const supabase = createClient();
  return useQuery({
    queryKey: shopId
      ? customerKeys.sales(shopId, customerId)
      : ["customer-sales-disabled"],
    queryFn: async (): Promise<CustomerSaleRow[]> => {
      const { data, error } = await supabase
        .from("sales")
        .select(
          "id, total_amount, amount_paid, payment_method, created_at, status",
        )
        .eq("customer_id", customerId)
        .eq("shop_id", shopId!)
        .order("created_at", { ascending: false })
        .limit(50);
      if (error) throw error;
      return (data ?? []) as CustomerSaleRow[];
    },
    enabled: !!shopId && !!customerId,
  });
}

interface CustomerPaymentRow {
  id: string;
  amount: number;
  note: string | null;
  created_at: string;
}

export function useCustomerPayments(shopId: string | null, customerId: string) {
  const supabase = createClient();
  return useQuery({
    queryKey: shopId
      ? customerKeys.payments(shopId, customerId)
      : ["customer-payments-disabled"],
    queryFn: async (): Promise<CustomerPaymentRow[]> => {
      const { data, error } = await supabase
        .from("customer_payments")
        .select("id, amount, note, created_at")
        .eq("customer_id", customerId)
        .eq("shop_id", shopId!)
        .order("created_at", { ascending: false })
        .limit(50);
      if (error) throw error;
      return (data ?? []) as CustomerPaymentRow[];
    },
    enabled: !!shopId && !!customerId,
  });
}

export interface CustomerReturnRow {
  id: string;
  shop_id: string;
  customer_id: string | null;
  sale_id: string | null;
  sale_item_id: string | null;
  /** NULL once the product has been hard-deleted (history is kept). */
  product_id: string | null;
  variant_id: string | null;
  room_id: string | null;
  quantity: number;
  unit_price: number;
  refund_amount: number;
  refund_method: string;
  reason: string | null;
  created_at: string;
  product_name: string;
  sku: string | null;
  variant_size: string | null;
  room_name: string | null;
}

export function useCustomerReturns(shopId: string | null, customerId: string) {
  const supabase = createClient();
  return useQuery({
    queryKey: shopId
      ? customerKeys.returns(shopId, customerId)
      : ["customer-returns-disabled"],
    queryFn: async (): Promise<CustomerReturnRow[]> => {
      const { data, error } = await supabase
        .from("customer_returns")
        .select(
          `id, shop_id, customer_id, sale_id, sale_item_id, product_id, variant_id, room_id, quantity, unit_price, refund_amount, refund_method, reason, created_at, products(name, sku), product_variants(size), rooms(name)`,
        )
        .eq("customer_id", customerId)
        .eq("shop_id", shopId!)
        .order("created_at", { ascending: false })
        .limit(50);
      if (error) throw error;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (data ?? []).map((row: any) => ({
        id: row.id,
        shop_id: row.shop_id,
        customer_id: row.customer_id,
        sale_id: row.sale_id,
        sale_item_id: row.sale_item_id,
        product_id: row.product_id,
        variant_id: row.variant_id,
        room_id: row.room_id,
        quantity: row.quantity,
        unit_price: Number(row.unit_price),
        refund_amount: Number(row.refund_amount),
        refund_method: row.refund_method,
        reason: row.reason,
        created_at: row.created_at,
        product_name: row.products?.name ?? "Product",
        sku: row.products?.sku ?? null,
        variant_size: row.product_variants?.size ?? null,
        room_name: row.rooms?.name ?? null,
      }));
    },
    enabled: !!shopId && !!customerId,
  });
}

/** One return recorded against a sale (the sale lines themselves never change). */
export interface SaleReturnRow {
  id: string;
  sale_item_id: string | null;
  quantity: number;
  refund_amount: number;
  refund_method: string;
  reason: string | null;
  created_at: string;
}

export function useSaleReturns(saleId: string | null, enabled = true) {
  const supabase = createClient();
  return useQuery({
    queryKey: ["sale-returns", saleId],
    queryFn: async (): Promise<SaleReturnRow[]> => {
      const { data, error } = await supabase
        .from("customer_returns")
        .select(
          "id, sale_item_id, quantity, refund_amount, refund_method, reason, created_at",
        )
        .eq("sale_id", saleId!)
        .order("created_at", { ascending: true });
      if (error) throw error;
      return (data ?? []).map((r) => ({
        ...r,
        refund_amount: Number(r.refund_amount),
      })) as SaleReturnRow[];
    },
    enabled: !!saleId && enabled,
    staleTime: 1000 * 30,
  });
}

export interface SaleItemForReturn {
  id: string;
  sale_id: string;
  product_id: string;
  variant_id: string | null;
  quantity: number;
  unit_price: number;
  product_name: string;
  sku: string | null;
  size: string | null;
  room_id: string | null;
  already_returned_qty: number;
}

export function useSaleItemsForReturn(saleId: string | null) {
  const supabase = createClient();
  return useQuery({
    queryKey: saleId
      ? ["sale-items-for-return", saleId]
      : ["sale-items-for-return-disabled"],
    queryFn: async (): Promise<SaleItemForReturn[]> => {
      const [itemsRes, returnsRes] = await Promise.all([
        supabase
          .from("sale_items")
          .select(
            `id, sale_id, product_id, variant_id, quantity, unit_price, products(id, name, sku, room_id), product_variants(id, size, sku)`,
          )
          .eq("sale_id", saleId!),
        supabase
          .from("customer_returns")
          .select("sale_item_id, quantity")
          .eq("sale_id", saleId!),
      ]);

      if (itemsRes.error) throw itemsRes.error;

      const returnedByItem = new Map<string, number>();
      if (returnsRes.data) {
        for (const ret of returnsRes.data) {
          if (ret.sale_item_id) {
            returnedByItem.set(
              ret.sale_item_id,
              (returnedByItem.get(ret.sale_item_id) ?? 0) + ret.quantity,
            );
          }
        }
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (itemsRes.data ?? []).map((item: any) => ({
        id: item.id,
        sale_id: item.sale_id,
        product_id: item.product_id,
        variant_id: item.variant_id,
        quantity: item.quantity,
        unit_price: Number(item.unit_price),
        product_name: item.products?.name ?? "Product",
        sku: item.product_variants?.sku || item.products?.sku || null,
        size: item.product_variants?.size || null,
        room_id: item.products?.room_id || null,
        already_returned_qty: returnedByItem.get(item.id) ?? 0,
      }));
    },
    enabled: !!saleId,
  });
}

// ─── Mutations ────────────────────────────────────────────────────────────────

export function useCreateCustomer() {
  const qc = useQueryClient();
  const supabase = createClient();

  return useMutation({
    mutationFn: async ({
      shopId,
      name,
      phone,
    }: {
      shopId: string;
      name: string;
      phone?: string;
    }): Promise<Customer> => {
      const validated = parseOrThrow(customerSchema, { name, phone });
      const payload: Customer = {
        id: crypto.randomUUID(),
        shop_id: shopId,
        name: validated.name,
        phone: validated.phone ?? null,
        balance: 0,
        created_at: new Date().toISOString(),
      };

      const { error } = await supabase.rpc("manage_customer", {
        p_op: "INSERT",
        p_customer: payload as unknown as Json,
      });

      if (error) {
        await enqueue(shopId, "MANAGE_CUSTOMER", {
          op: "INSERT",
          customer: payload as unknown as Record<string, unknown>,
        });
      }

      const { getDb } = await import("@/lib/db/instance");
      await getDb().customers.put(payload);

      return payload;
    },
    onSuccess: (_, { shopId }) => {
      qc.invalidateQueries({ queryKey: customerKeys.all(shopId) });
    },
  });
}

export function useUpdateCustomer() {
  const qc = useQueryClient();
  const supabase = createClient();

  return useMutation({
    mutationFn: async ({
      shopId,
      customerId,
      changes,
    }: {
      shopId: string;
      customerId: string;
      changes: { name?: string; phone?: string | null };
    }) => {
      const validated = parseOrThrow(customerSchema.partial(), changes);
      const payload = { id: customerId, shop_id: shopId, ...validated };
      const { error } = await supabase.rpc("manage_customer", {
        p_op: "UPDATE",
        p_customer: payload as unknown as Json,
      });

      if (error) {
        await enqueue(shopId, "MANAGE_CUSTOMER", {
          op: "UPDATE",
          customer: payload,
        });
      }

      const { getDb } = await import("@/lib/db/instance");
      const db = getDb();
      const existing = await db.customers.get(customerId);
      if (existing) {
        await db.customers.update(customerId, { ...existing, ...validated });
      }
    },
    onSuccess: (_, { shopId, customerId }) => {
      qc.invalidateQueries({ queryKey: customerKeys.all(shopId) });
      qc.invalidateQueries({
        queryKey: customerKeys.detail(shopId, customerId),
      });
    },
  });
}

export function useRecordCustomerPayment() {
  const qc = useQueryClient();
  const supabase = createClient();

  return useMutation({
    mutationFn: async ({
      shopId,
      customerId,
      userId,
      amount,
      note,
    }: {
      shopId: string;
      customerId: string;
      userId: string;
      amount: number;
      note?: string;
    }) => {
      const validated = parseOrThrow(paymentSchema, { amount, note });
      const payload = {
        id: crypto.randomUUID(),
        shop_id: shopId,
        customer_id: customerId,
        user_id: userId,
        amount: validated.amount,
        note: validated.note ?? null,
        created_at: new Date().toISOString(),
      };

      // The payment id above is the only idempotency guard: a retry (queued or
      // replayed) carries the SAME id, so credit is never added twice. Only a
      // DEFINITIVE refusal by the database (invalid amount, wrong shop, ...) is
      // final and shown. Anything ambiguous (offline, network error, gateway
      // 502/503/504, timeout, connection loss) may have been applied: it is
      // queued with this same id, and the server answers the retry idempotently.
      let rpcError: unknown = null;
      let definitive = false;
      try {
        const { error } = await supabase.rpc("record_customer_payment", {
          p_payment: payload as unknown as Json,
        });
        if (error) {
          rpcError = error;
          definitive =
            !(typeof navigator !== "undefined" && !navigator.onLine) &&
            isDefinitiveRefusal(error);
        }
      } catch (err) {
        rpcError = err || new Error("Failed to connect to Supabase");
        definitive = false;
      }

      if (rpcError) {
        if (definitive) throw rpcError;
        await enqueue(shopId, "RECORD_CUSTOMER_PAYMENT", { payment: payload });
      }

      const { getDb } = await import("@/lib/db/instance");
      const db = getDb();
      await db.customer_payments.put(payload);

      const existing = await db.customers.get(customerId);
      if (existing) {
        // Same ledger as the server: balance + payment (debt is negative, so a
        // payment moves it up; anything above zero is the customer's credit).
        await db.customers.update(customerId, {
          balance: existing.balance + amount,
        });
      }
    },
    onSuccess: (_, { shopId, customerId }) => {
      qc.invalidateQueries({ queryKey: customerKeys.all(shopId) });
      qc.invalidateQueries({
        queryKey: customerKeys.detail(shopId, customerId),
      });
      qc.invalidateQueries({
        queryKey: customerKeys.payments(shopId, customerId),
      });
    },
  });
}

export function useProcessCustomerReturn() {
  const qc = useQueryClient();
  const supabase = createClient();

  return useMutation({
    mutationFn: async (input: CustomerReturnInput) => {
      const validated = parseOrThrow(customerReturnSchema, {
        product_id: input.product_id,
        variant_id: input.variant_id ?? null,
        room_id: input.room_id ?? null,
        quantity: input.quantity,
        unit_price: input.unit_price,
        refund_amount: input.refund_amount ?? input.quantity * input.unit_price,
        refund_method: input.refund_method ?? "credit",
        reason: input.reason ?? null,
        sale_id: input.sale_id,
        sale_item_id: input.sale_item_id,
        customer_id: input.customer_id ?? null,
      });

      const returnId = input.id ?? crypto.randomUUID();
      const payload = {
        id: returnId,
        shop_id: input.shop_id,
        ...validated,
        device_id: typeof navigator !== "undefined" ? "web-client" : "server",
      };

      // Queue only when the server could not be reached. A server rejection
      // (over-return, voided sale, wrong shop, ...) is final: surface it and
      // leave local stock / credit untouched — same policy as useRecordSale.
      let rpcError: unknown = null;
      let isNetworkError = false;
      try {
        const { error } = await supabase.rpc("process_customer_return", {
          p_return: payload as unknown as Json,
        });
        if (error) {
          rpcError = error;
          isNetworkError =
            (typeof navigator !== "undefined" && !navigator.onLine) ||
            /failed to fetch|networkerror|network request failed|load failed/i.test(
              error.message || "",
            );
        }
      } catch (err) {
        rpcError = err || new Error("Failed to connect to Supabase");
        isNetworkError = true;
      }

      if (rpcError) {
        if (!isNetworkError) throw rpcError;
        await enqueue(input.shop_id, "PROCESS_CUSTOMER_RETURN", {
          return: payload,
        });
      }

      // Local state update (Dexie)
      const { getDb } = await import("@/lib/db/instance");
      const db = getDb();

      if (
        input.customer_id &&
        payload.refund_method === "credit" &&
        payload.refund_amount
      ) {
        const customer = await db.customers.get(input.customer_id);
        if (customer) {
          await db.customers.update(input.customer_id, {
            balance: customer.balance + payload.refund_amount,
          });
        }
      }

      const prod = await db.products.get(input.product_id);
      if (prod) {
        await db.products.update(input.product_id, {
          quantity: prod.quantity + payload.quantity,
        });
      }

      if (input.variant_id) {
        const variant = await db.product_variants.get(input.variant_id);
        if (variant) {
          await db.product_variants.update(input.variant_id, {
            quantity: variant.quantity + payload.quantity,
          });
        }
      }

      return returnId;
    },
    onSuccess: (_, input) => {
      qc.invalidateQueries({ queryKey: customerKeys.all(input.shop_id) });
      if (input.customer_id) {
        qc.invalidateQueries({
          queryKey: customerKeys.detail(input.shop_id, input.customer_id),
        });
        qc.invalidateQueries({
          queryKey: customerKeys.returns(input.shop_id, input.customer_id),
        });
        qc.invalidateQueries({
          queryKey: customerKeys.sales(input.shop_id, input.customer_id),
        });
      }
      if (input.sale_id) {
        qc.invalidateQueries({
          queryKey: ["sale-items-for-return", input.sale_id],
        });
        qc.invalidateQueries({
          queryKey: ["sale-items", input.sale_id],
        });
        qc.invalidateQueries({
          queryKey: ["sale-returns", input.sale_id],
        });
      }
      qc.invalidateQueries({ queryKey: ["inventory-levels"] });
      qc.invalidateQueries({ queryKey: ["products"] });
      qc.invalidateQueries({ queryKey: ["product-timeline"] });
      qc.invalidateQueries({ queryKey: ["sales"] });
      qc.invalidateQueries({ queryKey: ["stock-ledger", input.shop_id] });
    },
  });
}

export function useDeleteCustomer() {
  const qc = useQueryClient();
  const supabase = createClient();

  return useMutation({
    mutationFn: async ({
      shopId,
      customerId,
    }: {
      shopId: string;
      customerId: string;
    }) => {
      const payload = { id: customerId, shop_id: shopId };
      const { error } = await supabase.rpc("manage_customer", {
        p_op: "DELETE",
        p_customer: payload as unknown as Json,
      });

      if (error) {
        await enqueue(shopId, "MANAGE_CUSTOMER", {
          op: "DELETE",
          customer: payload,
        });
      }

      const { getDb } = await import("@/lib/db/instance");
      await getDb().customers.delete(customerId);
    },
    onSuccess: (_, { shopId }) => {
      qc.invalidateQueries({ queryKey: customerKeys.all(shopId) });
    },
  });
}

export type { CustomerSaleRow, CustomerPaymentRow };
