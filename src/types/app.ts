// ─── Domain Enums ────────────────────────────────────────────────────────────

export type UserRole = "owner" | "staff";
export type MovementType = "IN" | "OUT";
export type MovementReason = "sale" | "restock" | "adjustment" | "transfer";
export type SyncOperation = "INSERT" | "UPDATE" | "DELETE";
/**
 * "quarantined": the entry's owner could not be established safely. It is
 * never synced, retried, discarded or deleted automatically.
 */
export type SyncStatus = "pending" | "synced" | "failed" | "quarantined";
export type POStatus =
  | "draft"
  | "received"
  | "partial"
  | "ordered"
  | "cancelled";

// Category is now a free string — no longer a fixed enum
export type Category = string;

// ─── Core Entities ────────────────────────────────────────────────────────────

export interface Shop {
  id: string;
  name: string;
  address: string | null;
  /** Optional contact number, set at setup (older cached shops may not have it). */
  phone?: string | null;
  created_at: string;
  plan: string;
  /**
   * false = "simple mode": Purchases, Suppliers and the restock workspace are hidden.
   * Missing (an older cached shop) is treated as ON, so nothing disappears on a stale cache.
   */
  purchasing_enabled?: boolean;
}

export interface TeamMember {
  user_id: string;
  role: UserRole;
  full_name: string;
}

export interface ShopMember {
  id: string;
  shop_id: string;
  user_id: string;
  role: UserRole;
  created_at: string;
}

export interface ShopWithRole extends Shop {
  role: UserRole;
}

export interface CategoryItem {
  id: string;
  owner_id: string;
  name: string;
  color: string;
  created_at: string;
}

export interface Location {
  id: string;
  shop_id: string;
  name: string;
  created_at: string;
}

// Keep Room alias for backwards compatibility during transition
export type Room = Location;

export interface InventoryLevel {
  id: string;
  shop_id: string;
  room_id: string; // foreign key to Location
  product_id: string;
  variant_id: string | null;
  quantity: number;
  min_stock: number;
  updated_at: string;
}

export interface StockTransfer {
  id: string;
  from_shop_id: string;
  to_shop_id: string;
  from_room_id: string | null;
  to_room_id: string | null;
  user_id: string;
  transfer_date: string;
  reason: string;
  status: string;
  created_at: string;
}

export interface StockTransferItem {
  id: string;
  transfer_id: string;
  product_id: string;
  variant_id: string | null;
  quantity: number;
}

export interface Profile {
  id: string;
  shop_id: string | null;
  full_name: string;
  role: UserRole;
  is_admin?: boolean;
  created_at: string;
}

export interface Product {
  id: string;
  shop_id: string;
  room_id: string | null; // Made nullable for multi-location products
  name: string;
  sku: string;
  category: string;
  quantity: number; // Legacy aggregate quantity
  min_stock: number;
  price: number;
  size: string | null;
  is_archived?: boolean;
  archived_at?: string | null;
  archive_reason?: string | null;
  updated_at: string;
}

export interface ProductVariant {
  id: string;
  product_id: string;
  size: string;
  sku: string | null;
  price: number;
  quantity: number; // Legacy aggregate quantity
  min_stock: number;
  created_at: string;
}

export type PaymentMethod = "cash" | "mpesa" | "credit" | "partial";

export const PAYMENT_METHOD_LABELS: Record<PaymentMethod, string> = {
  cash: "Cash",
  mpesa: "M-Pesa",
  credit: "Credit",
  partial: "Partial",
};

export interface Sale {
  id: string;
  shop_id: string;
  user_id: string;
  total_amount: number;
  payment_method: PaymentMethod;
  customer_id: string | null;
  amount_paid: number;
  delivery_address: string | null;
  /** Optional; absent/null on sales that predate the column (fee was inside total_amount). */
  delivery_fee?: number | null;
  synced: boolean;
  created_at: string;
  status?: "completed" | "voided";
  invoice_number?: string;
}

export interface Customer {
  id: string;
  shop_id: string;
  name: string;
  phone: string | null;
  balance: number;
  created_at: string;
}

export interface CustomerPayment {
  id: string;
  shop_id: string;
  customer_id: string;
  amount: number;
  note: string | null;
  user_id: string;
  created_at: string;
}

export type RefundMethod = "credit" | "cash" | "mpesa" | "other";

export interface CustomerReturn {
  id: string;
  shop_id: string;
  customer_id: string | null;
  sale_id: string | null;
  sale_item_id: string | null;
  product_id: string;
  variant_id: string | null;
  room_id: string | null;
  quantity: number;
  unit_price: number;
  refund_amount: number;
  refund_method: RefundMethod;
  reason: string | null;
  user_id: string | null;
  created_at: string;
  metadata?: Record<string, unknown>;
  idempotency_key?: string | null;
  // Augmented UI fields
  product_name?: string;
  sku?: string;
  variant_size?: string;
  room_name?: string;
}

export interface CustomerReturnInput {
  id?: string;
  shop_id: string;
  customer_id?: string | null;
  /** Required: refunds are always tied to the sale line being returned. */
  sale_id: string;
  sale_item_id: string;
  product_id: string;
  variant_id?: string | null;
  room_id?: string | null;
  quantity: number;
  unit_price: number;
  refund_amount?: number;
  refund_method?: RefundMethod;
  reason?: string | null;
  device_id?: string;
}

export interface SaleItem {
  id: string;
  sale_id: string;
  product_id: string;
  variant_id?: string | null;
  room_id?: string | null;
  quantity: number;
  unit_price: number;
  original_price: number | null;
  override_reason: string | null;
}

export interface StockMovement {
  id: string;
  shop_id: string;
  product_id: string;
  type: MovementType;
  delta: number;
  snapshot_qty: number;
  seq: number;
  device_id: string;
  reason: MovementReason;
  user_id: string;
  synced: boolean;
  conflict_flag: boolean;
  created_at: string;
}

export type InventoryMovementType =
  | "RECEIVE"
  | "RESTOCK"
  | "SALE"
  | "SALE_VOID"
  | "TRANSFER_OUT"
  | "TRANSFER_IN"
  | "RETURN"
  | "ADJUSTMENT_IN"
  | "ADJUSTMENT_OUT"
  | "DAMAGE"
  | "LOSS"
  | "FOUND"
  | "INITIAL_STOCK";

export type ProductAuditEventType =
  | "PRODUCT_CREATED"
  | "PRODUCT_UPDATED"
  | "PRODUCT_ARCHIVED"
  | "PRODUCT_RESTORED"
  | "PRODUCT_DELETED";

export interface InventoryMovement {
  id: string;
  shop_id: string;
  product_id: string | null;
  variant_id: string | null;
  movement_type: InventoryMovementType;
  quantity: number;
  quantity_before: number | null;
  quantity_after: number | null;
  from_location_id: string | null;
  to_location_id: string | null;
  reference_id: string | null;
  reference_type: string | null;
  performed_by: string | null;
  created_at: string;
  reason: string | null;
  metadata: Record<string, unknown>;
  idempotency_key: string | null;
  // Augmented UI fields
  performed_by_name?: string;
  from_location_name?: string;
  to_location_name?: string;
  product_name?: string;
  sku?: string;
  variant_size?: string;
}

export interface ProductAuditEvent {
  id: string;
  shop_id: string | null;
  user_id: string | null;
  event_type: ProductAuditEventType | string;
  entity_type: string;
  entity_id: string;
  payload: {
    name?: string;
    sku?: string;
    reason?: string;
    changes?: Record<string, { before: unknown; after: unknown }>;
    [key: string]: unknown;
  };
  severity: "info" | "warning" | "critical";
  created_at: string;
  user_name?: string;
}

export type SyncCommandType =
  | "RECORD_SALE"
  | "RECORD_CUSTOMER_PAYMENT"
  | "PROCESS_CUSTOMER_RETURN"
  | "RECORD_STOCK_MOVEMENT"
  | "RECORD_INVENTORY_MOVEMENT"
  | "MANAGE_PRODUCT"
  | "MANAGE_CUSTOMER"
  | "CREATE_VARIANTS"
  | "TRANSFER_STOCK"
  | "TRANSFER_LOCATION"
  | "LEGACY_INSERT"
  | "LEGACY_UPDATE"
  | "LEGACY_DELETE";

export interface SyncCommand {
  id: string; // Used as the primary Idempotency Key
  shop_id: string;
  command: SyncCommandType;
  payload: Record<string, unknown>;
  status: SyncStatus;
  error: string | null;
  attempts: number;
  created_at: string;
  /**
   * Supabase auth user that created the entry. Only that user, authenticated,
   * may sync or retry it. null/absent = unknown owner (entry is quarantined).
   */
  user_id?: string | null;
  /** How user_id was established. */
  owner_source?: QueueOwnerSource;
  /** Status the entry had before it was quarantined. */
  quarantined_from?: SyncStatus;
  quarantine_reason?: QuarantineReason;
  /**
   * Legacy entries only: actor id found in the (client-controlled) payload.
   * Informational hint for the owner's export; NEVER used as an owner.
   */
  legacy_actor_id?: string | null;

  // ── RECORD_INVENTORY_MOVEMENT entries only (lib/sync/movementOutcome.ts) ──
  /**
   * Set when the entry becomes FAILED: "refused" = the server answered with a
   * verdict from its content rules (it was never applied); "unknown" = retries
   * ran out / opaque error / authorization refusal (an earlier attempt may have
   * committed). Absent on older entries: inferred conservatively.
   */
  failure_kind?: "refused" | "unknown";
  /** When this entry was last put on the wire (ISO). */
  last_attempt_at?: string;
  /**
   * True once the answer to the last send was PROCESSED (so that attempt is
   * over); false while it was sent and no answer was processed (it may still
   * commit). Absent = never sent by a build that records it.
   */
  attempt_settled?: boolean;

  // ── Owner-reviewed recovery of a quarantined entry (lib/sync/recovery*.ts) ──
  // The ORIGINAL quarantined entry is never edited into a sendable one. An
  // approving owner creates a separate RECOVERY entry (local key
  // `recovery:<original id>`) that is sent under the ORIGINAL operation id.

  /**
   * RECOVERY entry only: the operation id sent on the wire (as `id` and as
   * every idempotency_key). It is the original quarantined entry's id; the
   * local queue key differs. Use wireIdOf(), never `id`, for the wire.
   */
  wire_id?: string;
  /** RECOVERY entry only: id of the original quarantined entry. */
  recovered_from?: string;
  /** RECOVERY entry only: the server-verified owner who approved it. */
  recovery_approved_by?: string;
  recovery_approved_at?: string;
  /**
   * RECOVERY entry only: the (unverified, client-editable) actor id of the
   * original entry. Informational for the audit log; NEVER an owner.
   */
  recovery_legacy_actor_id?: string | null;
  /**
   * RECOVERY entry only, once FAILED: the stable code of the failure
   * (idempotency_conflict, duplicate_key, rejected, not_authorized,
   * recovery_*, not_a_member, exhausted). The state of the original is
   * derived from this code, never from the wording of `error`.
   */
  recovery_failure_code?: string;
  /** ORIGINAL entry only: where its recovery stands. */
  recovery?: RecoveryInfo;
  /** ORIGINAL entry only: set when its recovery entry was accepted. */
  recovered_at?: string;
  recovered_by?: string;
}

/**
 * Lifecycle of an owner-reviewed recovery, stored on the ORIGINAL entry.
 *   in_progress  a recovery entry exists and is waiting to / being sent
 *   completed    the server accepted it (recovered_at is set)
 *   conflict     TERMINAL: the operation id is already used by another creator
 *                or shop. No retry, no re-approval, no replacement id.
 *   mismatch     TERMINAL: the SAME user and shop already hold a DIFFERENT
 *                operation under this id (23505, DETAIL idempotency_mismatch).
 *                Not a conflict with another owner, so it has its own state and
 *                its own wording; re-sending the same payload can only repeat
 *                the answer, so it too is never re-approved.
 *   blocked      a permanent failure (stock, missing data, authorization...):
 *                re-approval needs explicit confirmation that the cause is fixed
 *   retryable    transient failures used up the retries: explicit re-approval
 */
export type RecoveryState =
  | "in_progress"
  | "completed"
  | "conflict"
  | "mismatch"
  | "blocked"
  | "retryable";

export interface RecoveryInfo {
  state: RecoveryState;
  /** Local key of the recovery entry (`recovery:<original id>`). */
  entry_id: string;
  approved_by: string;
  approved_at: string;
  /** How many times an owner approved this entry (1 = first approval). */
  approvals: number;
  error?: string;
  code?: string;
}

export type QueueOwnerSource =
  | "session" // Supabase session user at enqueue time
  | "persisted"; // last verified user id (offline, session unavailable)

export type QuarantineReason =
  | "owner_unknown" // no owner could be resolved at enqueue time
  | "legacy_actor_unverified" // legacy entry whose payload names an actor (unproven)
  | "legacy_owner_unknown"; // legacy entry with no recorded actor

export interface PurchaseOrder {
  id: string;
  shop_id: string;
  supplier_name: string;
  status: POStatus;
  received_by: string | null;
  received_at: string | null;
  synced: boolean;
  created_at: string;
}

export interface POItem {
  id: string;
  po_id: string;
  product_id: string;
  qty_expected: number;
  qty_received: number;
  unit_cost: number;
}

export interface CartItem {
  cartKey: string; // "${productId}:${variantId ?? ""}@${roomId ?? ""}"
  product: Product;
  variantId?: string;
  variantSize?: string;
  roomId?: string | null;
  roomName?: string | null;
  maxQuantity: number; // available stock in selected room (or product/variant total offline)
  quantity: number;
  unit_price: number;
  overrideReason?: string;
}

export interface Cart {
  items: CartItem[];
  total: number;
}

export interface SyncState {
  isOnline: boolean;
  pendingCount: number;
  failedCount: number;
  status: "idle" | "syncing" | "error";
  lastSyncedAt: string | null;
}

export interface LowStockProduct {
  id: string;
  name: string;
  sku: string;
  size?: string | null;
  quantity: number;
  min_stock: number;
  room_id: string | null;
  category: string;
  rowKey?: string;
  baseName?: string;
  variantId?: string | null;
  hasVariants?: boolean;
  updatedAt?: string | null;
}

export interface SalesSummaryRow {
  date: string;
  total_revenue: number;
  order_count: number | string;
}
export interface TeamMember {
  user_id: string;
  full_name: string;
  role: UserRole;
  joined_at: string;
}
export interface DashboardKPIs {
  todayRevenue: number;
  todayOrders: number;
  lowStockCount: number;
  totalProducts: number;
}

export const MOVEMENT_REASON_LABELS: Record<MovementReason, string> = {
  sale: "Sale",
  restock: "Restock",
  adjustment: "Adjustment",
  transfer: "Transfer",
};

// Maps category strings to display labels.
// Handles legacy lowercase enum values and new free-text category names.
export const CATEGORY_LABELS: Record<string, string> = new Proxy(
  { tire: "Tire", battery: "Battery", rim: "Rim" } as Record<string, string>,
  { get: (target, prop: string) => target[prop] ?? prop },
);
