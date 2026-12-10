"use client";

import { useState } from "react";
import Container from "./Container";
import Link from "next/link";
import { ArrowRight, Check, Clock } from "lucide-react";
import { PlanCard } from "./PlanCard";
import type { PricingPlan } from "@/lib/pricing";

interface PricingSectionProps {
  plans: PricingPlan[];
}

export function PricingSection({ plans }: PricingSectionProps) {
  const [isAnnual, setIsAnnual] = useState(false);
  const maxDiscount = Math.max(
    0,
    ...plans.map((p) => p.annualDiscountPct ?? 0),
  );

  return (
    <section
      id="pricing"
      className="py-16 sm:py-20 lg:py-24 bg-surface-2 border-b border-black/10"
    >
      <Container>
        <div className="max-w-2xl mx-auto text-center mb-10 sm:mb-12">
          <p className="text-xs font-bold tracking-[0.12em] uppercase text-brand-700 mb-3">
            Pricing
          </p>
          <h2 className="text-2xl sm:text-4xl font-bold tracking-[-0.02em] text-ink-primary mb-4">
            Transparent plans for single shops and multi-branch teams
          </h2>
          <p className="text-base sm:text-lg text-ink-secondary leading-relaxed mb-8">
            Start on the Free plan with no credit card required, or choose a
            paid plan when you need additional branches, products, staff, or
            reporting.
          </p>

          {maxDiscount > 0 && (
            <div
              role="group"
              aria-label="Billing interval"
              className="inline-flex items-center gap-1 p-1 rounded-xl bg-white border border-black/10 shadow-xs"
            >
              <button
                type="button"
                aria-pressed={!isAnnual}
                onClick={() => setIsAnnual(false)}
                className={`px-5 py-2 rounded-lg text-sm font-semibold transition-colors cursor-pointer ${
                  !isAnnual
                    ? "bg-brand-500 text-white"
                    : "text-ink-secondary hover:text-ink-primary"
                }`}
              >
                Monthly
              </button>
              <button
                type="button"
                aria-pressed={isAnnual}
                onClick={() => setIsAnnual(true)}
                className={`px-5 py-2 rounded-lg text-sm font-semibold transition-colors inline-flex items-center gap-2 cursor-pointer ${
                  isAnnual
                    ? "bg-brand-500 text-white"
                    : "text-ink-secondary hover:text-ink-primary"
                }`}
              >
                <span>Annual</span>
                <span
                  className={`text-[11px] font-bold px-2 py-0.5 rounded-full ${
                    isAnnual
                      ? "bg-white/20 text-white"
                      : "bg-brand-50 text-brand-600"
                  }`}
                >
                  Save {maxDiscount}%
                </span>
              </button>
            </div>
          )}
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-stretch">
          {plans.map((plan) => (
            <PlanCard key={plan.id} plan={plan} isAnnual={isAnnual} />
          ))}
        </div>

        {/* Enterprise: not self-service. Warehouse management is planned, not released. */}
        <div className="mt-6 grid gap-6 rounded-2xl border border-black/10 bg-white p-6 shadow-[0_4px_16px_rgba(11,13,18,0.04)] sm:p-8 lg:grid-cols-12 lg:items-center">
          <div className="lg:col-span-5">
            <h3 className="text-sm font-bold uppercase tracking-[0.08em] text-brand-700">
              Enterprise
            </h3>
            <p className="mt-2 text-2xl font-extrabold tracking-tight text-ink-primary">
              Custom pricing
            </p>
            <p className="mt-2 text-sm leading-relaxed text-ink-secondary">
              For larger businesses that need limits beyond the Business plan.
              We set it up with you.
            </p>
            <Link
              href="/contact?subject=enterprise"
              className="mt-5 inline-flex items-center justify-center gap-2 rounded-xl border border-black/10 bg-surface-2 px-5 py-3 text-[15px] font-semibold text-ink-primary transition-colors hover:bg-brand-50 hover:text-brand-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-500"
            >
              Talk to us
              <ArrowRight size={16} aria-hidden="true" />
            </Link>
          </div>
          <div className="lg:col-span-7">
            <ul className="space-y-3">
              <li className="flex items-start gap-2.5 text-sm font-medium text-ink-primary">
                <span className="mt-0.5 flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-full bg-brand-50 text-brand-500">
                  <Check size={12} aria-hidden="true" />
                </span>
                Limits tailored to your business
              </li>
              <li className="flex items-start gap-2.5 text-sm font-medium text-ink-primary">
                <span className="mt-0.5 flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-full bg-brand-50 text-brand-500">
                  <Check size={12} aria-hidden="true" />
                </span>
                Everything in Business
              </li>
              <li className="flex items-start gap-2.5 text-sm font-medium text-ink-primary">
                <span className="mt-0.5 flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-full bg-surface-2 text-ink-tertiary">
                  <Clock size={12} aria-hidden="true" />
                </span>
                <span>
                  Warehouse management{" "}
                  <span className="ml-1 inline-flex rounded-full border border-brand-100 bg-brand-50 px-2 py-0.5 text-[11px] font-bold uppercase tracking-wide text-brand-700">
                    Coming soon
                  </span>
                </span>
              </li>
            </ul>
          </div>
        </div>

        <div className="mt-8 rounded-xl bg-white border border-black/10 px-5 py-4 text-center">
          <p className="text-xs sm:text-sm text-ink-secondary">
            All prices are in Kenyan Shillings (KES) ·{" "}
            {isAnnual ? "Billed annually" : "Billed monthly"} · M-Pesa payment
            supported on paid plans. Every plan has usage limits, shown on each
            plan card: products and staff per shop, shops, and sales per month.
          </p>
        </div>
      </Container>
    </section>
  );
}
