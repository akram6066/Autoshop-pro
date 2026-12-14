"use client";

import { useState, useEffect } from "react";
import Image from "next/image";
import Link from "next/link";
import { Menu, X, ArrowRight } from "lucide-react";
import Container from "./Container";
import { useLandingSession } from "./useLandingSession";

const NAV_LINKS = [
  { href: "/", label: "Home" },
  { href: "/#showcase", label: "Platform" },
  { href: "/#features", label: "Features" },
  { href: "/#multi-branch", label: "Multi-Branch" },
  { href: "/#security", label: "Security" },
  { href: "/#pricing", label: "Pricing" },
  { href: "/#faq", label: "FAQ" },
] as const;

export default function LandingNav() {
  const [menuOpen, setMenuOpen] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  // Only platform admins get the shortcuts; customers never see them.
  const { signedIn, isAdmin } = useLandingSession();

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 12);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  useEffect(() => {
    document.body.style.overflow = menuOpen ? "hidden" : "";
    return () => {
      document.body.style.overflow = "";
    };
  }, [menuOpen]);

  useEffect(() => {
    if (!menuOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [menuOpen]);

  return (
    <header
      className={`sticky top-0 left-0 right-0 z-50 transition-all duration-200 ${
        scrolled
          ? "bg-white/95 backdrop-blur-md border-b border-black/10 shadow-[0_2px_12px_rgba(11,13,18,0.05)]"
          : "bg-white border-b border-black/[0.07]"
      }`}
    >
      <Container>
        <div className="flex items-center justify-between h-16 md:h-[72px] gap-4">
          <Link
            href="/"
            className="flex-shrink-0 flex items-center rounded-md focus-visible:outline-2 focus-visible:outline-brand-500 focus-visible:outline-offset-4"
            aria-label="Kazivida ERP Home"
          >
            <Image
              src="/logo-color.svg"
              alt="Kazivida ERP"
              width={182}
              height={40}
              className="h-7 sm:h-8 w-auto"
              loading="eager"
              fetchPriority="high"
            />
          </Link>

          {/* Desktop Navigation */}
          <nav
            aria-label="Primary navigation"
            className="hidden lg:flex items-center gap-6"
          >
            {NAV_LINKS.map((link) => (
              <Link
                key={link.href}
                href={link.href}
                className="text-[14px] font-medium text-ink-secondary hover:text-ink-primary transition-colors py-1"
              >
                {link.label}
              </Link>
            ))}
          </nav>

          {/* Desktop CTAs */}
          <div className="hidden md:flex items-center gap-3">
            {signedIn && isAdmin ? (
              <>
                {isAdmin && (
                  <Link
                    href="/admin"
                    className="px-4 py-2 text-[14px] font-medium text-ink-primary hover:text-brand-600 rounded-lg hover:bg-brand-50 transition-colors"
                  >
                    Admin
                  </Link>
                )}
                <Link
                  href="/dashboard"
                  className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-lg text-[14px] font-semibold text-white bg-brand-500 hover:bg-brand-600 active:bg-brand-700 transition-colors shadow-[0_1px_2px_rgba(30,63,209,0.25)]"
                >
                  Open app
                  <ArrowRight size={15} aria-hidden="true" />
                </Link>
              </>
            ) : (
              <>
                <Link
                  href="/login"
                  className="px-4 py-2 text-[14px] font-medium text-ink-primary hover:text-brand-600 rounded-lg hover:bg-brand-50 transition-colors"
                >
                  Sign In
                </Link>
                <Link
                  href="/signup"
                  className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-lg text-[14px] font-semibold text-white bg-brand-500 hover:bg-brand-600 active:bg-brand-700 transition-colors shadow-[0_1px_2px_rgba(30,63,209,0.25)]"
                >
                  Get Started
                  <ArrowRight size={15} aria-hidden="true" />
                </Link>
              </>
            )}
          </div>

          {/* Mobile Menu Toggle */}
          <button
            type="button"
            className="lg:hidden inline-flex items-center justify-center w-10 h-10 rounded-lg text-ink-primary hover:bg-surface-2 transition-colors"
            aria-label={menuOpen ? "Close menu" : "Open menu"}
            aria-expanded={menuOpen}
            aria-controls="mobile-navigation-drawer"
            onClick={() => setMenuOpen((prev) => !prev)}
          >
            {menuOpen ? (
              <X size={22} aria-hidden="true" />
            ) : (
              <Menu size={22} aria-hidden="true" />
            )}
          </button>
        </div>
      </Container>

      {/* Mobile Navigation Drawer */}
      {menuOpen && (
        <div
          id="mobile-navigation-drawer"
          className="lg:hidden fixed inset-x-0 top-16 md:top-[72px] bottom-0 z-40 bg-white border-t border-black/10 overflow-y-auto menu-slide-in"
        >
          <Container className="py-6 flex flex-col gap-2">
            <nav aria-label="Mobile navigation" className="flex flex-col">
              {NAV_LINKS.map((link) => (
                <Link
                  key={link.href}
                  href={link.href}
                  onClick={() => setMenuOpen(false)}
                  className="py-3.5 px-2 text-base font-medium text-ink-primary hover:text-brand-600 hover:bg-brand-50 border-b border-black/5 transition-colors"
                >
                  {link.label}
                </Link>
              ))}
              <Link
                href="/contact"
                onClick={() => setMenuOpen(false)}
                className="py-3.5 px-2 text-base font-medium text-ink-primary hover:text-brand-600 hover:bg-brand-50 border-b border-black/5 transition-colors"
              >
                Contact
              </Link>
            </nav>

            <div className="flex flex-col gap-3 pt-6">
              {signedIn && isAdmin ? (
                <>
                  {isAdmin && (
                    <Link
                      href="/admin"
                      onClick={() => setMenuOpen(false)}
                      className="w-full py-3 px-4 text-center text-[15px] font-semibold text-ink-primary bg-surface-2 hover:bg-black/5 border border-black/10 rounded-xl transition-colors"
                    >
                      Admin
                    </Link>
                  )}
                  <Link
                    href="/dashboard"
                    onClick={() => setMenuOpen(false)}
                    className="w-full py-3 px-4 text-center text-[15px] font-semibold text-white bg-brand-500 hover:bg-brand-600 rounded-xl transition-colors inline-flex items-center justify-center gap-2"
                  >
                    Open app
                    <ArrowRight size={16} aria-hidden="true" />
                  </Link>
                </>
              ) : (
                <>
                  <Link
                    href="/login"
                    onClick={() => setMenuOpen(false)}
                    className="w-full py-3 px-4 text-center text-[15px] font-semibold text-ink-primary bg-surface-2 hover:bg-black/5 border border-black/10 rounded-xl transition-colors"
                  >
                    Sign In
                  </Link>
                  <Link
                    href="/signup"
                    onClick={() => setMenuOpen(false)}
                    className="w-full py-3 px-4 text-center text-[15px] font-semibold text-white bg-brand-500 hover:bg-brand-600 rounded-xl transition-colors inline-flex items-center justify-center gap-2"
                  >
                    Get Started
                    <ArrowRight size={16} aria-hidden="true" />
                  </Link>
                </>
              )}
            </div>
          </Container>
        </div>
      )}
    </header>
  );
}
