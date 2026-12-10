import { Suspense } from "react";
import type { Metadata } from "next";
import LandingNav from "@/components/landing/LandingNav";
import FooterSection from "@/components/landing/FooterSection";
import ContactSection from "@/components/landing/ContactSection";

export const metadata: Metadata = {
  title: "Contact",
  description:
    "Contact the Kazivida ERP team for product questions, multi-branch inquiries, or a demo request.",
  alternates: {
    canonical: "/contact",
  },
  robots: {
    index: true,
    follow: true,
  },
};

export default function ContactPage() {
  return (
    <div className="min-h-screen flex flex-col bg-[#F5F6FA] text-[#0B0D12]">
      <LandingNav />
      <main className="flex-1">
        <Suspense fallback={<div className="py-20" />}>
          <ContactSection />
        </Suspense>
      </main>
      <FooterSection />
    </div>
  );
}
