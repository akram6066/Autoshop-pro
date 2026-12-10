"use client";

import { useState, type FocusEvent, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import Image from "next/image";
import { NavList, useVisibleNav } from "./NavList";

interface SidebarProps {
  role: string | null;
  isPaidPlan: boolean;
  collapsed: boolean;
  onToggle: () => void;
}

export function Sidebar({
  role,
  isPaidPlan,
  collapsed,
  onToggle,
}: SidebarProps) {
  const visibleNav = useVisibleNav(role, isPaidPlan);

  return (
    <aside
      aria-label="Sidebar navigation"
      data-collapsed={collapsed}
      className={`fixed top-0 left-0 h-dvh bg-[var(--color-surface-1)] border-r border-[var(--color-border)] z-50 flex-col hidden lg:flex shadow-[2px_0_16px_rgba(0,0,0,0.06)] dark:shadow-[4px_0_24px_rgba(0,0,0,0.45)] transition-[width] duration-200 ease-out motion-reduce:transition-none ${
        collapsed ? "w-[72px]" : "w-64"
      }`}
    >
      {/* Brand / Logo Area */}
      <div
        className={`relative h-[var(--header-h)] flex items-center border-b border-[var(--color-border-subtle)] shrink-0 ${
          collapsed ? "justify-center px-2" : "justify-between px-5"
        }`}
      >
        {collapsed ? (
          <>
            <Link
              href="/dashboard"
              aria-label="Kazivida Dashboard"
              title="Kazivida"
              className="flex items-center justify-center rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500"
            >
              <Image
                src="/kazivida-app-icon.svg"
                alt="Kazivida"
                width={28}
                height={28}
                priority
                className="w-7 h-7 rounded-lg shadow-xs"
              />
            </Link>

            {/* Border-mounted expand button — always discoverable above header */}
            <button
              type="button"
              onClick={onToggle}
              aria-label="Expand sidebar"
              aria-expanded={false}
              title="Expand sidebar (Ctrl+B)"
              className="absolute -right-3 top-1/2 -translate-y-1/2 z-10 flex items-center justify-center w-6 h-6 rounded-full bg-[var(--color-surface-0)] border border-[var(--color-border-input)] text-[var(--color-ink-secondary)] hover:text-[var(--color-ink-primary)] hover:border-[var(--color-border-hover)] shadow-sm transition-colors cursor-pointer"
            >
              <svg
                width="13"
                height="13"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth="2.25"
                aria-hidden="true"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M9 6l6 6-6 6"
                />
              </svg>
            </button>
          </>
        ) : (
          <>
            <Link
              href="/dashboard"
              className="flex items-center gap-2 min-w-0 group"
            >
              <Image
                src="/logo-color.svg"
                alt="Kazivida"
                width={218}
                height={48}
                priority
                className="h-[26px] w-auto dark:hidden block"
              />
              <Image
                src="/logo-dark.svg"
                alt="Kazivida"
                width={218}
                height={48}
                priority
                className="h-[26px] w-auto hidden dark:block"
              />
            </Link>
            <button
              type="button"
              onClick={onToggle}
              aria-label="Collapse sidebar"
              aria-expanded={true}
              title="Collapse sidebar (Ctrl+B)"
              className="shrink-0 text-[var(--color-ink-secondary)] hover:text-[var(--color-ink-primary)] p-1.5 rounded-lg hover:bg-[var(--color-surface-2)] transition-colors cursor-pointer"
            >
              {/* Panel-left-close icon */}
              <svg
                width="18"
                height="18"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth="1.75"
                aria-hidden="true"
              >
                <rect x="3" y="3" width="18" height="18" rx="2.5" />
                <path d="M9 3v18" />
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M16 9l-3 3 3 3"
                />
              </svg>
            </button>
          </>
        )}
      </div>

      {/* Navigation — scrolls on its own so the header and footer stay put */}
      <nav
        aria-label="Main"
        className={`flex-1 min-h-0 overflow-y-auto overscroll-contain pt-6 pb-4 ${
          collapsed ? "px-2" : "px-3"
        }`}
      >
        <NavList items={visibleNav} collapsed={collapsed} />
      </nav>

      {/* Footer */}
      <div
        className={`border-t border-[var(--color-border-subtle)] shrink-0 ${
          collapsed
            ? "px-2 py-3 flex justify-center"
            : "px-4 py-3 flex items-center justify-between gap-2"
        }`}
      >
        {collapsed ? (
          <CollapsedSupportLink />
        ) : (
          <>
            <span className="text-xs text-[var(--color-ink-secondary)] truncate">
              Need help?
            </span>
            <Link
              href="/contact"
              className="text-xs font-semibold text-brand-600 dark:text-brand-400 hover:text-brand-700 dark:hover:text-brand-300 transition-colors shrink-0"
            >
              Contact Support
            </Link>
          </>
        )}
      </div>
    </aside>
  );
}

function CollapsedSupportLink() {
  const [tipRect, setTipRect] = useState<DOMRect | null>(null);

  const showTip = (e: MouseEvent<HTMLElement> | FocusEvent<HTMLElement>) => {
    setTipRect(e.currentTarget.getBoundingClientRect());
  };

  return (
    <>
      <Link
        href="/contact"
        aria-label="Contact Support"
        onMouseEnter={showTip}
        onMouseLeave={() => setTipRect(null)}
        onFocus={showTip}
        onBlur={() => setTipRect(null)}
        onClick={() => setTipRect(null)}
        className="flex items-center justify-center w-11 h-10 rounded-xl text-[var(--color-ink-secondary)] hover:text-brand-600 dark:hover:text-brand-400 hover:bg-[var(--color-surface-2)] transition-colors"
      >
        <svg
          width="18"
          height="18"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth="1.75"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="9" />
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M9.09 9a3 3 0 015.83 1c0 2-3 3-3 3"
          />
          <circle cx="12" cy="17" r="0.75" fill="currentColor" stroke="none" />
        </svg>
      </Link>

      {tipRect &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            role="tooltip"
            className="fixed z-[70] pointer-events-none -translate-y-1/2 px-2.5 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap text-[var(--color-ink-primary)] animate-fade-in"
            style={{
              top: tipRect.top + tipRect.height / 2,
              left: tipRect.right + 12,
              background: "var(--color-popup-bg, #ffffff)",
              border: "1px solid var(--color-border)",
              boxShadow:
                "var(--color-popup-shadow, 0 8px 32px rgba(0,0,0,0.16))",
            }}
          >
            Contact Support
          </div>,
          document.body,
        )}
    </>
  );
}
