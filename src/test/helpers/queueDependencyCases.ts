/**
 * T29 / T38 case table: one case per SyncCommandType, using the payload
 * shapes the real enqueue sites write (hooks/use*.ts) plus pre-V4 legacy flat
 * rows. Each case seeds the rows the entry depends on (keep) and returns the
 * entry. Used by the sign-out clear tests and the 90-day prune tests.
 *
 * Not a test file itself (no .test. suffix).
 */
import type { SyncCommand } from "@/types/app";
import {
  A,
  CUSTOMER,
  PRODUCT,
  SHOP,
  entry,
  id,
  put,
  type TableName,
} from "./offlineQueueHarness";

export interface DependencyCase {
  keep: Array<[TableName, string]>;
  drop: Array<[TableName, string]>;
  entry: SyncCommand;
}

export const dependencyCases: Array<[string, () => Promise<DependencyCase>]> = [
  [
    "RECORD_SALE (sale, items, unsynced OUT movement, customer, product, variant)",
    async () => {
      const [sale, item, mv, v] = [id(), id(), id(), id()];
      await put("sales", {
        id: sale,
        shop_id: SHOP,
        synced: false,
        customer_id: CUSTOMER,
      });
      await put("sale_items", {
        id: item,
        sale_id: sale,
        product_id: PRODUCT,
      });
      await put("stock_movements", {
        id: mv,
        shop_id: SHOP,
        synced: false,
        reason: "sale",
      });
      await put("customers", { id: CUSTOMER, shop_id: SHOP });
      await put("products", { id: PRODUCT, shop_id: SHOP });
      await put("product_variants", { id: v, product_id: PRODUCT });
      return {
        keep: [
          ["sales", sale],
          ["sale_items", item],
          ["stock_movements", mv],
          ["customers", CUSTOMER],
          ["products", PRODUCT],
          ["product_variants", v],
        ],
        drop: [],
        entry: entry({
          id: id(),
          user_id: A,
          command: "RECORD_SALE",
          payload: {
            sale: { id: sale, shop_id: SHOP, customer_id: CUSTOMER },
            items: [
              { id: item, sale_id: sale, product_id: PRODUCT, variant_id: v },
            ],
          },
        }),
      };
    },
  ],
  [
    "RECORD_CUSTOMER_PAYMENT (payment row, customer)",
    async () => {
      const pay = id();
      await put("customer_payments", { id: pay, customer_id: CUSTOMER });
      await put("customers", { id: CUSTOMER });
      return {
        keep: [
          ["customer_payments", pay],
          ["customers", CUSTOMER],
        ],
        drop: [],
        entry: entry({
          id: id(),
          user_id: A,
          command: "RECORD_CUSTOMER_PAYMENT",
          payload: { payment: { id: pay, customer_id: CUSTOMER } },
        }),
      };
    },
  ],
  [
    "PROCESS_CUSTOMER_RETURN (return row, original sale + its items, product, customer)",
    async () => {
      const [ret, sale, item] = [id(), id(), id()];
      await put("customer_returns", { id: ret, customer_id: CUSTOMER });
      await put("sales", { id: sale, synced: true });
      await put("sale_items", {
        id: item,
        sale_id: sale,
        product_id: PRODUCT,
      });
      await put("products", { id: PRODUCT });
      return {
        keep: [
          ["customer_returns", ret],
          ["sales", sale],
          ["sale_items", item],
          ["products", PRODUCT],
        ],
        drop: [],
        entry: entry({
          id: id(),
          user_id: A,
          command: "PROCESS_CUSTOMER_RETURN",
          payload: {
            return: {
              id: ret,
              shop_id: SHOP,
              sale_id: sale,
              sale_item_id: item,
              product_id: PRODUCT,
              customer_id: CUSTOMER,
            },
          },
        }),
      };
    },
  ],
  [
    "RECORD_STOCK_MOVEMENT (movement row, product)",
    async () => {
      const mv = id();
      await put("stock_movements", { id: mv, synced: true });
      await put("products", { id: PRODUCT });
      return {
        keep: [
          ["stock_movements", mv],
          ["products", PRODUCT],
        ],
        drop: [],
        entry: entry({
          id: id(),
          user_id: A,
          command: "RECORD_STOCK_MOVEMENT",
          payload: { movement: { id: mv, product_id: PRODUCT } },
        }),
      };
    },
  ],
  [
    "RECORD_INVENTORY_MOVEMENT (ledger row without a synced flag)",
    async () => {
      const mv = id();
      await put("inventory_movements", { id: mv, product_id: PRODUCT });
      return {
        keep: [["inventory_movements", mv]],
        drop: [],
        entry: entry({
          id: id(),
          user_id: A,
          command: "RECORD_INVENTORY_MOVEMENT",
          payload: {
            movement: {
              id: mv,
              product_id: PRODUCT,
              idempotency_key: "adj_1",
            },
          },
        }),
      };
    },
  ],
  [
    "MANAGE_PRODUCT (offline-created product and its variants)",
    async () => {
      const [p, v] = [id(), id()];
      await put("products", { id: p });
      await put("product_variants", { id: v, product_id: p });
      return {
        keep: [
          ["products", p],
          ["product_variants", v],
        ],
        drop: [],
        entry: entry({
          id: id(),
          user_id: A,
          command: "MANAGE_PRODUCT",
          payload: { op: "INSERT", product: { id: p, shop_id: SHOP } },
        }),
      };
    },
  ],
  [
    "MANAGE_CUSTOMER (offline-created customer)",
    async () => {
      const c = id();
      await put("customers", { id: c });
      return {
        keep: [["customers", c]],
        drop: [],
        entry: entry({
          id: id(),
          user_id: A,
          command: "MANAGE_CUSTOMER",
          payload: { op: "INSERT", customer: { id: c } },
        }),
      };
    },
  ],
  [
    "CREATE_VARIANTS (variants + parent product)",
    async () => {
      const [p, v] = [id(), id()];
      await put("products", { id: p });
      await put("product_variants", { id: v, product_id: p });
      return {
        keep: [
          ["products", p],
          ["product_variants", v],
        ],
        drop: [],
        entry: entry({
          id: id(),
          user_id: A,
          command: "CREATE_VARIANTS",
          payload: { productId: p, variants: [{ id: v, product_id: p }] },
        }),
      };
    },
  ],
  [
    "TRANSFER_STOCK (transfer row + its ledger rows)",
    async () => {
      const [t, mv] = [id(), id()];
      await put("stock_transfers", { id: t });
      await put("inventory_movements", { id: mv, reference_id: t });
      return {
        keep: [
          ["stock_transfers", t],
          ["inventory_movements", mv],
        ],
        drop: [],
        entry: entry({
          id: t,
          user_id: A,
          command: "TRANSFER_STOCK",
          payload: { transfer: { transferId: t, sourceProductId: PRODUCT } },
        }),
      };
    },
  ],
  [
    "legacy pre-V4 flat RECORD_SALE row ({ id, ... }) and LEGACY_INSERT sale_items row",
    async () => {
      const [sale, item] = [id(), id()];
      await put("sales", { id: sale, synced: true });
      await put("sale_items", { id: item, sale_id: sale });
      return {
        keep: [
          ["sales", sale],
          ["sale_items", item],
        ],
        drop: [],
        entry: entry({
          id: id(),
          command: "RECORD_SALE",
          status: "quarantined",
          quarantine_reason: "legacy_owner_unknown",
          payload: { id: sale, shop_id: SHOP, total_amount: 10 },
        }),
      };
    },
  ],
  [
    "LEGACY_INSERT purchase order + PO items (legacy flat row)",
    async () => {
      const [po, poItem] = [id(), id()];
      await put("purchase_orders", { id: po, synced: true });
      await put("po_items", { id: poItem, po_id: po });
      return {
        keep: [
          ["purchase_orders", po],
          ["po_items", poItem],
        ],
        drop: [],
        entry: entry({
          id: id(),
          command: "LEGACY_INSERT",
          status: "quarantined",
          quarantine_reason: "legacy_owner_unknown",
          payload: { id: po, shop_id: SHOP },
        }),
      };
    },
  ],
  [
    "TRANSFER_LOCATION / LEGACY_UPDATE (unknown shape: any referenced row)",
    async () => {
      const [mv, p] = [id(), id()];
      await put("stock_movements", { id: mv, synced: true });
      await put("products", { id: p });
      return {
        keep: [
          ["stock_movements", mv],
          ["products", p],
        ],
        drop: [],
        entry: entry({
          id: id(),
          command: "TRANSFER_LOCATION",
          status: "quarantined",
          quarantine_reason: "legacy_owner_unknown",
          payload: { nested: { refs: [mv, { product: p }] } },
        }),
      };
    },
  ],
  // Pre-V4 shapes as the initial commit (d1ac2f4) wrote them:
  // enqueue(shop, table, "INSERT" | "UPDATE" | "DELETE", flatRow), mapped by
  // the V4 upgrade to MANAGE_PRODUCT / RECORD_SALE / LEGACY_<operation>.
  [
    "pre-V4 products INSERT/UPDATE → MANAGE_PRODUCT with a flat product row",
    async () => {
      const [p, v] = [id(), id()];
      await put("products", { id: p, shop_id: SHOP });
      await put("product_variants", { id: v, product_id: p });
      return {
        keep: [
          ["products", p],
          ["product_variants", v],
        ],
        drop: [],
        entry: entry({
          id: id(),
          command: "MANAGE_PRODUCT",
          payload: { id: p, shop_id: SHOP, name: "Tyre", quantity: 4 },
        }),
      };
    },
  ],
  [
    "pre-V4 products DELETE → MANAGE_PRODUCT with only { id }",
    async () => {
      const p = id();
      await put("products", { id: p, shop_id: SHOP });
      return {
        keep: [["products", p]],
        drop: [],
        entry: entry({
          id: id(),
          command: "MANAGE_PRODUCT",
          payload: { id: p },
        }),
      };
    },
  ],
  [
    "pre-V4 stock_movements INSERT → LEGACY_INSERT with a flat movement row (synced flag already true)",
    async () => {
      const mv = id();
      await put("stock_movements", {
        id: mv,
        synced: true,
        product_id: PRODUCT,
      });
      await put("products", { id: PRODUCT });
      return {
        keep: [
          ["stock_movements", mv],
          ["products", PRODUCT],
        ],
        drop: [],
        entry: entry({
          id: id(),
          command: "LEGACY_INSERT",
          payload: {
            id: mv,
            shop_id: SHOP,
            product_id: PRODUCT,
            type: "IN",
            delta: 2,
          },
        }),
      };
    },
  ],
  [
    "pre-V4 sale_items INSERT → LEGACY_INSERT with a flat item row (parent sale kept too)",
    async () => {
      const [sale, item] = [id(), id()];
      await put("sales", { id: sale, synced: true });
      await put("sale_items", { id: item, sale_id: sale, product_id: PRODUCT });
      return {
        keep: [
          ["sales", sale],
          ["sale_items", item],
        ],
        drop: [],
        entry: entry({
          id: id(),
          command: "LEGACY_INSERT",
          payload: {
            id: item,
            sale_id: sale,
            product_id: PRODUCT,
            quantity: 1,
          },
        }),
      };
    },
  ],
  [
    "off-enum legacy command (e.g. LEGACY_undefined) with a flat row",
    async () => {
      const mv = id();
      await put("stock_movements", { id: mv, synced: true });
      return {
        keep: [["stock_movements", mv]],
        drop: [],
        entry: entry({
          id: id(),
          command: "LEGACY_undefined" as never,
          payload: { id: mv },
        }),
      };
    },
  ],
  [
    "unsynced purchase order with no queue entry (synced === false)",
    async () => {
      const [po, poItem] = [id(), id()];
      await put("purchase_orders", { id: po, synced: false });
      await put("po_items", { id: poItem, po_id: po });
      return {
        keep: [
          ["purchase_orders", po],
          ["po_items", poItem],
        ],
        drop: [],
        entry: entry({ id: id(), user_id: A, status: "synced" }),
      };
    },
  ],
];
