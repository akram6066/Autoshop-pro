/**
 * One handler per queued command type executed by POST /api/sync.
 *
 * A handler runs one Supabase call through `call` (which applies the
 * per-command timeout and flags transient database errors; MANAGE_PRODUCT may
 * replay it once without a staff price, each call classified on its own) and returns a
 * user-facing error message, or null on success. Every money / stock RPC is
 * idempotent on the ids / idempotency_key in the payload, so a replay of an
 * already-applied command is a no-op.
 *
 * (`_lib` is a Next.js private folder: never routed.)
 */
import { friendlyError } from "@/lib/api/errors";
import {
  isPriceRefusal,
  isVariantPriceRefusal,
  stripPriceFromManageProduct,
  stripPriceFromVariants,
} from "@/lib/products/pricePolicy";
import type { AuthedContext } from "@/lib/api/with-auth";
import {
  toTransferRpcArgs,
  transferStockPayloadSchema,
} from "@/lib/validations/transfers";
import type { Json } from "@/types/database";

type Supabase = AuthedContext["supabase"];

/** Runs one Supabase call with the per-command timeout. */
export type Call = <T>(thenable: PromiseLike<T>) => Promise<T>;

export interface HandlerInput {
  /** The command payload as sent by the client. */
  p: Record<string, unknown>;
  /** Queue entry id (the default idempotency key). */
  commandId: string;
  supabase: Supabase;
  call: Call;
}

/** Returns an error message, or null on success. */
type CommandHandler = (input: HandlerInput) => Promise<string | null>;

const HANDLERS: Record<string, CommandHandler> = {
  RECORD_SALE: async ({ p, supabase, call }) => {
    const { error } = await call(
      supabase.rpc("record_sale", {
        p_sale: p.sale as Json,
        p_items: p.items as Json,
      }),
    );
    return error ? friendlyError(error, "Sale could not be recorded") : null;
  },

  RECORD_CUSTOMER_PAYMENT: async ({ p, supabase, call }) => {
    const { error } = await call(
      supabase.rpc("record_customer_payment", {
        p_payment: p.payment as Json,
      }),
    );
    return error ? friendlyError(error, "Payment could not be recorded") : null;
  },

  RECORD_STOCK_MOVEMENT: async ({ p, supabase, call }) => {
    const { error } = await call(
      supabase.rpc("record_stock_movement", {
        p_movement: p.movement as Json,
      }),
    );
    return error
      ? friendlyError(error, "Stock movement could not be recorded")
      : null;
  },

  RECORD_INVENTORY_MOVEMENT: async ({ p, commandId, supabase, call }) => {
    const rawMovement = (p.movement || {}) as Record<string, unknown>;
    const movementWithKey = {
      ...rawMovement,
      idempotency_key:
        rawMovement.idempotency_key || p.idempotency_key || commandId,
    };
    const { error } = await call(
      supabase.rpc("record_inventory_movement", {
        p_movement: movementWithKey as unknown as Json,
      }),
    );
    return error
      ? friendlyError(error, "Inventory movement could not be recorded")
      : null;
  },

  MANAGE_PRODUCT: async ({ p, supabase, call }) => {
    const { error } = await call(
      supabase.rpc("manage_product", {
        p_op: p.op as string,
        p_product: p.product as Json,
      }),
    );
    if (!error) return null;

    // Entries queued before the price rule (or by an older client) can carry a
    // price a staff member may not set. manage_product refuses it with a fixed
    // 42501; retrying forever or failing the entry permanently would strand the
    // rest of the edit, so replay it ONCE without the price: an INSERT is
    // created at price 0 (the owner prices it later), an UPDATE keeps the
    // stored price. The price is never invented or applied.
    if (isPriceRefusal(error)) {
      const stripped = stripPriceFromManageProduct(
        p.op,
        (p.product ?? {}) as Record<string, unknown>,
      );
      if (stripped) {
        console.warn(
          "[sync] MANAGE_PRODUCT replayed without a staff-supplied price",
          { op: p.op },
        );
        const retry = await call(
          supabase.rpc("manage_product", {
            p_op: p.op as string,
            p_product: stripped as Json,
          }),
        );
        return retry.error
          ? friendlyError(retry.error, "Product operation failed")
          : null;
      }
    }
    return friendlyError(error, "Product operation failed");
  },

  MANAGE_CUSTOMER: async ({ p, supabase, call }) => {
    const { error } = await call(
      supabase.rpc("manage_customer", {
        p_op: p.op as string,
        p_customer: p.customer as Json,
      }),
    );
    return error ? friendlyError(error, "Customer operation failed") : null;
  },

  PROCESS_CUSTOMER_RETURN: async ({ p, supabase, call }) => {
    const { error } = await call(
      supabase.rpc("process_customer_return", {
        p_return: (p.return ?? p) as Json,
      }),
    );
    return error
      ? friendlyError(error, "Customer return could not be processed")
      : null;
  },

  CREATE_VARIANTS: async ({ p, supabase, call }) => {
    // One all-or-nothing database call (create_product_variants, SECURITY
    // DEFINER since 20261123120000: it checks that the caller is a member of
    // each product's shop itself, because authenticated can no longer write
    // product_variants directly): every variant is saved or none is. A
    // replay of an already applied batch (same ids under the same product) is
    // a no-op and never overwrites quantity / price that changed since; an id
    // owned by another product or shop raises "Sync conflict:", which the
    // client treats as a permanent, visible failure.
    const { error } = await call(
      supabase.rpc("create_product_variants", {
        p_variants: p.variants as Json,
      }),
    );
    if (!error) return null;

    // A batch queued by a non-owner before the price rule can carry a size
    // price that differs from its product's. create_product_variants refuses
    // the whole batch with a fixed 42501; replay it ONCE without any price so
    // each size takes the product's CURRENT price (never an invented or
    // client-supplied one). Every other error, including other 42501s and
    // transient failures, is reported as is.
    if (isVariantPriceRefusal(error)) {
      const stripped = stripPriceFromVariants(p.variants);
      if (stripped) {
        console.warn(
          "[sync] CREATE_VARIANTS replayed without a non-owner size price",
        );
        const retry = await call(
          supabase.rpc("create_product_variants", {
            p_variants: stripped as Json,
          }),
        );
        return retry.error
          ? friendlyError(retry.error, "Variants could not be saved")
          : null;
      }
    }
    return friendlyError(error, "Variants could not be saved");
  },

  TRANSFER_STOCK: async ({ p, supabase, call }) => {
    const parsed = transferStockPayloadSchema.safeParse(p);
    if (!parsed.success) return "Transfer payload is invalid";
    const { error } = await call(
      supabase.rpc("transfer_stock", toTransferRpcArgs(parsed.data.transfer)),
    );
    return error ? friendlyError(error, "Stock transfer failed") : null;
  },
};

/** The handler for a command type, or undefined if it is not supported. */
export function handlerFor(command: string): CommandHandler | undefined {
  // Own keys only: "toString" etc. must be "Unknown command", not a prototype method.
  return Object.prototype.hasOwnProperty.call(HANDLERS, command)
    ? HANDLERS[command]
    : undefined;
}
