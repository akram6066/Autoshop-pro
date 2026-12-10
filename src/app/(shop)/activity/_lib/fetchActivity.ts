import { createClient } from "@/lib/supabase/client";
import { formatCurrency } from "@/lib/utils";

// ─── Types ────────────────────────────────────────────────────────────────────

export type EventType =
  | "SALE"
  | "STOCK_ADJUST"
  | "PRODUCT_ADDED"
  | "PRODUCT_UPDATED"
  | "PRODUCT_DELETED"
  | "VARIANT_UPDATED"
  | "VARIANT_DELETED"
  | "MEMBER_CHANGE"
  | "MEMBER_REMOVED"
  | "TRANSFER";

export interface ActivityEvent {
  id: string;
  type: EventType;
  staffName: string;
  label: string;
  detail: string;
  extraDetail?: string;
  created_at: string;
  severity: "info" | "warning";
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

export function timeAgo(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

export function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export const EVENT_STYLES: Record<
  EventType,
  { dot: string; badge: string; label: string }
> = {
  SALE: {
    dot: "var(--color-success)",
    badge: "badge-success",
    label: "Sale",
  },
  STOCK_ADJUST: {
    dot: "var(--color-brand-500)",
    badge: "badge-info",
    label: "Stock",
  },
  TRANSFER: {
    dot: "var(--color-brand-600)",
    badge: "badge-info",
    label: "Transfer",
  },
  PRODUCT_ADDED: {
    dot: "var(--color-brand-400)",
    badge: "badge-info",
    label: "Inventory",
  },
  PRODUCT_UPDATED: {
    dot: "var(--color-brand-400)",
    badge: "badge-info",
    label: "Inventory",
  },
  PRODUCT_DELETED: {
    dot: "var(--color-danger)",
    badge: "badge-danger",
    label: "Inventory",
  },
  VARIANT_UPDATED: {
    dot: "var(--color-brand-400)",
    badge: "badge-info",
    label: "Inventory",
  },
  VARIANT_DELETED: {
    dot: "var(--color-danger)",
    badge: "badge-danger",
    label: "Inventory",
  },
  MEMBER_CHANGE: {
    dot: "var(--color-warning)",
    badge: "badge-warning",
    label: "Team",
  },
  MEMBER_REMOVED: {
    dot: "var(--color-danger)",
    badge: "badge-danger",
    label: "Team",
  },
};

export const INVENTORY_TYPES: EventType[] = [
  "PRODUCT_ADDED",
  "PRODUCT_UPDATED",
  "PRODUCT_DELETED",
  "VARIANT_UPDATED",
  "VARIANT_DELETED",
];

// ─── Data fetching ────────────────────────────────────────────────────────────

export async function fetchActivity(shopId: string): Promise<ActivityEvent[]> {
  const supabase = createClient();
  const LIMIT = 60;

  // Fetch all three sources in parallel
  const [salesRes, adjustmentsRes, auditRes] = await Promise.all([
    supabase
      .from("sales")
      .select("id, total_amount, payment_method, created_at, user_id, status")
      .eq("shop_id", shopId)
      .order("created_at", { ascending: false })
      .limit(LIMIT),

    supabase
      .from("inventory_movements")
      .select(
        "id, movement_type, quantity, product_id, variant_id, created_at, performed_by, reason, from_location_id, to_location_id",
      )
      .eq("shop_id", shopId)
      .in("movement_type", [
        "RESTOCK",
        "RECEIVE",
        "TRANSFER_IN",
        "TRANSFER_OUT",
        "RETURN",
        "ADJUSTMENT_IN",
        "ADJUSTMENT_OUT",
        "DAMAGE",
        "LOSS",
        "FOUND",
        "SALE_VOID",
      ])
      .order("created_at", { ascending: false })
      .limit(LIMIT),

    supabase
      .from("audit_logs")
      .select("id, event_type, payload, created_at, user_id")
      .eq("shop_id", shopId)
      .in("event_type", [
        "MEMBER_ROLE_CHANGE",
        "MEMBER_REMOVED",
        "PRODUCT_ADDED",
        "PRODUCT_CREATED",
        "PRODUCT_UPDATED",
        "PRODUCT_ARCHIVED",
        "PRODUCT_RESTORED",
        "PRODUCT_DELETED",
        "VARIANT_UPDATED",
        "VARIANT_DELETED",
      ])
      .order("created_at", { ascending: false })
      .limit(LIMIT),
  ]);

  // Collect all unique user IDs and product IDs to resolve in one round-trip each
  const allUserIds = new Set<string>();
  const allProductIds = new Set<string>();
  const allShopIds = new Set<string>();
  const allRoomIds = new Set<string>();

  for (const s of salesRes.data ?? []) if (s.user_id) allUserIds.add(s.user_id);
  for (const m of adjustmentsRes.data ?? []) {
    if (m.performed_by) allUserIds.add(m.performed_by);
    if (m.product_id) allProductIds.add(m.product_id);
    if (m.from_location_id) allRoomIds.add(m.from_location_id);
    if (m.to_location_id) allRoomIds.add(m.to_location_id);
  }
  for (const a of auditRes.data ?? []) {
    if (a.user_id) allUserIds.add(a.user_id);
  }

  // Fetch products first so we know which rooms to fetch for current shop's products
  const productsRes =
    allProductIds.size > 0
      ? await supabase
          .from("products")
          .select("id, name, room_id, sku, size")
          .in("id", [...allProductIds])
      : { data: [] };

  for (const p of productsRes.data ?? []) {
    if (p.room_id) allRoomIds.add(p.room_id);
  }

  // Resolve names in parallel
  const [profilesRes, shopsRes, roomsRes] = await Promise.all([
    allUserIds.size > 0
      ? supabase
          .from("profiles")
          .select("id, full_name")
          .in("id", [...allUserIds])
      : Promise.resolve({ data: [] }),

    allShopIds.size > 0
      ? supabase
          .from("shops")
          .select("id, name")
          .in("id", [...allShopIds])
      : Promise.resolve({ data: [] }),

    allRoomIds.size > 0
      ? supabase
          .from("rooms")
          .select("id, name")
          .in("id", [...allRoomIds])
      : Promise.resolve({ data: [] }),
  ]);

  const profileMap = new Map(
    (profilesRes.data ?? []).map((p) => [p.id, p.full_name ?? "Unknown"]),
  );
  function formatProductName(
    name: string,
    size?: string | null,
    sku?: string | null,
  ): string {
    let res = name;
    if (size) res += ` - ${size}`;
    if (sku) res += ` (SKU: ${sku})`;
    return res;
  }

  const productMap = new Map((productsRes.data ?? []).map((p) => [p.id, p]));

  const roomMap = new Map((roomsRes.data ?? []).map((r) => [r.id, r.name]));

  const events: ActivityEvent[] = [];

  // Sales events
  for (const s of salesRes.data ?? []) {
    const isVoided = s.status === "voided";
    events.push({
      id: `sale-${s.id}`,
      type: "SALE",
      staffName: profileMap.get(s.user_id) ?? "Unknown",
      label: isVoided ? "Recorded a sale (VOIDED)" : "Recorded a sale",
      detail: formatCurrency(s.total_amount),
      extraDetail: s.payment_method
        ? `Paid via ${s.payment_method}`
        : undefined,
      created_at: s.created_at,
      severity: isVoided ? "warning" : "info",
    });
  }

  // Stock movement events (inventory_movements: the current ledger)
  const MOVEMENT_LABELS: Record<string, string> = {
    RESTOCK: "Restocked",
    RECEIVE: "Received from supplier",
    TRANSFER_IN: "Transferred in",
    TRANSFER_OUT: "Transferred out",
    RETURN: "Customer return restocked",
    ADJUSTMENT_IN: "Adjusted stock up",
    ADJUSTMENT_OUT: "Adjusted stock down",
    DAMAGE: "Wrote off damaged stock",
    LOSS: "Wrote off lost stock",
    FOUND: "Found stock",
    SALE_VOID: "Stock restored by voided sale",
  };
  for (const m of adjustmentsRes.data ?? []) {
    const productInfo = m.product_id ? productMap.get(m.product_id) : undefined;
    const productName = productInfo
      ? formatProductName(productInfo.name, productInfo.size, productInfo.sku)
      : "product";
    const isTransfer =
      m.movement_type === "TRANSFER_IN" || m.movement_type === "TRANSFER_OUT";
    const units = Math.abs(m.quantity);
    const fromRoom = m.from_location_id
      ? roomMap.get(m.from_location_id)
      : null;
    const toRoom = m.to_location_id ? roomMap.get(m.to_location_id) : null;
    const where =
      fromRoom && toRoom
        ? ` (${fromRoom} → ${toRoom})`
        : toRoom
          ? ` (to ${toRoom})`
          : fromRoom
            ? ` (from ${fromRoom})`
            : "";
    const label = `${MOVEMENT_LABELS[m.movement_type] ?? m.movement_type}: ${units} unit${units === 1 ? "" : "s"}${where}`;

    events.push({
      id: `mov-${m.id}`,
      type: isTransfer ? "TRANSFER" : "STOCK_ADJUST",
      staffName: profileMap.get(m.performed_by ?? "") ?? "Unknown",
      label,
      detail: productName,
      extraDetail: m.reason ? `Reason: ${m.reason}` : undefined,
      created_at: m.created_at,
      severity:
        m.movement_type === "DAMAGE" || m.movement_type === "LOSS"
          ? "warning"
          : "info",
    });
  }

  // Audit events
  for (const a of auditRes.data ?? []) {
    const payload = (a.payload ?? {}) as Record<string, unknown>;
    const staffName = profileMap.get(a.user_id ?? "") ?? "Unknown";

    if (
      a.event_type === "PRODUCT_ADDED" ||
      a.event_type === "PRODUCT_CREATED"
    ) {
      events.push({
        id: `audit-${a.id}`,
        type: "PRODUCT_ADDED",
        staffName,
        label: "Added product",
        detail: formatProductName(
          String(payload.name ?? ""),
          String(payload.size || ""),
          String(payload.sku || ""),
        ),
        created_at: a.created_at,
        severity: "info",
      });
    } else if (a.event_type === "PRODUCT_ARCHIVED") {
      events.push({
        id: `audit-${a.id}`,
        type: "PRODUCT_DELETED",
        staffName,
        label: "Archived product",
        detail: formatProductName(
          String(payload.name ?? ""),
          String(payload.size || ""),
          String(payload.sku || ""),
        ),
        extraDetail: payload.reason ? `Reason: ${payload.reason}` : undefined,
        created_at: a.created_at,
        severity: "warning",
      });
    } else if (a.event_type === "PRODUCT_RESTORED") {
      events.push({
        id: `audit-${a.id}`,
        type: "PRODUCT_ADDED",
        staffName,
        label: "Restored product",
        detail: formatProductName(
          String(payload.name ?? ""),
          String(payload.size || ""),
          String(payload.sku || ""),
        ),
        created_at: a.created_at,
        severity: "info",
      });
    } else if (a.event_type === "PRODUCT_UPDATED") {
      const name = String(payload.name ?? "");
      const oldName = String(payload.old_name ?? "");
      const nameChanged = name !== oldName && oldName;
      events.push({
        id: `audit-${a.id}`,
        type: "PRODUCT_UPDATED",
        staffName,
        label: "Updated product",
        detail: nameChanged ? `${oldName} → ${name}` : name,
        created_at: a.created_at,
        severity: "info",
      });
    } else if (a.event_type === "PRODUCT_DELETED") {
      events.push({
        id: `audit-${a.id}`,
        type: "PRODUCT_DELETED",
        staffName,
        label: "Deleted product",
        detail: formatProductName(
          String(payload.name ?? ""),
          String(payload.size || ""),
          String(payload.sku || ""),
        ),
        created_at: a.created_at,
        severity: "warning",
      });
    } else if (a.event_type === "VARIANT_UPDATED") {
      events.push({
        id: `audit-${a.id}`,
        type: "VARIANT_UPDATED",
        staffName,
        label: `Updated size ${String(payload.size ?? "")}`,
        detail: String(payload.product_name ?? ""),
        created_at: a.created_at,
        severity: "info",
      });
    } else if (a.event_type === "VARIANT_DELETED") {
      events.push({
        id: `audit-${a.id}`,
        type: "VARIANT_DELETED",
        staffName,
        label: `Deleted size ${String(payload.size ?? "")}`,
        detail: String(payload.product_name ?? ""),
        created_at: a.created_at,
        severity: "warning",
      });
    } else {
      const isRemoval = a.event_type === "MEMBER_REMOVED";
      const detail = isRemoval
        ? "Removed user from shop"
        : `Role changed: ${payload.old_role} → ${payload.new_role}`;
      events.push({
        id: `audit-${a.id}`,
        type: isRemoval ? "MEMBER_REMOVED" : "MEMBER_CHANGE",
        staffName,
        label: isRemoval ? "Removed a team member" : "Changed team member role",
        detail,
        created_at: a.created_at,
        severity: isRemoval ? "warning" : "info",
      });
    }
  }

  // Sort newest first and cap at 100
  return events
    .sort(
      (a, b) =>
        new Date(b.created_at).getTime() - new Date(a.created_at).getTime(),
    )
    .slice(0, 100);
}
