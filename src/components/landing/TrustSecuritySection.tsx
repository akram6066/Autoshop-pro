import { Database, LockKeyhole, RefreshCw, UserCog } from "lucide-react";
import { IconTile, Section, SectionHeader, type IconType } from "./ui";

interface Assurance {
  icon: IconType;
  title: string;
  description: string;
}

/** Every line here maps to something implemented: Supabase Auth + middleware, RLS per shop, owner/staff roles, offline queue. */
const ASSURANCES: readonly Assurance[] = [
  {
    icon: Database,
    title: "Each shop's data stays separate",
    description:
      "Records are scoped to the shop they belong to and enforced in the database, so one shop cannot see another's stock or sales.",
  },
  {
    icon: UserCog,
    title: "Staff see only what they should",
    description:
      "Staff can sell and manage stock. Billing, settings, reports and supplier purchasing are for owners.",
  },
  {
    icon: LockKeyhole,
    title: "Signed-in access only",
    description:
      "Shop pages require a verified sign-in. Connections are encrypted over HTTPS.",
  },
  {
    icon: RefreshCw,
    title: "Nothing lost when offline",
    description:
      "Sales made without internet are kept on the device and sent in the order they happened once you reconnect.",
  },
] as const;

export default function TrustSecuritySection() {
  return (
    <Section id="security" labelledBy="security-title">
      <div className="grid gap-10 lg:grid-cols-12 lg:gap-14">
        <div className="lg:col-span-5">
          <SectionHeader
            id="security-title"
            eyebrow="Your data"
            title="Your numbers stay yours"
            intro="Your stock and sales are the heart of the business. Kazivida is built so they stay private, correct and available."
            align="left"
            className="mb-0"
          />
        </div>
        <ul className="grid gap-5 sm:grid-cols-2 lg:col-span-7">
          {ASSURANCES.map((item) => (
            <li
              key={item.title}
              className="rounded-xl border border-black/[0.08] bg-surface-2 p-6"
            >
              <IconTile icon={item.icon} />
              <h3 className="mt-4 text-base font-bold">{item.title}</h3>
              <p className="mt-2 text-sm leading-relaxed text-ink-secondary">
                {item.description}
              </p>
            </li>
          ))}
        </ul>
      </div>
    </Section>
  );
}
