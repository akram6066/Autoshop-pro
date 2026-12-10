import Dexie, { type Table } from "dexie";
import type {
  Product,
  ProductVariant,
  Room,
  Shop,
  Sale,
  SaleItem,
  StockMovement,
  SyncCommand,
  PurchaseOrder,
  POItem,
  Customer,
  CustomerPayment,
  CustomerReturn,
  InventoryLevel,
  StockTransfer,
  InventoryMovement,
} from "@/types/app";
import { classifyLegacyQueue } from "@/lib/sync/legacyOwnership";

// ─── AutoShop Database ────────────────────────────────────────────────────────

export class AutoShopDatabase extends Dexie {
  shops!: Table<Shop>;
  rooms!: Table<Room>;
  products!: Table<Product>;
  product_variants!: Table<ProductVariant>;
  sales!: Table<Sale>;
  sale_items!: Table<SaleItem>;
  stock_movements!: Table<StockMovement>;
  inventory_movements!: Table<InventoryMovement>;
  sync_queue!: Table<SyncCommand>;
  purchase_orders!: Table<PurchaseOrder>;
  po_items!: Table<POItem>;
  customers!: Table<Customer>;
  customer_payments!: Table<CustomerPayment>;
  inventory_levels!: Table<InventoryLevel>;
  stock_transfers!: Table<StockTransfer>;
  customer_returns!: Table<CustomerReturn>;

  constructor() {
    super("AutoShopDB");

    // V1 — original schema (untouched)
    this.version(1).stores({
      products: "id, shop_id, room_id, category, sku, updated_at",
      sales: "id, shop_id, user_id, created_at, synced",
      sale_items: "id, sale_id, product_id",
      stock_movements: "id, shop_id, product_id, seq, synced, created_at",
      sync_queue:
        "id, shop_id, table_name, status, created_at, [shop_id+status]",
      purchase_orders: "id, shop_id, status, synced, created_at",
      po_items: "id, po_id, product_id",
    });

    // V2 — multi-tenant: add shops + rooms tables (untouched)
    this.version(2).stores({
      shops: "id",
      rooms: "id, shop_id",
      products: "id, shop_id, room_id, category, sku, updated_at",
      sales: "id, shop_id, user_id, created_at, synced",
      sale_items: "id, sale_id, product_id",
      stock_movements: "id, shop_id, product_id, seq, synced, created_at",
      sync_queue: "id, shop_id, table_name, status, created_at",
      purchase_orders: "id, shop_id, status, synced, created_at",
      po_items: "id, po_id, product_id",
    });

    // V3 — restore compound index on sync_queue
    this.version(3).stores({
      shops: "id",
      rooms: "id, shop_id",
      products: "id, shop_id, room_id, category, sku, updated_at",
      sales: "id, shop_id, user_id, created_at, synced",
      sale_items: "id, sale_id, product_id",
      stock_movements: "id, shop_id, product_id, seq, synced, created_at",
      sync_queue:
        "id, shop_id, table_name, status, created_at, [shop_id+status]",
      purchase_orders: "id, shop_id, status, synced, created_at",
      po_items: "id, po_id, product_id",
    });

    // V4 — Command Pattern Sync Architecture
    this.version(4)
      .stores({
        shops: "id",
        rooms: "id, shop_id",
        products: "id, shop_id, room_id, category, sku, updated_at",
        sales: "id, shop_id, user_id, created_at, synced",
        sale_items: "id, sale_id, product_id",
        stock_movements: "id, shop_id, product_id, seq, synced, created_at",
        sync_queue:
          "id, shop_id, command, status, created_at, [shop_id+status]",
        purchase_orders: "id, shop_id, status, synced, created_at",
        po_items: "id, po_id, product_id",
      })
      .upgrade((tx) => {
        // Migrate existing queue entries to commands
        type LegacyEntry = {
          table_name?: string;
          operation?: string;
          command?: string;
        };
        return tx
          .table("sync_queue")
          .toCollection()
          .modify((entry: LegacyEntry) => {
            if (entry.table_name) {
              if (entry.table_name === "products")
                entry.command = "MANAGE_PRODUCT";
              else if (entry.table_name === "customers")
                entry.command = "MANAGE_CUSTOMER";
              else if (entry.table_name === "sales")
                entry.command = "RECORD_SALE";
              else if (entry.table_name === "customer_payments")
                entry.command = "RECORD_CUSTOMER_PAYMENT";
              else entry.command = `LEGACY_${entry.operation}`;

              delete entry.table_name;
              delete entry.operation;
            }
          });
      });

    // V5 — product_variants offline cache
    this.version(5).stores({
      shops: "id",
      rooms: "id, shop_id",
      products: "id, shop_id, room_id, category, sku, updated_at",
      product_variants: "id, product_id",
      sales: "id, shop_id, user_id, created_at, synced",
      sale_items: "id, sale_id, product_id",
      stock_movements: "id, shop_id, product_id, seq, synced, created_at",
      sync_queue: "id, shop_id, command, status, created_at, [shop_id+status]",
      purchase_orders: "id, shop_id, status, synced, created_at",
      po_items: "id, po_id, product_id",
    });
    // V6 — Offline customers
    this.version(6).stores({
      shops: "id",
      rooms: "id, shop_id",
      products: "id, shop_id, room_id, category, sku, updated_at",
      product_variants: "id, product_id",
      sales: "id, shop_id, user_id, created_at, synced",
      sale_items: "id, sale_id, product_id",
      stock_movements: "id, shop_id, product_id, seq, synced, created_at",
      sync_queue: "id, shop_id, command, status, created_at, [shop_id+status]",
      purchase_orders: "id, shop_id, status, synced, created_at",
      po_items: "id, po_id, product_id",
      customers: "id, shop_id",
      customer_payments: "id, shop_id, customer_id",
    });

    // V7 — Flexible Locations & Transfers
    this.version(7).stores({
      shops: "id",
      rooms: "id, shop_id",
      inventory_levels: "id, shop_id, room_id, product_id, variant_id",
      stock_transfers: "id, from_shop_id, to_shop_id",
      products: "id, shop_id, room_id, category, sku, updated_at",
      product_variants: "id, product_id",
      sales: "id, shop_id, user_id, created_at, synced",
      sale_items: "id, sale_id, product_id",
      stock_movements: "id, shop_id, product_id, seq, synced, created_at",
      sync_queue: "id, shop_id, command, status, created_at, [shop_id+status]",
      purchase_orders: "id, shop_id, status, synced, created_at",
      po_items: "id, po_id, product_id",
      customers: "id, shop_id",
      customer_payments: "id, shop_id, customer_id",
    });

    // V8 — Product Activity & Inventory Movements Ledger
    this.version(8).stores({
      shops: "id",
      rooms: "id, shop_id",
      inventory_levels: "id, shop_id, room_id, product_id, variant_id",
      stock_transfers: "id, from_shop_id, to_shop_id",
      inventory_movements:
        "id, shop_id, product_id, variant_id, movement_type, reference_id, idempotency_key, created_at",
      products: "id, shop_id, room_id, category, sku, updated_at",
      product_variants: "id, product_id",
      sales: "id, shop_id, user_id, created_at, synced",
      sale_items: "id, sale_id, product_id",
      stock_movements: "id, shop_id, product_id, seq, synced, created_at",
      sync_queue: "id, shop_id, command, status, created_at, [shop_id+status]",
      purchase_orders: "id, shop_id, status, synced, created_at",
      po_items: "id, po_id, product_id",
      customers: "id, shop_id",
      customer_payments: "id, shop_id, customer_id",
    });

    // V9 — Customer Returns
    this.version(9).stores({
      shops: "id",
      rooms: "id, shop_id",
      inventory_levels: "id, shop_id, room_id, product_id, variant_id",
      stock_transfers: "id, from_shop_id, to_shop_id",
      inventory_movements:
        "id, shop_id, product_id, variant_id, movement_type, reference_id, idempotency_key, created_at",
      products: "id, shop_id, room_id, category, sku, updated_at",
      product_variants: "id, product_id",
      sales: "id, shop_id, user_id, created_at, synced",
      sale_items: "id, sale_id, product_id",
      stock_movements: "id, shop_id, product_id, seq, synced, created_at",
      sync_queue: "id, shop_id, command, status, created_at, [shop_id+status]",
      purchase_orders: "id, shop_id, status, synced, created_at",
      po_items: "id, po_id, product_id",
      customers: "id, shop_id",
      customer_payments: "id, shop_id, customer_id",
      customer_returns:
        "id, shop_id, customer_id, sale_id, product_id, created_at",
    });

    // V10 — Sync-queue ownership. Same stores as V9 (user_id is not indexed).
    // Every pre-existing unsynced entry has no owner, so it is quarantined
    // once, here, before any code can sync it. It is never assigned to the
    // signed-in user; see src/lib/sync/legacyOwnership.ts.
    this.version(10)
      .stores({
        shops: "id",
        rooms: "id, shop_id",
        inventory_levels: "id, shop_id, room_id, product_id, variant_id",
        stock_transfers: "id, from_shop_id, to_shop_id",
        inventory_movements:
          "id, shop_id, product_id, variant_id, movement_type, reference_id, idempotency_key, created_at",
        products: "id, shop_id, room_id, category, sku, updated_at",
        product_variants: "id, product_id",
        sales: "id, shop_id, user_id, created_at, synced",
        sale_items: "id, sale_id, product_id",
        stock_movements: "id, shop_id, product_id, seq, synced, created_at",
        sync_queue:
          "id, shop_id, command, status, created_at, [shop_id+status]",
        purchase_orders: "id, shop_id, status, synced, created_at",
        po_items: "id, po_id, product_id",
        customers: "id, shop_id",
        customer_payments: "id, shop_id, customer_id",
        customer_returns:
          "id, shop_id, customer_id, sale_id, product_id, created_at",
      })
      .upgrade((tx) => classifyLegacyQueue(tx.table("sync_queue")));
  }
}
