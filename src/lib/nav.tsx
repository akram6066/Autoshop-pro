import type { ReactNode } from "react";
import {
  canDo,
  type PermissionKey,
  type PermissionMap,
} from "@/lib/permissions";

/** A sub-page shown nested under a group in the sidebar. */
export interface NavLeaf {
  href: string;
  label: string;
  ownerOnly?: boolean;
  /** An owner-only page a staff member may open when the owner granted this permission. */
  permission?: PermissionKey;
  /** Hidden from anyone (staff included) who lacks this permission; owners always have it. */
  requires?: PermissionKey;
  paidOnly?: boolean;
  /** Hidden when the owner turned purchasing off for this shop. */
  purchasingOnly?: boolean;
}

/**
 * A top-level sidebar entry. Either a plain link (`href`) or a collapsible
 * group (`children`). To add a new page, append a leaf to the right group's
 * `children` — no component changes needed.
 */
export interface NavItem {
  id: string;
  label: string;
  icon: ReactNode;
  href?: string;
  children?: NavLeaf[];
  ownerOnly: boolean;
  paidOnly: boolean;
  /** Only show when the user belongs to more than one shop. */
  multiShopOnly?: boolean;
}

export interface NavContext {
  role: string | null;
  isPaidPlan: boolean;
  shopCount: number;
  /** false hides purchasingOnly pages; omitted means on. */
  purchasingEnabled?: boolean;
  /** The member's owner-granted permissions in this shop (null/omitted = defaults). */
  permissions?: Partial<PermissionMap> | null;
}

/** True when `pathname` is `href` or a sub-route of it (not just a string prefix). */
export function isPathActive(pathname: string, href: string): boolean {
  return pathname === href || pathname.startsWith(`${href}/`);
}

/** Applies role / plan / multi-shop visibility to the tree, dropping empty groups. */
export function filterNav(items: NavItem[], ctx: NavContext): NavItem[] {
  const isOwner = ctx.role === "owner";
  const allowed = (x: {
    ownerOnly?: boolean;
    permission?: PermissionKey;
    requires?: PermissionKey;
    paidOnly?: boolean;
    purchasingOnly?: boolean;
  }) =>
    (!x.ownerOnly ||
      isOwner ||
      (!!x.permission && canDo(ctx.role, ctx.permissions, x.permission))) &&
    (!x.requires || canDo(ctx.role, ctx.permissions, x.requires)) &&
    (!x.paidOnly || ctx.isPaidPlan) &&
    (!x.purchasingOnly || ctx.purchasingEnabled !== false);

  const result: NavItem[] = [];
  for (const item of items) {
    // A group's visibility follows its pages (each carries its own owner/permission rule).
    if (!allowed(item.children ? { ...item, ownerOnly: false } : item))
      continue;
    if (item.multiShopOnly && ctx.shopCount < 2) continue;
    if (!item.children) {
      result.push(item);
      continue;
    }
    const children = item.children.filter(allowed);
    if (children.length === 0) continue;
    // A group with a single visible page is just a link.
    if (children.length === 1) {
      result.push({
        ...item,
        label: children[0].label,
        href: children[0].href,
        children: undefined,
      });
    } else {
      result.push({ ...item, children });
    }
  }
  return result;
}

export const NAV: NavItem[] = [
  {
    id: "dashboard",
    label: "Dashboard",
    href: "/dashboard",
    ownerOnly: false,
    paidOnly: false,
    icon: (
      <svg width="18" height="18" fill="none" viewBox="0 0 24 24">
        <rect
          x="3"
          y="3"
          width="7"
          height="7"
          rx="1.5"
          stroke="currentColor"
          strokeWidth="1.75"
        />
        <rect
          x="14"
          y="3"
          width="7"
          height="7"
          rx="1.5"
          stroke="currentColor"
          strokeWidth="1.75"
        />
        <rect
          x="3"
          y="14"
          width="7"
          height="7"
          rx="1.5"
          stroke="currentColor"
          strokeWidth="1.75"
        />
        <rect
          x="14"
          y="14"
          width="7"
          height="7"
          rx="1.5"
          stroke="currentColor"
          strokeWidth="1.75"
        />
      </svg>
    ),
  },
  {
    id: "overview",
    label: "All Shops",
    href: "/overview",
    ownerOnly: true,
    paidOnly: false,
    multiShopOnly: true,
    icon: (
      <svg width="18" height="18" fill="none" viewBox="0 0 24 24">
        <path
          d="M3 9l1.5-5h15L21 9M3 9v11h18V9M3 9h18M9 20v-6h6v6"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    ),
  },
  {
    id: "pos",
    label: "POS",
    href: "/pos",
    ownerOnly: false,
    paidOnly: false,
    icon: (
      <svg width="18" height="18" fill="none" viewBox="0 0 24 24">
        <rect
          x="2"
          y="4"
          width="20"
          height="16"
          rx="2"
          stroke="currentColor"
          strokeWidth="1.75"
        />
        <path
          d="M8 10h8M8 14h4"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
        />
      </svg>
    ),
  },
  {
    id: "sales",
    label: "Sales",
    href: "/sales",
    ownerOnly: false,
    paidOnly: false,
    icon: (
      <svg width="18" height="18" fill="none" viewBox="0 0 24 24">
        <path
          d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
        />
        <rect
          x="9"
          y="3"
          width="6"
          height="4"
          rx="1"
          stroke="currentColor"
          strokeWidth="1.75"
        />
        <path
          d="M9 12h6M9 16h4"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
        />
      </svg>
    ),
  },
  {
    id: "inventory",
    label: "Inventory",
    ownerOnly: false,
    paidOnly: false,
    children: [
      { href: "/inventory", label: "Products" },
      { href: "/stock-ledger", label: "Stock Ledger" },
      { href: "/stock-alerts", label: "Stock Alerts" },
      { href: "/transfers", label: "Transfers", requires: "adjust_stock" },
      {
        href: "/purchases",
        label: "Purchases",
        ownerOnly: true,
        permission: "manage_purchases",
        purchasingOnly: true,
      },
    ],
    icon: (
      <svg width="18" height="18" fill="none" viewBox="0 0 24 24">
        <path
          d="M20 7H4a1 1 0 00-1 1v11a1 1 0 001 1h16a1 1 0 001-1V8a1 1 0 00-1-1z"
          stroke="currentColor"
          strokeWidth="1.75"
        />
        <path
          d="M16 7V5a2 2 0 00-2-2h-4a2 2 0 00-2 2v2"
          stroke="currentColor"
          strokeWidth="1.75"
        />
        <path
          d="M12 12v4M10 14h4"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
        />
      </svg>
    ),
  },
  {
    id: "contacts",
    label: "Contacts",
    ownerOnly: false,
    paidOnly: false,
    children: [
      { href: "/customers", label: "Customers" },
      {
        href: "/suppliers",
        label: "Suppliers",
        ownerOnly: true,
        permission: "manage_purchases",
        purchasingOnly: true,
      },
    ],
    icon: (
      <svg width="18" height="18" fill="none" viewBox="0 0 24 24">
        <path
          d="M16 21v-2a4 4 0 00-4-4H6a4 4 0 00-4 4v2"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <circle cx="9" cy="7" r="4" stroke="currentColor" strokeWidth="1.75" />
        <path
          d="M22 21v-2a4 4 0 00-3-3.87M16 3.13a4 4 0 010 7.75"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    ),
  },
  {
    id: "insights",
    label: "Insights",
    ownerOnly: true,
    paidOnly: true,
    children: [
      {
        href: "/reports",
        label: "Reports",
        ownerOnly: true,
        permission: "view_reports",
        paidOnly: true,
      },
      { href: "/activity", label: "Activity", ownerOnly: true, paidOnly: true },
    ],
    icon: (
      <svg width="18" height="18" fill="none" viewBox="0 0 24 24">
        <path
          d="M18 20V10M12 20V4M6 20v-6"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
        />
      </svg>
    ),
  },
  {
    id: "notifications",
    label: "Notifications",
    href: "/notifications",
    ownerOnly: false,
    paidOnly: false,
    icon: (
      <svg width="18" height="18" fill="none" viewBox="0 0 24 24">
        <path
          d="M12 22a2 2 0 002-2H10a2 2 0 002 2zm8-10v5.5l-1 1H5l-1-1V12a8 8 0 1116 0z"
          stroke="currentColor"
          strokeWidth="1.75"
        />
      </svg>
    ),
  },
  {
    id: "account",
    label: "Account",
    ownerOnly: true,
    paidOnly: false,
    children: [
      { href: "/settings", label: "Settings", ownerOnly: true },
      { href: "/billing", label: "Billing", ownerOnly: true },
    ],
    icon: (
      <svg width="18" height="18" fill="none" viewBox="0 0 24 24">
        <circle
          cx="12"
          cy="12"
          r="3"
          stroke="currentColor"
          strokeWidth="1.75"
        />
        <path
          d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 010 2.83 2 2 0 01-2.83 0l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"
          stroke="currentColor"
          strokeWidth="1.75"
        />
      </svg>
    ),
  },
];
