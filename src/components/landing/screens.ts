import {
  LayoutDashboard,
  ShoppingCart,
  Package,
  ReceiptText,
  BarChart3,
} from "lucide-react";
import type { IconType } from "./ui";
import { APP_HOST } from "@/lib/site";

export interface ShowcaseScreen {
  id: "dashboard" | "pos" | "inventory" | "sales" | "reports";
  label: string;
  title: string;
  description: string;
  highlights: readonly string[];
  src: string;
  alt: string;
  url: string;
  icon: IconType;
  /** Optional short real recording shown instead of the still image. */
  video?: { src: string; width: number; height: number; label: string };
}

/** Real captures of the current app (clean demo shop), 2880×1800 px. */
export const SCREEN_SIZE = { width: 2880, height: 1800 } as const;

export const SCREENS: readonly ShowcaseScreen[] = [
  {
    id: "pos",
    label: "Point of sale",
    title: "A fast counter for any shop",
    description:
      "Search by name, SKU or size, build the cart and take Cash, M-Pesa, Credit or Partial payment. It keeps working when the internet drops.",
    highlights: [
      "Cash, M-Pesa, Credit and Partial payments",
      "Optional delivery details and sale date",
      "Printable receipts after checkout",
    ],
    src: "/marketing/pos-cart-retail.jpg",
    alt: "Kazivida point of sale with product cards, a cart, and M-Pesa selected as the payment method",
    url: `${APP_HOST}/pos`,
    icon: ShoppingCart,
    video: {
      src: "/marketing/pos-sale-retail.webm",
      width: 1280,
      height: 800,
      label:
        "Screen recording of a sale: two products are added to the cart, M-Pesa is chosen, and the sale completes for KES 30,000.",
    },
  },
  {
    id: "inventory",
    label: "Inventory",
    title: "Know exactly what is on your shelves",
    description:
      "Every product with its SKU, size, category, price and quantity, plus clear In stock, Low and Out status.",
    highlights: [
      "Filter by room, category or name",
      "Excel and CSV import and export",
      "Sizes and variants with their own SKUs",
    ],
    src: "/marketing/inventory-retail.jpg",
    alt: "Kazivida inventory table listing products with SKU, size, category, price, quantity and stock status",
    url: `${APP_HOST}/inventory`,
    icon: Package,
  },
  {
    id: "sales",
    label: "Sales history",
    title: "Every sale on record",
    description:
      "Look up any sale by date or invoice, see who sold it and how it was paid, reprint the receipt, or void it when something was entered wrong.",
    highlights: [
      "Search by invoice, item or date range",
      "Staff and payment method on each sale",
      "Receipt reprint and void",
    ],
    src: "/marketing/sales-retail.jpg",
    alt: "Kazivida sales history listing sales with date, staff member, payment method and amount",
    url: `${APP_HOST}/sales`,
    icon: ReceiptText,
  },
  {
    id: "dashboard",
    label: "Dashboard",
    title: "Today's takings and low stock, at a glance",
    description:
      "Open the app and see revenue, completed sales, items running low and units in stock for the active shop.",
    highlights: [
      "Revenue, orders, low-stock and product counts",
      "Low-stock list with SKU, stock and minimum level",
      "Shortcuts to New Sale and Add Product",
    ],
    src: "/marketing/dashboard-retail.jpg",
    alt: "Kazivida dashboard showing today's revenue, completed sales, low-stock count and a low-stock alerts table for a sample shop",
    url: `${APP_HOST}/dashboard`,
    icon: LayoutDashboard,
  },
  {
    id: "reports",
    label: "Reports",
    title: "See which days and products earn the most",
    description:
      "Revenue by day for the last 7, 30 or 90 days or a custom range, plus order averages and product breakdowns. Export to CSV on paid plans.",
    highlights: [
      "Total revenue, orders and average order value",
      "Daily revenue chart",
      "CSV export (paid plans)",
    ],
    src: "/marketing/reports-retail.jpg",
    alt: "Kazivida reports page with total revenue, total orders, average order value and a daily revenue chart",
    url: `${APP_HOST}/reports`,
    icon: BarChart3,
  },
];

/** The hero leads with the point of sale: it is the screen that shows the product working. */
export const HERO_SCREEN = SCREENS[0];
