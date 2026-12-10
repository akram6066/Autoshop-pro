/**
 * Per-staff permissions the shop owner can grant or withdraw.
 *
 * The DATABASE is the authority (public.member_can / has_shop_permission, migration
 * 20261210100000). Everything here only decides what the screens show: hiding a
 * button never grants anything, and a stale value is corrected by the server's
 * refusal. The defaults must match public.staff_permission_default.
 */

export const PERMISSION_KEYS = [
  "void_sales",
  "manage_products",
  "manage_prices",
  "manage_purchases",
  "adjust_stock",
  "process_returns",
  "delete_customers",
  "view_reports",
  "read_only",
] as const;

export type PermissionKey = (typeof PERMISSION_KEYS)[number];
export type PermissionMap = Record<PermissionKey, boolean>;

/** What a staff member can do when the owner has not said otherwise (= how it worked before permissions). */
export const PERMISSION_DEFAULTS: PermissionMap = {
  void_sales: false,
  manage_products: false,
  manage_prices: false,
  manage_purchases: false,
  adjust_stock: true,
  process_returns: true,
  delete_customers: true,
  view_reports: false,
  read_only: false,
};

export interface PermissionInfo {
  key: PermissionKey;
  label: string;
  description: string;
}

export const PERMISSION_INFO: PermissionInfo[] = [
  {
    key: "void_sales",
    label: "Void sales",
    description: "Cancel a completed sale and put the stock back.",
  },
  {
    key: "manage_products",
    label: "Delete or archive products",
    description: "Archive, restore and permanently delete products and sizes.",
  },
  {
    key: "manage_prices",
    label: "Prices and cost prices",
    description: "Set and change selling prices and see or set cost prices.",
  },
  {
    key: "manage_purchases",
    label: "Purchases and suppliers",
    description: "Record purchases, manage suppliers and see what was bought.",
  },
  {
    key: "adjust_stock",
    label: "Stock adjustments and transfers",
    description:
      "Correct stock counts, record damage or loss, and move stock between locations of the shop.",
  },
  {
    key: "process_returns",
    label: "Returns",
    description: "Take back goods from a customer.",
  },
  {
    key: "delete_customers",
    label: "Delete customers",
    description: "Remove a customer from the shop.",
  },
  {
    key: "view_reports",
    label: "View reports",
    description: "Open the Reports pages.",
  },
  {
    key: "read_only",
    label: "View only",
    description:
      "Can look at stock, sales and customers but cannot change anything. Overrides every switch above.",
  },
];

/** True when `value` is an object whose known keys are booleans. Unknown/invalid entries are ignored. */
export function normalizePermissions(value: unknown): Partial<PermissionMap> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Partial<PermissionMap> = {};
  for (const k of PERMISSION_KEYS) {
    const v = (value as Record<string, unknown>)[k];
    if (typeof v === "boolean") out[k] = v;
  }
  return out;
}

/**
 * The client-side rule, identical to public.member_can: owners can do everything;
 * a staff member gets the explicit value, else the default. `null` permissions
 * (not loaded yet) fall back to the defaults, which is today's behaviour.
 */
export function canDo(
  role: string | null | undefined,
  permissions: Partial<PermissionMap> | null | undefined,
  key: PermissionKey,
): boolean {
  // View-only is a restriction, not a power: an owner is never view-only.
  if (key === "read_only") {
    return role === "staff" && permissions?.read_only === true;
  }
  if (role === "owner") return true;
  if (role !== "staff") return false;
  // A view-only member holds no powers (only the reports switch still applies).
  if (permissions?.read_only === true && key !== "view_reports") return false;
  const v = permissions?.[key];
  return typeof v === "boolean" ? v : PERMISSION_DEFAULTS[key];
}

/** The slice of the auth store the permission rule reads. */
export interface PermissionState {
  role?: string | null;
  shopId?: string | null;
  permissions?: Partial<PermissionMap> | null;
  permissionsShopId?: string | null;
}

/** The stored map, only if it was loaded for the active shop (a map from another shop never applies). */
export function activePermissions(
  s: PermissionState,
): Partial<PermissionMap> | null {
  return s.permissionsShopId != null && s.permissionsShopId === s.shopId
    ? (s.permissions ?? null)
    : null;
}

/** Can the member in store state `s` do `key` in the active shop? */
export function canDoIn(s: PermissionState, key: PermissionKey): boolean {
  return canDo(s.role, activePermissions(s), key);
}

/** A complete map for a staff member (what the team editor shows). */
export function effectivePermissions(
  permissions: Partial<PermissionMap> | null | undefined,
): PermissionMap {
  const out = { ...PERMISSION_DEFAULTS };
  for (const k of PERMISSION_KEYS) {
    const v = permissions?.[k];
    if (typeof v === "boolean") out[k] = v;
  }
  return out;
}

export interface PermissionPreset {
  id: "cashier" | "stock_keeper" | "supervisor" | "manager" | "viewer";
  label: string;
  description: string;
  permissions: PermissionMap;
}

export const PERMISSION_PRESETS: PermissionPreset[] = [
  {
    id: "cashier",
    label: "Cashier",
    description:
      "Sells and takes returns. No stock corrections, no deleting, no prices, no reports.",
    permissions: {
      void_sales: false,
      manage_products: false,
      manage_prices: false,
      manage_purchases: false,
      adjust_stock: false,
      process_returns: true,
      delete_customers: false,
      view_reports: false,
      read_only: false,
    },
  },
  {
    id: "stock_keeper",
    label: "Stock keeper",
    description:
      "Receives and corrects stock and handles purchasing. Cannot void sales or see reports.",
    permissions: {
      void_sales: false,
      manage_products: false,
      manage_prices: false,
      manage_purchases: true,
      adjust_stock: true,
      process_returns: true,
      delete_customers: false,
      view_reports: false,
      read_only: false,
    },
  },
  {
    id: "supervisor",
    label: "Supervisor",
    description:
      "Can void sales, take returns, handle purchasing and stock, and delete products and customers. Cannot change prices or see reports.",
    permissions: {
      void_sales: true,
      manage_products: true,
      manage_prices: false,
      manage_purchases: true,
      adjust_stock: true,
      process_returns: true,
      delete_customers: true,
      view_reports: false,
      read_only: false,
    },
  },
  {
    id: "manager",
    label: "Manager",
    description:
      "Everything except managing the team, shop settings and billing.",
    permissions: {
      void_sales: true,
      manage_products: true,
      manage_prices: true,
      manage_purchases: true,
      adjust_stock: true,
      process_returns: true,
      delete_customers: true,
      view_reports: true,
      read_only: false,
    },
  },
  {
    id: "viewer",
    label: "View only",
    description:
      "Can look at stock, sales and customers. Cannot sell, edit or delete anything.",
    permissions: {
      void_sales: false,
      manage_products: false,
      manage_prices: false,
      manage_purchases: false,
      adjust_stock: false,
      process_returns: false,
      delete_customers: false,
      view_reports: false,
      read_only: true,
    },
  },
];

/** The preset whose values equal `perms` exactly, or null when the owner customised. */
export function matchingPreset(
  perms: PermissionMap,
): PermissionPreset["id"] | null {
  for (const p of PERMISSION_PRESETS) {
    if (PERMISSION_KEYS.every((k) => p.permissions[k] === perms[k]))
      return p.id;
  }
  return null;
}
