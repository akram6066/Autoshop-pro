import Image from "next/image";
import { CheckCircle2, MessageCircle, Store } from "lucide-react";
import Container from "./Container";
import { Badge, BrowserFrame, ButtonLink } from "./ui";
import { WHATSAPP_URL } from "./contact";
import { APP_HOST } from "@/lib/site";

interface HeroSectionProps {
  /** Cheapest paid monthly price in KES, from the live plans. */
  startingPrice: number | null;
}

/** Real captures of the POS with sample shop data: one wide desktop crop and the app's own phone layout. */
const DESKTOP = {
  src: "/marketing/hero-desktop-retail.jpg",
  width: 2296,
  height: 1208,
} as const;
const PHONE = {
  src: "/marketing/hero-mobile-retail.jpg",
  width: 1170,
  height: 2340,
} as const;

export default function HeroSection({ startingPrice }: HeroSectionProps) {
  const proofPoints = [
    "Works offline at the counter",
    "Stock updates with every sale",
    startingPrice
      ? `Free plan, paid from KES ${startingPrice.toLocaleString("en-KE")}/month`
      : "Free plan, no credit card",
  ];

  return (
    <section
      aria-labelledby="hero-title"
      className="relative overflow-hidden border-b border-black/[0.07] bg-white pb-14 pt-10 sm:pb-16 sm:pt-12 lg:pb-16 lg:pt-10"
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-[520px] bg-gradient-to-b from-brand-50 via-surface-2/40 to-transparent"
      />
      <Container className="relative">
        <div className="grid items-center gap-10 lg:grid-cols-12 lg:gap-10">
          <div className="text-center lg:col-span-5 lg:text-left">
            <Badge icon={Store}>For any shop that sells products</Badge>
            <h1
              id="hero-title"
              className="mt-5 text-[2.125rem] font-bold leading-[1.1] tracking-tight text-balance sm:text-5xl lg:text-[2.75rem] xl:text-[3.25rem]"
            >
              Know your stock.{" "}
              <span className="text-brand-600">Close every sale.</span>
            </h1>
            <p className="mx-auto mt-4 max-w-xl text-base leading-relaxed text-ink-secondary sm:text-lg lg:mx-0">
              Take M-Pesa, cash or credit at the counter, and watch your stock
              update with every sale. It keeps selling when the internet goes
              down.
            </p>
            <div className="mt-6 flex flex-col items-stretch justify-center gap-3 sm:flex-row sm:items-center lg:justify-start">
              <ButtonLink href="/signup" arrow>
                Start free
              </ButtonLink>
              <ButtonLink href={WHATSAPP_URL} variant="secondary" external>
                <MessageCircle
                  size={17}
                  className="text-success"
                  aria-hidden="true"
                />
                Chat on WhatsApp
              </ButtonLink>
            </div>
            <ul className="mt-5 flex flex-col items-center gap-2 text-[13px] font-medium text-ink-secondary sm:flex-row sm:flex-wrap sm:justify-center sm:gap-x-6 lg:justify-start">
              {proofPoints.map((point) => (
                <li key={point} className="inline-flex items-center gap-1.5">
                  <CheckCircle2
                    size={15}
                    className="flex-shrink-0 text-brand-500"
                    aria-hidden="true"
                  />
                  {point}
                </li>
              ))}
            </ul>
          </div>

          {/* Product: real POS screens. Desktop frame from sm up; the app's own phone layout on small screens. */}
          <div className="lg:col-span-7">
            <BrowserFrame
              url={`${APP_HOST}/pos`}
              className="hidden shadow-[0_32px_80px_-28px_rgba(11,13,18,0.4)] sm:block xl:-mr-6"
            >
              <Image
                src={DESKTOP.src}
                alt="Kazivida point of sale: a product grid with category, SKU, price and stock, and a cart with two items, M-Pesa selected and a Charge button"
                width={DESKTOP.width}
                height={DESKTOP.height}
                sizes="(max-width: 1024px) 94vw, 760px"
                loading="eager"
                fetchPriority="high"
                className="block h-auto w-full"
              />
            </BrowserFrame>

            <div className="relative mx-auto w-[248px] sm:hidden">
              <div
                aria-hidden="true"
                className="absolute -inset-x-6 inset-y-8 -z-10 rounded-full bg-brand-100/60 blur-2xl"
              />
              <div className="overflow-hidden rounded-[2rem] border-[7px] border-ink-primary bg-ink-primary shadow-[0_24px_50px_-14px_rgba(11,13,18,0.45)]">
                <Image
                  src={PHONE.src}
                  alt="Kazivida on a phone: the cart with two items, M-Pesa selected and a Charge button"
                  width={PHONE.width}
                  height={PHONE.height}
                  sizes="248px"
                  loading="eager"
                  fetchPriority="high"
                  className="block h-auto w-full rounded-[1.4rem]"
                />
              </div>
            </div>
          </div>
        </div>
      </Container>
    </section>
  );
}
