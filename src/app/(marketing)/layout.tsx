import type { ReactNode } from "react";
import { RouteErrorBoundary } from "@/components/ErrorBoundary";
import LandingNav from "@/components/landing/LandingNav";
import FooterSection from "@/components/landing/FooterSection";

export default function MarketingLayout({ children }: { children: ReactNode }) {
  return (
    <RouteErrorBoundary>
      <div className="min-h-screen flex flex-col bg-white text-[#0B0D12]">
        <LandingNav />
        <main className="flex-1">{children}</main>
        <FooterSection />
      </div>
    </RouteErrorBoundary>
  );
}
