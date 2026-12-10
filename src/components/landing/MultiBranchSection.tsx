import Link from "next/link";
import { Boxes, Building2, MapPin, Users } from "lucide-react";
import {
  ButtonLink,
  IconTile,
  Section,
  SectionHeader,
  type IconType,
} from "./ui";

interface Point {
  icon: IconType;
  title: string;
  description: string;
}

const POINTS: readonly Point[] = [
  {
    icon: Building2,
    title: "See every shop together",
    description:
      "The All Shops overview shows today's combined revenue, orders and low-stock counts, with a card for each shop.",
  },
  {
    icon: Boxes,
    title: "Separate stock per shop",
    description:
      "Each shop has its own products, categories and storage rooms such as a showroom or warehouse, so counts never mix.",
  },
  {
    icon: Users,
    title: "Staff only where they work",
    description:
      "Add staff to specific shops. They can sell and manage stock while settings, billing, purchasing and reports stay with the owner.",
  },
] as const;

const EXAMPLE_SHOPS = [
  { name: "Main Store", rooms: "Front counter · Warehouse" },
  { name: "Westside Depot", rooms: "Retail floor · Back storage" },
] as const;

export default function MultiBranchSection() {
  return (
    <Section id="multi-branch" tone="muted" labelledBy="multi-branch-title">
      <div className="grid items-center gap-10 lg:grid-cols-12 lg:gap-14">
        <div className="lg:col-span-6">
          <SectionHeader
            id="multi-branch-title"
            eyebrow="More than one shop"
            title="Grow to a second shop without a second system"
            intro="Add shops to the same account, switch between them in one click, and keep each one's stock and staff separate."
            align="left"
            className="mb-8"
          />
          <ul className="space-y-5">
            {POINTS.map((point) => (
              <li key={point.title} className="flex items-start gap-4">
                <IconTile icon={point.icon} />
                <div>
                  <h3 className="text-[15px] font-bold">{point.title}</h3>
                  <p className="mt-1 text-sm leading-relaxed text-ink-secondary">
                    {point.description}
                  </p>
                </div>
              </li>
            ))}
          </ul>
          <p className="mt-6 text-sm text-ink-tertiary">
            How many shops you can add depends on your plan. See{" "}
            <Link
              className="font-semibold text-brand-700 underline-offset-2 hover:underline"
              href="/#pricing"
            >
              pricing
            </Link>
            .
          </p>
          <div className="mt-6">
            <ButtonLink href="/signup" arrow>
              Set up your shops
            </ButtonLink>
          </div>
        </div>

        <div className="lg:col-span-6" aria-hidden="true">
          <div className="rounded-2xl border border-black/[0.08] bg-white p-5 shadow-[var(--shadow-raised)] sm:p-7">
            <div className="rounded-xl bg-brand-700 p-5 text-white">
              <p className="text-xs font-semibold uppercase tracking-wider text-brand-100">
                All shops · today
              </p>
              <p className="mt-2 text-lg font-bold">
                Combined revenue, orders and low stock
              </p>
            </div>
            <div className="mx-auto h-5 w-px bg-black/15" />
            <div className="grid gap-4 sm:grid-cols-2">
              {EXAMPLE_SHOPS.map((shop) => (
                <div
                  key={shop.name}
                  className="rounded-xl border border-black/[0.08] bg-surface-2 p-4"
                >
                  <p className="flex items-center gap-1.5 text-sm font-bold">
                    <MapPin size={14} className="text-brand-500" />
                    {shop.name}
                  </p>
                  <p className="mt-2 text-xs text-ink-secondary">
                    {shop.rooms}
                  </p>
                  <p className="mt-3 rounded-md bg-brand-50 px-2.5 py-1.5 text-xs font-semibold text-brand-700">
                    Own stock · own staff
                  </p>
                </div>
              ))}
            </div>
            <p className="mt-4 text-center text-xs text-ink-tertiary">
              Illustration. Shop names are examples.
            </p>
          </div>
        </div>
      </div>
    </Section>
  );
}
