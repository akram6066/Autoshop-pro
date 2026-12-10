import {
  Package,
  ShoppingCart,
  WifiOff,
  HandCoins,
  BellRing,
  Building2,
  ArrowLeftRight,
  Truck,
  UserCheck,
  FileSpreadsheet,
  Receipt,
  BarChart3,
} from "lucide-react";
import { Card, IconTile, Section, SectionHeader, type IconType } from "./ui";

interface Feature {
  icon: IconType;
  title: string;
  description: string;
}

const CORE_FEATURES: readonly Feature[] = [
  {
    icon: Package,
    title: "Stock you can trust",
    description:
      "Track every product by SKU, size and storage room. Each sale, restock, adjustment and transfer is written to a stock ledger.",
  },
  {
    icon: ShoppingCart,
    title: "A counter that keeps up",
    description:
      "Search by name, SKU or size, add to the cart and take Cash, M-Pesa, Credit or Partial payment. Add delivery details or set the sale date when you need to.",
  },
  {
    icon: WifiOff,
    title: "Sells through bad internet",
    description:
      "Install it as an app. Sales and stock changes are saved on the device and sent in order when the connection comes back.",
  },
  {
    icon: HandCoins,
    title: "Customer credit, tracked",
    description:
      "Record credit and part payments against a customer and see who still owes you, instead of keeping it in a notebook.",
  },
  {
    icon: BellRing,
    title: "Low-stock warnings",
    description:
      "Set a minimum per product. Items running low or out show on the dashboard, on the Stock Alerts page and in your notifications.",
  },
  {
    icon: Building2,
    title: "Several shops, one login",
    description:
      "Owners can run more than one shop, switch between them from the header, and give each staff member access to the shops they work in.",
  },
] as const;

const ALSO_INCLUDED: readonly Feature[] = [
  {
    icon: FileSpreadsheet,
    title: "Excel and CSV import",
    description: "Bring in your existing price list.",
  },
  {
    icon: Receipt,
    title: "Printable receipts",
    description: "Reprint any past sale.",
  },
  {
    icon: ArrowLeftRight,
    title: "Room-to-room transfers",
    description: "Move stock inside a shop.",
  },
  {
    icon: Truck,
    title: "Optional purchasing",
    description: "Suppliers, orders and what you owe.",
  },
  {
    icon: UserCheck,
    title: "Owner and staff roles",
    description: "Staff sell; owners manage.",
  },
  {
    icon: BarChart3,
    title: "Sales reports",
    description: "By day, with CSV export on paid plans.",
  },
] as const;

export default function FeaturesSection() {
  return (
    <Section id="features" labelledBy="features-title">
      <SectionHeader
        id="features-title"
        eyebrow="What you get"
        title="Everything a shop counter needs, nothing it doesn't"
        intro="Built around the daily jobs of a shop: selling, counting stock, and knowing what customers owe."
      />

      <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
        {CORE_FEATURES.map((feature) => (
          <Card
            key={feature.title}
            className="transition-colors hover:border-brand-500/40"
          >
            <IconTile icon={feature.icon} />
            <h3 className="mt-4 text-[17px] font-bold">{feature.title}</h3>
            <p className="mt-2 text-sm leading-relaxed text-ink-secondary">
              {feature.description}
            </p>
          </Card>
        ))}
      </div>

      <div className="mt-10 rounded-xl border border-black/[0.08] bg-surface-2 p-5 sm:p-6">
        <h3 className="text-sm font-bold uppercase tracking-wider text-ink-tertiary">
          Also included
        </h3>
        <ul className="mt-4 grid gap-x-6 gap-y-4 sm:grid-cols-2 lg:grid-cols-3">
          {ALSO_INCLUDED.map((item) => {
            const Icon = item.icon;
            return (
              <li key={item.title} className="flex items-start gap-3">
                <Icon
                  size={18}
                  className="mt-0.5 flex-shrink-0 text-brand-500"
                  aria-hidden="true"
                />
                <span className="text-sm">
                  <strong className="font-semibold">{item.title}.</strong>{" "}
                  <span className="text-ink-secondary">{item.description}</span>
                </span>
              </li>
            );
          })}
        </ul>
      </div>
    </Section>
  );
}
