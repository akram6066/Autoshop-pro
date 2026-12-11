import Link from "next/link";
import { MessageCircle } from "lucide-react";
import Container from "./Container";
import { ButtonLink } from "./ui";
import { WHATSAPP_URL } from "./contact";

export default function ContactCTASection() {
  return (
    <section
      aria-labelledby="cta-title"
      className="border-b border-black/[0.07] bg-surface-2 py-16 sm:py-20"
    >
      <Container>
        <div className="flex flex-col items-start justify-between gap-8 rounded-2xl bg-brand-700 px-6 py-10 text-white shadow-[var(--shadow-raised)] sm:px-12 sm:py-14 lg:flex-row lg:items-center">
          <div className="max-w-xl">
            <p className="mb-3 text-xs font-bold uppercase tracking-[0.12em] text-brand-100">
              Ready when you are
            </p>
            <h2
              id="cta-title"
              className="text-2xl font-bold tracking-tight text-balance sm:text-3xl lg:text-4xl"
            >
              Stop guessing your stock. Start free today.
            </h2>
            <p className="mt-3 text-sm leading-relaxed text-brand-100 sm:text-base">
              Set up your shop, add your products and take your first sale.
              Running more than one shop?{" "}
              <Link
                href="/contact?subject=demo"
                className="font-semibold text-white underline underline-offset-4 hover:text-brand-100"
              >
                Request a demo
              </Link>
              .
            </p>
          </div>
          <div className="flex w-full flex-col gap-3 sm:w-auto">
            <div className="flex flex-col gap-3 sm:flex-row">
              <ButtonLink href="/signup" variant="inverse" arrow>
                Start free
              </ButtonLink>
              <ButtonLink
                href={WHATSAPP_URL}
                variant="inverse-outline"
                external
              >
                <MessageCircle size={16} aria-hidden="true" />
                Chat on WhatsApp
              </ButtonLink>
            </div>
            <p className="text-center text-xs text-brand-100 sm:text-left">
              Free plan, no credit card required.
            </p>
          </div>
        </div>
      </Container>
    </section>
  );
}
