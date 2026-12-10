import Link from "next/link";
import { Check, X, ArrowRight } from "lucide-react";
import type { PricingPlan } from "@/lib/pricing";
import { perMonthKes } from "@/lib/subscription/pricing";

export function PlanCard({
  plan,
  isAnnual = false,
}: {
  plan: PricingPlan;
  isAnnual?: boolean;
}) {
  const isPaid = (plan.monthlyPrice ?? 0) > 0;
  const hasDiscount = isAnnual && isPaid && plan.annualDiscountPct > 0;
  const displayPrice =
    plan.monthlyPrice !== null && hasDiscount
      ? perMonthKes(plan.monthlyPrice, plan.annualDiscountPct, "annual")
      : plan.monthlyPrice;

  const ctaHref =
    isPaid && isAnnual ? `${plan.ctaHref}&interval=annual` : plan.ctaHref;

  return (
    <div
      className={`relative rounded-2xl flex flex-col h-full p-6 sm:p-8 transition-shadow ${
        plan.highlighted
          ? "bg-white border-2 border-brand-500 shadow-[0_18px_48px_-12px_rgba(39,82,232,0.18)]"
          : "bg-white border border-black/10 shadow-[0_4px_16px_rgba(11,13,18,0.04)]"
      }`}
    >
      {/* Top Badge */}
      {(plan.badge || (plan.freeTrial && !plan.badge)) && (
        <div className="mb-4">
          <span
            className={`inline-flex items-center px-3 py-1 rounded-full text-xs font-bold tracking-wide uppercase ${
              plan.highlighted
                ? "bg-brand-500 text-white"
                : "bg-brand-50 text-brand-700 border border-brand-100"
            }`}
          >
            {plan.badge ?? "1 month free"}
          </span>
        </div>
      )}

      {/* Plan Name */}
      <div className="mb-3">
        <h3 className="text-sm font-bold tracking-[0.08em] uppercase text-brand-700">
          {plan.name}
        </h3>
      </div>

      {/* Price */}
      <div className="flex items-baseline gap-1.5 mb-2 flex-wrap">
        {plan.monthlyPrice === 0 ? (
          <span className="text-4xl font-extrabold text-ink-primary tracking-tight">
            Free
          </span>
        ) : (
          <>
            <span className="text-sm font-semibold text-ink-tertiary">
              {plan.currency}
            </span>
            <span className="text-4xl font-extrabold text-ink-primary tracking-tight tabular-nums">
              {displayPrice?.toLocaleString()}
            </span>
            <span className="text-sm font-medium text-ink-tertiary">/mo</span>
          </>
        )}
      </div>

      {hasDiscount && plan.monthlyPrice !== null ? (
        <p className="text-xs font-medium text-ink-tertiary mb-3">
          <span className="line-through">
            {plan.currency} {plan.monthlyPrice.toLocaleString()}
          </span>{" "}
          · Save {plan.annualDiscountPct}% billed annually
        </p>
      ) : (
        <div className="mb-3 h-4" aria-hidden="true" />
      )}

      {/* Description */}
      <p className="text-sm text-ink-secondary leading-relaxed mb-6 min-h-[2.75rem]">
        {plan.description}
      </p>

      {/* CTA */}
      <Link
        href={ctaHref}
        className={`inline-flex items-center justify-center gap-2 py-3 px-5 rounded-xl font-semibold text-[15px] transition-colors ${
          plan.highlighted
            ? "bg-brand-500 text-white hover:bg-brand-600 active:bg-brand-700 shadow-[0_2px_8px_rgba(59,110,245,0.28)]"
            : "bg-surface-2 text-ink-primary hover:bg-brand-50 hover:text-brand-600 border border-black/10"
        }`}
      >
        <span>{plan.cta}</span>
        <ArrowRight size={16} aria-hidden="true" />
      </Link>

      {/* Divider */}
      <div className="flex items-center gap-3 my-6">
        <div className="flex-1 h-px bg-black/10" />
        <span className="text-[11px] font-bold tracking-[0.08em] uppercase text-ink-tertiary">
          Plan details
        </span>
        <div className="flex-1 h-px bg-black/10" />
      </div>

      {/* Features */}
      <ul className="space-y-3 flex-1">
        {plan.features.map((f) => (
          <li
            key={f.label}
            className={`flex items-start gap-2.5 text-sm ${
              f.included ? "text-ink-primary" : "text-black/25"
            }`}
          >
            {f.included ? (
              <span className="mt-0.5 w-5 h-5 rounded-full bg-brand-50 text-brand-500 flex items-center justify-center flex-shrink-0">
                <Check size={12} aria-hidden="true" />
              </span>
            ) : (
              <span className="mt-0.5 w-5 h-5 rounded-full bg-surface-2 text-black/25 flex items-center justify-center flex-shrink-0">
                <X size={11} aria-hidden="true" />
              </span>
            )}
            <span className={f.included ? "font-medium" : "line-through"}>
              {f.label}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
