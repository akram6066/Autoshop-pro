"use client";

import { useState, useRef, useEffect } from "react";
import Link from "next/link";
import Image from "next/image";
import { usePathname } from "next/navigation";
import { ThemeToggle } from "@/components/ui/ThemeToggle";
import { SyncBadge } from "./SyncBadge";
import { NotificationBell } from "./NotificationBell";
import { ShopSwitcher } from "./ShopSwitcher";
import { NavList, useVisibleNav } from "./NavList";
import { GlobalSearch } from "./search/GlobalSearch";
import {
  useAuthStore,
  selectProfile,
  selectShops,
  selectIsPaidPlan,
  selectPlanName,
} from "@/stores/authStore";

interface ShopHeaderProps {
  role: string | null;
  shopId: string | null;
  onSignOut: () => Promise<void>;
}

export function ShopHeader({ role, shopId, onSignOut }: ShopHeaderProps) {
  const pathname = usePathname();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const profile = useAuthStore(selectProfile);
  const user = useAuthStore((s) => s.user);
  const isPaidPlan = useAuthStore(selectIsPaidPlan);
  // Staff-only accounts have nothing to switch to or manage. Keyed on owning ANY
  // shop (not the active shop's role) so an owner who is staff elsewhere can
  // still get back to their own shop.
  const canSwitchShops = useAuthStore(selectShops).some(
    (s) => s.role === "owner",
  );
  const planName = useAuthStore(selectPlanName);

  let supportHref = "/contact";
  let supportLabel = "Help & Support";
  if (planName === "ultra_pro") {
    supportHref = `https://wa.me/254799964428?text=Hi!%20I%20need%20priority%20support%20for%20my%20Ultra%20Pro%20shop%20(Shop%20ID:%20${shopId ?? ""})`;
    supportLabel = "Priority WhatsApp Support";
  } else if (planName === "pro") {
    supportHref = `https://wa.me/254799964428?text=Hi!%20I%20need%20support%20for%20my%20Pro%20shop%20(Shop%20ID:%20${shopId ?? ""})`;
    supportLabel = "WhatsApp Support";
  }

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setUserMenuOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  // Lock body scroll when mobile nav is open
  useEffect(() => {
    if (mobileOpen) {
      document.body.style.overflow = "hidden";
    } else {
      document.body.style.overflow = "";
    }
    return () => {
      document.body.style.overflow = "";
    };
  }, [mobileOpen]);

  // Close mobile nav on route change
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setMobileOpen(false);
  }, [pathname]);

  // Mobile only: slide the header away while scrolling down, bring it back on
  // any upward scroll. Desktop keeps it fixed.
  const [scrolledAway, setScrolledAway] = useState(false);
  useEffect(() => {
    const mobile = window.matchMedia("(max-width: 1023px)");
    let lastY = window.scrollY;
    let frame = 0;

    function update() {
      frame = 0;
      const y = window.scrollY;
      if (!mobile.matches || y < 80) {
        setScrolledAway(false);
        lastY = y;
        return;
      }
      const delta = y - lastY;
      if (Math.abs(delta) < 8) return; // ignore jitter / momentum noise
      setScrolledAway(delta > 0);
      lastY = y;
    }
    function onScroll() {
      if (!frame) frame = requestAnimationFrame(update);
    }

    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);

  // Never hide while a menu is open (the user is interacting with the header).
  const hidden = scrolledAway && !mobileOpen && !userMenuOpen;

  // Let sticky content elsewhere follow the header (see --header-offset in globals.css).
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.headerHidden = String(hidden);
    return () => {
      delete root.dataset.headerHidden;
    };
  }, [hidden]);

  const visibleNav = useVisibleNav(role, isPaidPlan);

  return (
    <header
      className={`sticky top-0 z-40 border-b border-[var(--color-border-subtle)] transition-transform duration-200 motion-reduce:transition-none ${
        hidden ? "-translate-y-full" : "translate-y-0"
      }`}
      // Keyboard users tabbing into a hidden header bring it back.
      onFocusCapture={() => setScrolledAway(false)}
      style={{
        background: "var(--color-popup-bg, #ffffff)",
        /* No backdrop-filter on the header — it creates a stacking context
           that clips child fixed-position popups and makes them appear
           transparent/blurred. Use a solid opaque background instead. */
      }}
    >
      <div className="flex items-center justify-between px-4 sm:px-6 h-[var(--header-h)]">
        {/* Left Side (Mobile Hamburger & Logo) */}
        <div className="flex items-center gap-4 lg:hidden">
          <button
            type="button"
            onClick={() => setMobileOpen((o) => !o)}
            className="text-[var(--color-ink-secondary)] hover:text-[var(--color-ink-primary)] transition-colors p-2 -ml-2"
          >
            {mobileOpen ? (
              <svg
                width="24"
                height="24"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth="2"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M6 18L18 6M6 6l12 12"
                />
              </svg>
            ) : (
              <svg
                width="24"
                height="24"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth="2"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M4 6h16M4 12h16M4 18h16"
                />
              </svg>
            )}
          </button>
          <Link
            href="/dashboard"
            aria-label="Kazivida"
            className="flex items-center gap-2 shrink-0"
          >
            {/* Phones: square icon mark only. The wide wordmark gets squeezed by the header tools. */}
            <Image
              src="/kazivida-favicon.svg"
              alt="Kazivida"
              width={32}
              height={32}
              priority
              className="h-8 w-8 shrink-0 sm:hidden"
            />
            {/* sm and up: full wordmark, never allowed to shrink or distort */}
            <Image
              src="/logo-color.svg"
              alt="Kazivida"
              width={218}
              height={48}
              priority
              className="h-6 w-auto max-w-none shrink-0 hidden sm:block dark:sm:hidden"
            />
            <Image
              src="/logo-dark.svg"
              alt="Kazivida"
              width={218}
              height={48}
              priority
              className="h-6 w-auto max-w-none shrink-0 hidden dark:sm:block"
            />
          </Link>
        </div>

        {/* Search: icon pushed right on phones, optically centered with generous left space on desktop */}
        <div className="flex-1 min-w-0 flex justify-end lg:justify-center px-2 sm:px-3 lg:pl-14 xl:pl-28 2xl:pl-44 lg:pr-6">
          <GlobalSearch />
        </div>

        {/* Right side Tools */}
        <div className="flex items-center gap-2 sm:gap-4 flex-shrink-0">
          <ThemeToggle />
          <NotificationBell shopId={shopId} />
          <SyncBadge shopId={shopId} />

          {canSwitchShops && (
            <div className="hidden sm:block h-6 w-px bg-[var(--color-border)] mx-1"></div>
          )}

          {canSwitchShops && (
            <div className="hidden sm:block">
              <ShopSwitcher />
            </div>
          )}

          {/* User Menu */}
          <div className="relative" ref={menuRef}>
            <button
              type="button"
              onClick={() => setUserMenuOpen((o) => !o)}
              className="flex items-center justify-center w-10 h-10 rounded-full bg-[var(--color-surface-2)] border border-[var(--color-border)] hover:border-[var(--color-brand-500)] transition-colors shadow-inner"
            >
              {profile?.full_name?.trim() ? (
                <span className="text-sm font-bold text-[var(--color-ink-primary)]">
                  {profile.full_name.trim().charAt(0).toUpperCase()}
                </span>
              ) : (
                <svg
                  width="18"
                  height="18"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  className="text-[var(--color-ink-secondary)]"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth="2"
                    d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z"
                  />
                </svg>
              )}
            </button>

            {userMenuOpen && (
              <div
                className="absolute right-0 mt-3 w-56 rounded-xl z-50 animate-fade-in-up overflow-hidden"
                style={{
                  background: "var(--color-popup-bg, #ffffff)",
                  border: "1px solid var(--color-border)",
                  boxShadow:
                    "var(--color-popup-shadow, 0 8px 32px rgba(0,0,0,0.18))",
                }}
              >
                <div
                  className="px-4 py-3 border-b border-[var(--color-border-subtle)]"
                  style={{ background: "var(--color-popup-header, #f8f9fc)" }}
                >
                  <p className="text-sm font-medium text-[var(--color-ink-primary)] truncate">
                    {profile?.full_name?.trim() || "No Name Set"}
                  </p>
                  <p className="text-xs text-[var(--color-ink-secondary)] mt-0.5 truncate">
                    {user?.email}
                  </p>
                </div>

                <div className="p-2 space-y-1">
                  <Link
                    href="/profile"
                    onClick={() => setUserMenuOpen(false)}
                    className="block px-3 py-2 text-sm text-[var(--color-ink-secondary)] hover:text-[var(--color-ink-primary)] hover:bg-[var(--color-surface-2)] rounded-lg transition-colors"
                  >
                    Profile Settings
                  </Link>
                  <a
                    href={supportHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={() => setUserMenuOpen(false)}
                    className="block px-3 py-2 text-sm text-brand-600 dark:text-brand-400 hover:text-brand-700 dark:hover:text-brand-300 hover:bg-[var(--color-brand-50)] dark:hover:bg-brand-500/10 rounded-lg transition-colors font-medium"
                  >
                    {supportLabel}
                  </a>
                </div>

                <div className="p-2 border-t border-[var(--color-border-subtle)]">
                  <button
                    type="button"
                    onClick={() => {
                      setUserMenuOpen(false);
                      onSignOut();
                    }}
                    className="w-full text-left px-3 py-2 text-sm text-danger hover:bg-danger/10 rounded-lg transition-colors"
                  >
                    Sign out
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Mobile nav - absolute overlay with overscroll-contain */}
      {mobileOpen && (
        <nav className="lg:hidden absolute top-[var(--header-h)] left-0 right-0 border-t border-[var(--color-border-subtle)] bg-[var(--color-surface-0)] h-[calc(100dvh-var(--header-h))] overflow-y-auto overscroll-contain shadow-2xl z-50 no-scrollbar">
          <div className="px-4 py-4 flex flex-col gap-2 pb-24">
            <NavList
              items={visibleNav}
              density="roomy"
              onNavigate={() => setMobileOpen(false)}
            />

            <div className="h-px bg-[var(--color-border-subtle)] my-2"></div>

            {canSwitchShops && (
              <div className="px-4 py-2">
                <ShopSwitcher />
              </div>
            )}

            <button
              type="button"
              onClick={() => {
                setMobileOpen(false);
                onSignOut();
              }}
              className="flex items-center gap-3 px-4 py-3 mt-2 rounded-xl text-sm font-medium text-danger hover:bg-danger/10 transition-colors"
            >
              <svg
                width="18"
                height="18"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth="2"
                  d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1"
                />
              </svg>
              Sign out
            </button>
          </div>
        </nav>
      )}
    </header>
  );
}
