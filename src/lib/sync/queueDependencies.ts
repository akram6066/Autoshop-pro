/**
 * Which local rows unsynced queue entries depend on. Pure (no Dexie, store or
 * network imports). Used by the sign-out clear and the 90-day TTL prune
 * (lib/db/retention.ts) so neither can delete a row that retained work needs
 * for display, rollback or pending-stock reconstruction. The server only
 * needs the payloads, which are self-contained.
 */
import type { SyncCommand, SyncStatus } from "@/types/app";
import { isQuarantinedEntry } from "./quarantineMarkers";

type Obj = Record<string, unknown>;
const asObj = (v: unknown): Obj | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null;

/** Statuses kept on sign-out and by the prune (everything except "synced"). */
export const RETAINED_STATUSES: ReadonlySet<SyncStatus> = new Set<SyncStatus>([
  "pending",
  "failed",
  "quarantined",
]);

export interface QueueDependencies {
  /**
   * Every string value found anywhere in a retained payload (deep scan).
   * A local row whose id is in this set is kept, whatever its table. This
   * covers payload shapes the per-command sets below do not model: pre-V4
   * legacy entries carry the raw row ({ id, ... }) for any table, including
   * purchase_orders / po_items, under RECORD_SALE / MANAGE_* / LEGACY_*.
   */
  referenced: Set<string>;
  sales: Set<string>;
  customer_payments: Set<string>;
  customer_returns: Set<string>;
  customers: Set<string>;
  products: Set<string>;
  product_variants: Set<string>;
  stock_movements: Set<string>;
  inventory_movements: Set<string>;
  stock_transfers: Set<string>;
}

function emptyDeps(): QueueDependencies {
  return {
    referenced: new Set(),
    sales: new Set(),
    customer_payments: new Set(),
    customer_returns: new Set(),
    customers: new Set(),
    products: new Set(),
    product_variants: new Set(),
    stock_movements: new Set(),
    inventory_movements: new Set(),
    stock_transfers: new Set(),
  };
}

const addId = (set: Set<string>, v: unknown) => {
  if (typeof v === "string" && v) set.add(v);
};

/** Collect every non-empty string value nested anywhere in `v`. */
function collectStrings(v: unknown, out: Set<string>, depth = 0): void {
  if (depth > 12 || v == null) return;
  if (typeof v === "string") {
    if (v) out.add(v);
  } else if (Array.isArray(v)) {
    for (const x of v) collectStrings(x, out, depth + 1);
  } else if (typeof v === "object") {
    for (const x of Object.values(v as Obj)) collectStrings(x, out, depth + 1);
  }
}

/** Typed relations for one entry, by the payload shape its command uses. */
function addTypedDependencies(
  deps: QueueDependencies,
  command: SyncCommand["command"],
  p: Obj,
): void {
  switch (command) {
    case "RECORD_SALE": {
      const sale = asObj(p.sale);
      addId(deps.sales, sale?.id);
      addId(deps.customers, sale?.customer_id);
      for (const it of Array.isArray(p.items) ? p.items : []) {
        const item = asObj(it);
        addId(deps.products, item?.product_id);
        addId(deps.product_variants, item?.variant_id);
      }
      break;
    }
    case "RECORD_CUSTOMER_PAYMENT": {
      const payment = asObj(p.payment);
      addId(deps.customer_payments, payment?.id);
      addId(deps.customers, payment?.customer_id);
      break;
    }
    case "PROCESS_CUSTOMER_RETURN": {
      const ret = asObj(p.return) ?? p;
      addId(deps.customer_returns, ret.id);
      addId(deps.customers, ret.customer_id);
      addId(deps.products, ret.product_id);
      addId(deps.product_variants, ret.variant_id);
      addId(deps.sales, ret.sale_id);
      break;
    }
    case "TRANSFER_STOCK": {
      const t = asObj(p.transfer);
      addId(deps.stock_transfers, t?.transferId);
      addId(deps.products, t?.sourceProductId);
      addId(deps.product_variants, t?.variantId);
      break;
    }
    case "RECORD_STOCK_MOVEMENT":
    case "RECORD_INVENTORY_MOVEMENT": {
      const m = asObj(p.movement);
      addId(deps.stock_movements, m?.id);
      addId(deps.inventory_movements, m?.id);
      addId(deps.products, m?.product_id);
      addId(deps.product_variants, m?.variant_id);
      break;
    }
    case "MANAGE_PRODUCT": {
      addId(deps.products, asObj(p.product)?.id);
      break;
    }
    case "MANAGE_CUSTOMER": {
      addId(deps.customers, asObj(p.customer)?.id);
      break;
    }
    case "CREATE_VARIANTS": {
      addId(deps.products, p.productId);
      for (const v of Array.isArray(p.variants) ? p.variants : []) {
        addId(deps.product_variants, asObj(v)?.id);
      }
      break;
    }
    default:
      break;
  }
}

/**
 * Local rows that unsynced queue entries depend on: a deep scan of every
 * payload string (QueueDependencies.referenced) plus typed relations.
 */
export function collectQueueDependencies(
  entries: readonly SyncCommand[],
): QueueDependencies {
  const deps = emptyDeps();
  for (const e of entries) {
    if (e.status === "synced" && !isQuarantinedEntry(e)) continue;
    const p = asObj(e.payload) ?? {};
    collectStrings(p, deps.referenced);
    addTypedDependencies(deps, e.command, p);
  }
  return deps;
}
