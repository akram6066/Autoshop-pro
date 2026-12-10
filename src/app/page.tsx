import { Suspense } from "react";
import type { Metadata } from "next";
import dynamic from "next/dynamic";
import LandingNav from "@/components/landing/LandingNav";
import HeroSection from "@/components/landing/HeroSection";
import OutcomesSection from "@/components/landing/OutcomesSection";
import MobileStickyCta from "@/components/landing/MobileStickyCta";
import ERPDashboardShowcase from "@/components/landing/ERPDashboardShowcase";
import FeaturesSection from "@/components/landing/FeaturesSection";
import MultiBranchSection from "@/components/landing/MultiBranchSection";
import HowItWorksSection from "@/components/landing/HowItWorksSection";
import TrustSecuritySection from "@/components/landing/TrustSecuritySection";
import ContactCTASection from "@/components/landing/ContactCTASection";
import FooterSection from "@/components/landing/FooterSection";
import { AuthCallbackHandler } from "@/components/AuthCallbackHandler";
import { LandingAuthRedirect } from "@/components/landing/LandingAuthRedirect";
import {
  fetchPlans,
  dbPlanToLanding,
  FALLBACK_PLANS,
  SELF_SERVICE_PLANS,
} from "@/lib/plans";

const PricingSection = dynamic(
  () =>
    import("@/components/landing/PricingSection").then((m) => ({
      default: m.PricingSection,
    })),
  { loading: () => <div className="min-h-[480px] bg-surface-2" /> },
);

const FAQSection = dynamic(() => import("@/components/landing/FAQSection"), {
  loading: () => <div className="min-h-[320px] bg-white" />,
});

export const metadata: Metadata = {
  title: {
    absolute:
      "Kazivida ERP — Inventory, Point of Sale & Multi-Branch Management",
  },
  description:
    "Manage inventory, point of sale, purchases, suppliers, stock transfers, and multiple branches with Kazivida ERP — an offline-first business management platform.",
  alternates: {
    canonical: "/",
  },
  openGraph: {
    type: "website",
    url: "https://kazivida.com",
    siteName: "Kazivida ERP",
    title: "Kazivida ERP — Know your stock. Close every sale.",
    description:
      "Manage inventory, sales, purchases, suppliers and multiple branches with one powerful business management platform.",
    images: [
      {
        url: "/marketing/pos-cart-retail.jpg",
        width: 2880,
        height: 1800,
        alt: "Kazivida ERP Business Dashboard",
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    title: "Kazivida ERP — Know your stock. Close every sale.",
    description:
      "Manage inventory, sales, purchases, suppliers and multiple branches with one powerful business management platform.",
    images: ["/marketing/pos-cart-retail.jpg"],
  },
  robots: {
    index: true,
    follow: true,
  },
};

// Pricing revalidates hourly so plan changes appear without a deploy
export const revalidate = 3600;

export default async function LandingPage() {
  const dbPlans = await fetchPlans();
  const mapped = dbPlans
    .filter((p) => (SELF_SERVICE_PLANS as readonly string[]).includes(p.name))
    .map(dbPlanToLanding);
  const plans = mapped.length > 0 ? mapped : FALLBACK_PLANS;
  const paidPrices = plans
    .map((p) => p.monthlyPrice)
    .filter((n): n is number => typeof n === "number" && n > 0);
  const startingPrice = paidPrices.length > 0 ? Math.min(...paidPrices) : null;

  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: "Kazivida ERP",
    applicationCategory: "BusinessApplication",
    operatingSystem: "Web",
    url: "https://kazivida.com",
    description:
      "Offline-first business management platform for inventory, point of sale, purchases, suppliers, and multi-branch operations.",
    publisher: {
      "@type": "Organization",
      name: "Kazivida",
      url: "https://kazivida.com",
    },
  };

  return (
    <div className="min-h-screen flex flex-col pb-16 lg:pb-0 bg-surface-2 text-ink-primary selection:bg-brand-500/15 selection:text-brand-700">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-[100] focus:px-4 focus:py-2 focus:rounded-lg focus:bg-brand-500 focus:text-white focus:text-sm focus:font-semibold"
      >
        Skip to main content
      </a>

      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: JSON.stringify(jsonLd).replace(/</g, "\\u003c"),
        }}
      />

      <LandingNav />

      <main id="main-content" className="flex-1">
        <HeroSection startingPrice={startingPrice} />
        <OutcomesSection />
        <ERPDashboardShowcase />
        <FeaturesSection />
        <MultiBranchSection />
        <HowItWorksSection />
        <TrustSecuritySection />
        <Suspense fallback={<div className="min-h-[480px] bg-surface-2" />}>
          <PricingSection plans={plans} />
        </Suspense>
        <Suspense fallback={<div className="min-h-[320px] bg-white" />}>
          <FAQSection />
        </Suspense>
        <ContactCTASection />
      </main>

      <FooterSection />
      <MobileStickyCta />

      {/* Silently forwards auth tokens to /api/auth/callback when Supabase
        falls back to the Site URL (landing page) instead of the intended
        emailRedirectTo URL. Zero visible UI — runs only when params present. */}
      <AuthCallbackHandler />
      <LandingAuthRedirect />
    </div>
  );
}
