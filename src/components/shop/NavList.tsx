"use client";

import {
  forwardRef,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  useAuthStore,
  selectShops,
  selectPurchasingEnabled,
} from "@/stores/authStore";
import { activePermissions } from "@/lib/permissions";
import { NAV, filterNav, isPathActive, type NavItem } from "@/lib/nav";

/** Role/plan/shop-count aware nav tree. Shared by the sidebar and mobile menu. */
export function useVisibleNav(role: string | null, isPaidPlan: boolean) {
  const shopCount = useAuthStore(selectShops).length;
  const purchasingEnabled = useAuthStore(selectPurchasingEnabled);
  const permissions = useAuthStore((s) => activePermissions(s));
  return useMemo(
    () =>
      filterNav(NAV, {
        role,
        isPaidPlan,
        shopCount,
        purchasingEnabled,
        permissions,
      }),
    [role, isPaidPlan, shopCount, purchasingEnabled, permissions],
  );
}

interface NavListProps {
  items: NavItem[];
  /** Called after a link is followed (used to close the mobile menu). */
  onNavigate?: () => void;
  /** `compact` for the desktop sidebar, `roomy` for touch targets on mobile. */
  density?: "compact" | "roomy";
  /** Desktop icon-only rail mode. */
  collapsed?: boolean;
}

interface FloatingAnchor {
  item: NavItem;
  rect: DOMRect;
  /** True when opened explicitly via click/keyboard (stays open until dismissed). */
  pinned: boolean;
}

const FLYOUT_OFFSET_X = 12;
const VIEWPORT_PADDING = 12;
const HOVER_CLOSE_DELAY_MS = 140;

export function NavList({
  items,
  onNavigate,
  density = "compact",
  collapsed = false,
}: NavListProps) {
  const pathname = usePathname();
  // Explicit user toggles only. Anything not toggled follows the route, so the
  // group containing the current page is always open without needing an effect.
  const [overrides, setOverrides] = useState<Record<string, boolean>>({});

  if (collapsed) {
    return (
      <CollapsedNavList
        items={items}
        pathname={pathname}
        onNavigate={onNavigate}
      />
    );
  }

  const pad = density === "compact" ? "px-3 py-2" : "px-4 py-3";

  return (
    <ul className="space-y-0.5">
      {items.map((item) => {
        const hasChildren = !!item.children?.length;
        const groupActive =
          hasChildren &&
          item.children!.some((c) => isPathActive(pathname, c.href));
        const linkActive =
          !hasChildren && !!item.href && isPathActive(pathname, item.href);
        const open = overrides[item.id] ?? groupActive;
        const panelId = `nav-group-${item.id}`;

        if (!hasChildren) {
          return (
            <li key={item.id}>
              <Link
                href={item.href!}
                onClick={onNavigate}
                aria-current={linkActive ? "page" : undefined}
                className={`${rowClass(linkActive)} ${pad}`}
              >
                <span className={iconClass(linkActive)}>{item.icon}</span>
                <span className="truncate">{item.label}</span>
              </Link>
            </li>
          );
        }

        return (
          <li key={item.id}>
            <button
              type="button"
              aria-expanded={open}
              aria-controls={panelId}
              onClick={() => setOverrides((o) => ({ ...o, [item.id]: !open }))}
              className={`${rowClass(groupActive && !open, groupActive && open)} ${pad} w-full text-left`}
            >
              <span className={iconClass(groupActive)}>{item.icon}</span>
              <span className="truncate flex-1">{item.label}</span>
              <svg
                width="14"
                height="14"
                fill="none"
                viewBox="0 0 24 24"
                aria-hidden="true"
                className={`shrink-0 text-[var(--color-ink-tertiary)] transition-transform duration-200 ${
                  open ? "rotate-180" : ""
                }`}
              >
                <path
                  d="M6 9l6 6 6-6"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>

            {/* grid-rows trick animates height without measuring */}
            <div
              id={panelId}
              className={`grid transition-[grid-template-rows] duration-200 ${
                open ? "grid-rows-[1fr]" : "grid-rows-[0fr]"
              }`}
            >
              <div className="overflow-hidden">
                <ul
                  className="ml-[1.35rem] pl-3 border-l border-[var(--color-border-subtle)] space-y-0.5 py-1"
                  // Hidden groups must not be tabbable.
                  {...(!open ? { inert: true } : {})}
                >
                  {item.children!.map((child) => {
                    const active = isPathActive(pathname, child.href);
                    return (
                      <li key={child.href} className="relative">
                        {active && (
                          <span
                            aria-hidden="true"
                            className="pointer-events-none absolute -left-[13px] top-1.5 bottom-1.5 w-[2px] rounded-full bg-brand-600 dark:bg-brand-400"
                          />
                        )}
                        <Link
                          href={child.href}
                          onClick={onNavigate}
                          aria-current={active ? "page" : undefined}
                          className={`block rounded-lg px-3 py-1.5 text-[13px] transition-colors ${
                            active
                              ? "font-semibold bg-[var(--color-brand-50)] dark:bg-brand-500/10 text-brand-600 dark:text-brand-400"
                              : "font-medium text-[var(--color-ink-secondary)] hover:text-[var(--color-ink-primary)] hover:bg-[var(--color-surface-2)]"
                          }`}
                        >
                          {child.label}
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              </div>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

// ─── Collapsed Icon-Rail Navigation ──────────────────────────────────────────

interface CollapsedNavListProps {
  items: NavItem[];
  pathname: string;
  onNavigate?: () => void;
}

function CollapsedNavList({
  items,
  pathname,
  onNavigate,
}: CollapsedNavListProps) {
  const [floating, setFloating] = useState<FloatingAnchor | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const flyoutRef = useRef<HTMLDivElement>(null);
  const triggerRefs = useRef<Record<string, HTMLElement | null>>({});

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const closeImmediately = useCallback(() => {
    clearCloseTimer();
    setFloating(null);
  }, [clearCloseTimer]);

  const scheduleClose = useCallback(() => {
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      setFloating((prev) => (prev?.pinned ? prev : null));
    }, HOVER_CLOSE_DELAY_MS);
  }, [clearCloseTimer]);

  useEffect(() => clearCloseTimer, [clearCloseTimer]);

  // Dismiss any open flyout/tooltip on route change.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    closeImmediately();
  }, [pathname, closeImmediately]);

  // Dismiss on Escape, outside click, window resize, or sidebar scroll.
  useEffect(() => {
    if (!floating) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        const triggerId = floating.item.id;
        closeImmediately();
        triggerRefs.current[triggerId]?.focus();
      }
    };

    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        flyoutRef.current?.contains(target) ||
        listRef.current?.contains(target)
      ) {
        return;
      }
      closeImmediately();
    };

    const handleViewportChange = () => {
      closeImmediately();
    };

    const scrollParent = listRef.current?.closest("nav");

    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("resize", handleViewportChange);
    scrollParent?.addEventListener("scroll", handleViewportChange, {
      passive: true,
    });

    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("resize", handleViewportChange);
      scrollParent?.removeEventListener("scroll", handleViewportChange);
    };
  }, [floating, closeImmediately]);

  const openForElement = (item: NavItem, el: HTMLElement, pinned: boolean) => {
    clearCloseTimer();
    const rect = el.getBoundingClientRect();
    setFloating({ item, rect, pinned });
  };

  const handleItemMouseEnter = (
    item: NavItem,
    e: ReactMouseEvent<HTMLElement>,
  ) => {
    // Don't hijack a pinned flyout from another group unless user clicks it.
    if (floating?.pinned && floating.item.id !== item.id) return;
    openForElement(item, e.currentTarget, floating?.pinned ?? false);
  };

  const handleItemFocus = (item: NavItem, e: FocusEvent<HTMLElement>) => {
    // Show tooltip for links on keyboard focus; for groups, keep click/Enter explicit
    // so tabbing through the rail doesn't force-open every flyout.
    if (!item.children?.length) {
      openForElement(item, e.currentTarget, false);
    }
  };

  const handleGroupClick = (
    item: NavItem,
    e: ReactMouseEvent<HTMLButtonElement>,
  ) => {
    if (floating?.item.id === item.id && floating.pinned) {
      closeImmediately();
    } else {
      openForElement(item, e.currentTarget, true);
    }
  };

  return (
    <>
      <ul ref={listRef} className="space-y-1 flex flex-col items-center">
        {items.map((item) => {
          const hasChildren = !!item.children?.length;
          const groupActive =
            hasChildren &&
            item.children!.some((c) => isPathActive(pathname, c.href));
          const linkActive =
            !hasChildren && !!item.href && isPathActive(pathname, item.href);
          const isFloatingOpen = floating?.item.id === item.id;

          if (!hasChildren) {
            return (
              <li key={item.id} className="w-full flex justify-center">
                <Link
                  ref={(el) => {
                    triggerRefs.current[item.id] = el;
                  }}
                  href={item.href!}
                  onClick={() => {
                    closeImmediately();
                    onNavigate?.();
                  }}
                  onMouseEnter={(e) => handleItemMouseEnter(item, e)}
                  onMouseLeave={scheduleClose}
                  onFocus={(e) => handleItemFocus(item, e)}
                  onBlur={scheduleClose}
                  aria-label={item.label}
                  aria-current={linkActive ? "page" : undefined}
                  className={railButtonClass(linkActive, false)}
                >
                  <span className={iconClass(linkActive)}>{item.icon}</span>
                </Link>
              </li>
            );
          }

          return (
            <li key={item.id} className="w-full flex justify-center">
              <button
                ref={(el) => {
                  triggerRefs.current[item.id] = el;
                }}
                type="button"
                aria-label={item.label}
                aria-haspopup="menu"
                aria-expanded={isFloatingOpen}
                aria-controls={
                  isFloatingOpen ? `nav-flyout-${item.id}` : undefined
                }
                onClick={(e) => handleGroupClick(item, e)}
                onMouseEnter={(e) => handleItemMouseEnter(item, e)}
                onMouseLeave={scheduleClose}
                className={railButtonClass(groupActive, isFloatingOpen)}
              >
                <span className={iconClass(groupActive || isFloatingOpen)}>
                  {item.icon}
                </span>
                {/* Subtle corner chevron signals this icon opens a submenu */}
                <svg
                  width="8"
                  height="8"
                  viewBox="0 0 8 8"
                  fill="none"
                  aria-hidden="true"
                  className={`absolute bottom-1.5 right-1.5 transition-colors ${
                    groupActive || isFloatingOpen
                      ? "text-brand-600 dark:text-brand-400"
                      : "text-[var(--color-ink-tertiary)] opacity-70 group-hover:opacity-100"
                  }`}
                >
                  <path
                    d="M2.5 1.5L5.5 4L2.5 6.5"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
            </li>
          );
        })}
      </ul>

      {floating &&
        typeof document !== "undefined" &&
        createPortal(
          floating.item.children?.length ? (
            <CollapsedGroupFlyout
              ref={flyoutRef}
              anchor={floating}
              pathname={pathname}
              onMouseEnter={clearCloseTimer}
              onMouseLeave={scheduleClose}
              onNavigate={() => {
                closeImmediately();
                onNavigate?.();
              }}
            />
          ) : (
            <CollapsedLinkTooltip anchor={floating} />
          ),
          document.body,
        )}
    </>
  );
}

// ─── Floating Tooltip (Direct Link) ──────────────────────────────────────────

function CollapsedLinkTooltip({ anchor }: { anchor: FloatingAnchor }) {
  const top = anchor.rect.top + anchor.rect.height / 2;
  const left = anchor.rect.right + FLYOUT_OFFSET_X;

  return (
    <div
      role="tooltip"
      className="fixed z-[70] pointer-events-none -translate-y-1/2 px-2.5 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap text-[var(--color-ink-primary)] animate-fade-in"
      style={{
        top,
        left,
        background: "var(--color-popup-bg, #ffffff)",
        border: "1px solid var(--color-border)",
        boxShadow: "var(--color-popup-shadow, 0 8px 32px rgba(0,0,0,0.16))",
      }}
    >
      {anchor.item.label}
    </div>
  );
}

// ─── Floating Flyout Menu (Group With Children) ──────────────────────────────

interface CollapsedGroupFlyoutProps {
  anchor: FloatingAnchor;
  pathname: string;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  onNavigate: () => void;
}

const CollapsedGroupFlyout = forwardRef<
  HTMLDivElement,
  CollapsedGroupFlyoutProps
>(function CollapsedGroupFlyout(
  { anchor, pathname, onMouseEnter, onMouseLeave, onNavigate },
  ref,
) {
  const children = anchor.item.children ?? [];
  // Estimate height (header + rows + padding) to keep flyout inside viewport.
  const estimatedHeight = 40 + children.length * 36 + 16;
  const maxTop =
    typeof window !== "undefined"
      ? Math.max(
          VIEWPORT_PADDING,
          window.innerHeight - estimatedHeight - VIEWPORT_PADDING,
        )
      : anchor.rect.top;
  const top = Math.min(Math.max(VIEWPORT_PADDING, anchor.rect.top - 4), maxTop);

  return (
    /* Outer wrapper starts flush with the icon button's right edge so moving
       the pointer horizontally into the flyout never crosses a dead gap. */
    <div
      ref={ref}
      id={`nav-flyout-${anchor.item.id}`}
      role="menu"
      aria-label={anchor.item.label}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      className="fixed z-[70]"
      style={{
        top,
        left: anchor.rect.right,
        paddingLeft: FLYOUT_OFFSET_X,
      }}
    >
      <div
        className="min-w-[196px] rounded-xl overflow-hidden animate-fade-in"
        style={{
          background: "var(--color-popup-bg, #ffffff)",
          border: "1px solid var(--color-border)",
          boxShadow: "var(--color-popup-shadow, 0 8px 32px rgba(0,0,0,0.18))",
        }}
      >
        <div
          className="px-3.5 py-2 border-b border-[var(--color-border-subtle)] text-[11px] font-semibold uppercase tracking-wider text-[var(--color-ink-tertiary)]"
          style={{ background: "var(--color-popup-header, #f8f9fc)" }}
        >
          {anchor.item.label}
        </div>
        <ul className="p-1.5 space-y-0.5">
          {children.map((child) => {
            const active = isPathActive(pathname, child.href);
            return (
              <li key={child.href} role="none">
                <Link
                  href={child.href}
                  role="menuitem"
                  onClick={onNavigate}
                  aria-current={active ? "page" : undefined}
                  className={`flex items-center justify-between rounded-lg px-3 py-2 text-[13px] font-medium transition-colors ${
                    active
                      ? "bg-[var(--color-brand-50)] dark:bg-brand-500/10 text-brand-600 dark:text-brand-400"
                      : "text-[var(--color-ink-secondary)] hover:text-[var(--color-ink-primary)] hover:bg-[var(--color-surface-2)]"
                  }`}
                >
                  <span>{child.label}</span>
                  {active && (
                    <span
                      className="w-1.5 h-1.5 rounded-full bg-brand-600 dark:bg-brand-400 shrink-0"
                      aria-hidden="true"
                    />
                  )}
                </Link>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
});

// ─── Shared Styling Helpers ──────────────────────────────────────────────────

function rowClass(active: boolean, activeParent = false) {
  return `group flex items-center gap-3 rounded-xl text-sm transition-colors border ${
    active
      ? "font-medium bg-[var(--color-brand-50)] dark:bg-brand-500/10 text-brand-600 dark:text-brand-400 border-brand-200 dark:border-brand-500/20"
      : activeParent
        ? "font-semibold text-[var(--color-ink-primary)] hover:bg-[var(--color-surface-2)] border-transparent"
        : "font-medium text-[var(--color-ink-secondary)] hover:text-[var(--color-ink-primary)] hover:bg-[var(--color-surface-2)] border-transparent"
  }`;
}

function railButtonClass(active: boolean, open: boolean) {
  const highlighted = active || open;
  return `group relative flex items-center justify-center w-11 h-10 rounded-xl transition-colors border ${
    active
      ? "bg-[var(--color-brand-50)] dark:bg-brand-500/10 text-brand-600 dark:text-brand-400 border-brand-200 dark:border-brand-500/20"
      : highlighted
        ? "bg-[var(--color-surface-2)] text-[var(--color-ink-primary)] border-[var(--color-border)]"
        : "text-[var(--color-ink-secondary)] hover:text-[var(--color-ink-primary)] hover:bg-[var(--color-surface-2)] border-transparent"
  }`;
}

function iconClass(active: boolean) {
  return `shrink-0 transition-colors ${
    active
      ? "text-brand-600 dark:text-brand-400"
      : "text-[var(--color-ink-secondary)] group-hover:text-[var(--color-ink-primary)]"
  }`;
}
