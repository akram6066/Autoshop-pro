import Image from "next/image";
import { Check } from "lucide-react";

/**
 * The brand panel beside the login / signup form (desktop only).
 *
 * Deliberately plain: one flat brand colour (the same token as the primary button), the logo, a
 * headline, one sentence and three short points. Copy is general (Kazivida serves any shop that
 * sells products) and only states things that are true of the product.
 */

type Variant = "login" | "signup";

const COPY: Record<Variant, { title: string; lead: string }> = {
  login: {
    title: "Welcome back",
    lead: "Pick up where you left off. Your sales, stock and customers are waiting.",
  },
  signup: {
    title: "Run your shop with clarity",
    lead: "Set up in minutes and start selling today. No credit card needed.",
  },
};

const POINTS = [
  "Keeps selling when the internet drops",
  "Accepts M-Pesa and cash",
  "One shop or many, one account",
];

export default function AuthShowcase({ variant }: { variant: Variant }) {
  const { title, lead } = COPY[variant];

  return (
    <aside
      className="hidden flex-1 text-white lg:flex"
      style={{ background: "var(--color-brand-500)" }}
    >
      <div className="mx-auto flex w-full max-w-[520px] flex-col justify-between px-12 py-12 xl:px-16">
        <Image
          src="/kazivida-logo-horizontal-dark.svg"
          alt="Kazivida"
          width={146}
          height={32}
          priority
        />

        <div>
          <h2 className="text-balance text-4xl font-bold leading-tight tracking-tight xl:text-[2.6rem]">
            {title}
          </h2>
          <p className="mt-4 max-w-[420px] text-base leading-relaxed text-white/90">
            {lead}
          </p>

          <ul className="mt-9 space-y-3.5">
            {POINTS.map((point) => (
              <li key={point} className="flex items-center gap-3 text-[15px]">
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-white/20">
                  <Check className="h-3.5 w-3.5" strokeWidth={3} aria-hidden />
                </span>
                {point}
              </li>
            ))}
          </ul>
        </div>

        {/* Keeps the content visually centred between the logo and the bottom edge. */}
        <div aria-hidden="true" className="h-8" />
      </div>
    </aside>
  );
}
