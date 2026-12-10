import Image from "next/image";
import Link from "next/link";
import Container from "./Container";

const FOOTER_COLUMNS = [
  {
    heading: "Platform",
    links: [
      { href: "/#showcase", label: "ERP Showcase" },
      { href: "/#features", label: "Features" },
      { href: "/#multi-branch", label: "Multi-Branch" },
      { href: "/#security", label: "Security" },
    ],
  },
  {
    heading: "Getting Started",
    links: [
      { href: "/#pricing", label: "Pricing" },
      { href: "/#faq", label: "FAQ" },
      { href: "/signup", label: "Create Account" },
      { href: "/login", label: "Sign In" },
    ],
  },
  {
    heading: "Company & Legal",
    links: [
      { href: "/contact", label: "Contact" },
      { href: "/privacy", label: "Privacy Policy" },
      { href: "/terms", label: "Terms of Service" },
    ],
  },
] as const;

export default function FooterSection() {
  return (
    <footer className="bg-white border-t border-black/10 pt-14 pb-10">
      <Container>
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-10 lg:gap-12 pb-12 border-b border-black/10">
          {/* Brand Summary */}
          <div className="lg:col-span-4">
            <Link
              href="/"
              className="inline-block mb-4"
              aria-label="Kazivida ERP Home"
            >
              <Image
                src="/logo-color.svg"
                alt="Kazivida ERP"
                width={182}
                height={40}
                className="h-8 w-auto"
              />
            </Link>
            <p className="text-sm text-ink-secondary leading-relaxed max-w-sm">
              Kazivida ERP is a business management platform for inventory,
              point of sale, purchases, suppliers, and multi-branch operations —
              built with offline-first reliability.
            </p>
          </div>

          {/* Navigation Columns */}
          <div className="lg:col-span-8 grid grid-cols-2 sm:grid-cols-3 gap-8">
            {FOOTER_COLUMNS.map((col) => (
              <div key={col.heading}>
                <h2 className="text-xs font-bold tracking-[0.08em] uppercase text-ink-primary mb-4">
                  {col.heading}
                </h2>
                <ul className="space-y-2.5">
                  {col.links.map((link) => (
                    <li key={link.label}>
                      <Link
                        href={link.href}
                        className="text-sm text-ink-secondary hover:text-brand-600 transition-colors"
                      >
                        {link.label}
                      </Link>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </div>

        <div className="pt-6 flex flex-col sm:flex-row items-center justify-between gap-4 text-xs text-ink-tertiary">
          <p>© {new Date().getFullYear()} Kazivida. All rights reserved.</p>
          <div className="flex items-center gap-5">
            <Link
              href="/privacy"
              className="hover:text-ink-primary transition-colors"
            >
              Privacy
            </Link>
            <Link
              href="/terms"
              className="hover:text-ink-primary transition-colors"
            >
              Terms
            </Link>
            <Link
              href="/contact"
              className="hover:text-ink-primary transition-colors"
            >
              Support
            </Link>
          </div>
        </div>
      </Container>
    </footer>
  );
}
