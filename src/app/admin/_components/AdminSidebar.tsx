"use client";

import {
  useState,
  useEffect,
  useRef,
  type FocusEvent,
  type MouseEvent,
} from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import Image from "next/image";
import { usePathname, useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import {
  ADMIN_ROLE_LABELS,
  hasPermission,
  type AdminRole,
  type Permission,
} from "@/lib/admin/permissions";

// The permission each page needs: items the role cannot use are not shown. The server
// still enforces the permission on every page and action; this only hides dead ends.
const NAV_PERMISSION: Record<string, Permission> = {
  "/admin/dashboard": "dashboard.view",
  "/admin/users": "users.view",
  "/admin/roles": "admins.manage",
  "/admin/shops": "businesses.view",
  "/admin/subscriptions": "billing.view",
  "/admin/payments": "payments.view",
  "/admin/audit": "audit.view",
  "/admin/support": "support.view",
  "/admin/inquiries": "support.view",
  "/admin/logs": "system.view",
  "/admin/settings": "settings.view",
};

const NAV = [
  {
    href: "/admin/dashboard",
    label: "Dashboard",
    icon: (
      <svg width="18" height="18" fill="none" viewBox="0 0 24 24">
        <rect
          x="3"
          y="3"
          width="7"
          height="7"
          rx="1"
          stroke="currentColor"
          strokeWidth="1.75"
        />
        <rect
          x="14"
          y="3"
          width="7"
          height="7"
          rx="1"
          stroke="currentColor"
          strokeWidth="1.75"
        />
        <rect
          x="3"
          y="14"
          width="7"
          height="7"
          rx="1"
          stroke="currentColor"
          strokeWidth="1.75"
        />
        <rect
          x="14"
          y="14"
          width="7"
          height="7"
          rx="1"
          stroke="currentColor"
          strokeWidth="1.75"
        />
      </svg>
    ),
  },
  {
    href: "/admin/users",
    label: "Users",
    icon: (
      <svg width="18" height="18" fill="none" viewBox="0 0 24 24">
        <circle cx="9" cy="7" r="4" stroke="currentColor" strokeWidth="1.75" />
        <path
          d="M3 21v-2a4 4 0 014-4h4a4 4 0 014 4v2"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
        />
        <path
          d="M16 3.13a4 4 0 010 7.75M21 21v-2a4 4 0 00-3-3.85"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
        />
      </svg>
    ),
  },
  {
    href: "/admin/shops",
    label: "Shops",
    icon: (
      <svg width="18" height="18" fill="none" viewBox="0 0 24 24">
        <path
          d="M3 9l9-7 9 7v11a2 2 0 01-2 2H5a2 2 0 01-2-2z"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M9 22V12h6v10"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
        />
      </svg>
    ),
  },
  {
    href: "/admin/subscriptions",
    label: "Subscriptions",
    icon: (
      <svg width="18" height="18" fill="none" viewBox="0 0 24 24">
        <rect
          x="2"
          y="5"
          width="20"
          height="14"
          rx="2"
          stroke="currentColor"
          strokeWidth="1.75"
        />
        <path
          d="M2 10h20"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
        />
        <path
          d="M6 15h4"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
        />
      </svg>
    ),
  },
  {
    href: "/admin/payments",
    label: "Payments",
    icon: (
      <svg width="18" height="18" fill="none" viewBox="0 0 24 24">
        <path
          d="M3 7h18v10H3zM3 11h18M7 15h3"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    ),
  },
  {
    href: "/admin/roles",
    label: "Roles & access",
    icon: (
      <svg width="18" height="18" fill="none" viewBox="0 0 24 24">
        <path
          d="M12 3l8 3v6c0 4.5-3.2 8.3-8 9-4.8-.7-8-4.5-8-9V6zM9 12.5l2 2 4-4.5"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    ),
  },
  {
    href: "/admin/audit",
    label: "Audit trail",
    icon: (
      <svg width="18" height="18" fill="none" viewBox="0 0 24 24">
        <path
          d="M9 12l2 2 4-4M12 3l8 3v6c0 4.5-3.2 8.3-8 9-4.8-.7-8-4.5-8-9V6z"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    ),
  },
  {
    href: "/admin/support",
    label: "Support Centre",
    icon: (
      <svg width="18" height="18" fill="none" viewBox="0 0 24 24">
        <path
          d="M4 13v-1a8 8 0 0116 0v1M4 13a2 2 0 002 2h1v-5H6a2 2 0 00-2 2zm16 0a2 2 0 01-2 2h-1v-5h1a2 2 0 012 2zM17 17c0 2-2 3-5 3"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    ),
  },
  {
    href: "/admin/inquiries",
    label: "Inquiries",
    icon: (
      <svg width="18" height="18" fill="none" viewBox="0 0 24 24">
        <path
          d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    ),
  },
  {
    href: "/admin/logs",
    label: "Logs",
    icon: (
      <svg width="18" height="18" fill="none" viewBox="0 0 24 24">
        <path
          d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8l-6-6z"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M14 2v6h6M8 13h8M8 17h5"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
        />
      </svg>
    ),
  },
  {
    href: "/admin/settings",
    label: "Settings",
    icon: (
      <svg width="18" height="18" fill="none" viewBox="0 0 24 24">
        <circle
          cx="12"
          cy="12"
          r="3"
          stroke="currentColor"
          strokeWidth="1.75"
        />
        <path
          d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 010 2.83 2 2 0 01-2.83 0l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    ),
  },
];

interface TooltipState {
  label: string;
  sublabel?: string;
  rect: DOMRect;
}

interface Props {
  adminName: string;
  role: AdminRole;
  collapsed?: boolean;
  isMobile?: boolean;
  onToggle: () => void;
  onNavigate?: () => void;
}

export function AdminSidebar({
  adminName,
  role,
  collapsed = false,
  isMobile = false,
  onToggle,
  onNavigate,
}: Props) {
  const pathname = usePathname();
  const router = useRouter();
  const navRef = useRef<HTMLElement>(null);
  const [tooltip, setTooltip] = useState<TooltipState | null>(null);

  const isCollapsed = collapsed && !isMobile;

  // Clear tooltip on route change or sidebar scroll so it never detaches.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setTooltip(null);
  }, [pathname, isCollapsed]);

  useEffect(() => {
    const navEl = navRef.current;
    if (!navEl || !tooltip) return;
    const hide = () => setTooltip(null);
    navEl.addEventListener("scroll", hide, { passive: true });
    window.addEventListener("resize", hide);
    return () => {
      navEl.removeEventListener("scroll", hide);
      window.removeEventListener("resize", hide);
    };
  }, [tooltip]);

  const showTooltip = (
    e: MouseEvent<HTMLElement> | FocusEvent<HTMLElement>,
    label: string,
    sublabel?: string,
  ) => {
    if (!isCollapsed) return;
    setTooltip({
      label,
      sublabel,
      rect: e.currentTarget.getBoundingClientRect(),
    });
  };

  const hideTooltip = () => setTooltip(null);

  async function handleLogout() {
    hideTooltip();
    try {
      const [
        { prepareSignOut, unsyncedWarning },
        { useAuthStore },
        { useRestockStore },
        { clearLocalDataPreservingQueue },
        { closeChannel },
        { setSessionUserId },
      ] = await Promise.all([
        import("@/lib/auth/safeSignOut"),
        import("@/stores/authStore"),
        import("@/stores/restockStore"),
        import("@/lib/db/instance"),
        import("@/lib/sync/queue"),
        import("@/lib/sync/ownership"),
      ]);

      const readiness = await prepareSignOut();
      if (readiness.remaining > 0) {
        const proceed = window.confirm(
          `${unsyncedWarning(readiness)}\n\nSign out anyway?`,
        );
        if (!proceed) return;
      }

      const signedOutUserId =
        useAuthStore.getState().user?.id ?? useAuthStore.getState().userId;
      if (signedOutUserId) {
        useRestockStore.getState().clearForUser(signedOutUserId);
      } else {
        useRestockStore.getState().clearAll();
      }
      setSessionUserId(null);
      useAuthStore.getState().reset();
      useAuthStore.persist.clearStorage();
      try {
        sessionStorage.removeItem("autoshop_pos_cart");
      } catch {
        // Ignore storage errors
      }
      closeChannel();
      await clearLocalDataPreservingQueue().catch(console.error);
    } catch {
      // Fallback: still sign out of Supabase even if local cleanup fails
    }

    const supabase = createClient();
    await supabase.auth.signOut();
    router.push("/login");
  }

  const initial = (adminName.trim().charAt(0) || "A").toUpperCase();

  return (
    <aside
      aria-label="Admin sidebar navigation"
      data-collapsed={isCollapsed}
      style={{
        width: "100%",
        height: "100dvh",
        background: "#0f172a",
        borderRight: "1px solid rgba(255,255,255,0.08)",
        display: "flex",
        flexDirection: "column",
        position: "relative",
      }}
    >
      {/* ── Header ──────────────────────────────────────────────── */}
      <div
        style={{
          position: "relative",
          height: 64,
          padding: isCollapsed ? "0 8px" : "0 16px 0 20px",
          borderBottom: "1px solid rgba(255,255,255,0.07)",
          display: "flex",
          alignItems: "center",
          justifyContent: isCollapsed ? "center" : "space-between",
          gap: 8,
          flexShrink: 0,
        }}
      >
        {isCollapsed ? (
          <>
            <Link
              href="/admin/dashboard"
              aria-label="Kazivida Admin Panel"
              title="Kazivida Admin Panel"
              onClick={onNavigate}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                borderRadius: 8,
              }}
            >
              <Image
                src="/kazivida-app-icon.svg"
                alt="Kazivida"
                width={32}
                height={32}
                priority
                style={{ width: 32, height: 32, borderRadius: 8 }}
              />
            </Link>

            {/* Border-mounted expand button — always discoverable */}
            <button
              type="button"
              onClick={onToggle}
              aria-label="Expand admin sidebar"
              aria-expanded={false}
              title="Expand sidebar (Ctrl+B)"
              style={{
                position: "absolute",
                right: -12,
                top: "50%",
                transform: "translateY(-50%)",
                width: 24,
                height: 24,
                borderRadius: "9999px",
                background: "#1e293b",
                border: "1px solid rgba(255,255,255,0.16)",
                color: "#cbd5e1",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                cursor: "pointer",
                boxShadow: "0 2px 8px rgba(0,0,0,0.35)",
                zIndex: 10,
                transition: "background 0.15s, color 0.15s, border-color 0.15s",
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.background = "#334155";
                e.currentTarget.style.color = "#ffffff";
                e.currentTarget.style.borderColor = "rgba(255,255,255,0.28)";
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.background = "#1e293b";
                e.currentTarget.style.color = "#cbd5e1";
                e.currentTarget.style.borderColor = "rgba(255,255,255,0.16)";
              }}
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
            <div style={{ minWidth: 0 }}>
              <p
                style={{
                  fontSize: "0.625rem",
                  fontWeight: 700,
                  letterSpacing: "0.12em",
                  textTransform: "uppercase",
                  color: "#64748b",
                  marginBottom: 2,
                  lineHeight: 1.2,
                }}
              >
                Kazivida
              </p>
              <p
                style={{
                  fontSize: "0.9375rem",
                  fontWeight: 700,
                  color: "#f1f5f9",
                  lineHeight: 1.2,
                  whiteSpace: "nowrap",
                }}
              >
                Admin Panel
              </p>
            </div>

            <button
              type="button"
              onClick={onToggle}
              aria-label={
                isMobile ? "Close admin sidebar" : "Collapse admin sidebar"
              }
              aria-expanded={true}
              title={isMobile ? "Close sidebar" : "Collapse sidebar (Ctrl+B)"}
              style={{
                width: 32,
                height: 32,
                borderRadius: 8,
                background: "rgba(255,255,255,0.06)",
                border: "1px solid rgba(255,255,255,0.08)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                cursor: "pointer",
                color: "#94a3b8",
                flexShrink: 0,
                transition: "background 0.15s, color 0.15s",
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.background = "rgba(255,255,255,0.12)";
                e.currentTarget.style.color = "#f1f5f9";
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.background = "rgba(255,255,255,0.06)";
                e.currentTarget.style.color = "#94a3b8";
              }}
            >
              {isMobile ? (
                <svg
                  width="16"
                  height="16"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth="2"
                  aria-hidden="true"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M6 18L18 6M6 6l12 12"
                  />
                </svg>
              ) : (
                <svg
                  width="17"
                  height="17"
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
              )}
            </button>
          </>
        )}
      </div>

      {/* ── Nav ─────────────────────────────────────────────────── */}
      <nav
        ref={navRef}
        aria-label="Admin navigation"
        style={{
          padding: isCollapsed ? "12px 8px" : "12px 10px",
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          overflowX: "hidden",
          display: "flex",
          flexDirection: "column",
          alignItems: isCollapsed ? "center" : "stretch",
          gap: 3,
        }}
      >
        {NAV.filter((item) => {
          const needed = NAV_PERMISSION[item.href];
          return !needed || hasPermission(role, needed);
        }).map((item) => {
          const active = pathname.startsWith(item.href);
          return (
            <Link
              key={item.href}
              href={item.href}
              onClick={() => {
                hideTooltip();
                onNavigate?.();
              }}
              onMouseEnter={(e) => {
                showTooltip(e, item.label);
                if (!active) {
                  e.currentTarget.style.background = "rgba(255,255,255,0.06)";
                  e.currentTarget.style.color = "#f1f5f9";
                }
              }}
              onMouseLeave={(e) => {
                hideTooltip();
                if (!active) {
                  e.currentTarget.style.background = "transparent";
                  e.currentTarget.style.color = "#94a3b8";
                }
              }}
              onFocus={(e) => showTooltip(e, item.label)}
              onBlur={hideTooltip}
              aria-label={isCollapsed ? item.label : undefined}
              aria-current={active ? "page" : undefined}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: isCollapsed ? "center" : "flex-start",
                gap: isCollapsed ? 0 : 10,
                width: isCollapsed ? 44 : "100%",
                height: isCollapsed ? 40 : "auto",
                padding: isCollapsed ? 0 : "9px 12px",
                borderRadius: 10,
                textDecoration: "none",
                fontSize: "0.875rem",
                fontWeight: active ? 600 : 400,
                color: active ? "#f1f5f9" : "#94a3b8",
                background: active ? "rgba(59,110,245,0.18)" : "transparent",
                border: active
                  ? "1px solid rgba(97,148,248,0.28)"
                  : "1px solid transparent",
                transition: "background 0.15s, color 0.15s, border-color 0.15s",
                flexShrink: 0,
              }}
            >
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  flexShrink: 0,
                  color: active ? "#7fa0ff" : "currentColor",
                }}
              >
                {item.icon}
              </span>
              {!isCollapsed && (
                <span
                  style={{
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {item.label}
                </span>
              )}
            </Link>
          );
        })}
      </nav>

      {/* ── Footer ──────────────────────────────────────────────── */}
      <div
        style={{
          padding: isCollapsed ? "12px 8px" : "12px 10px",
          borderTop: "1px solid rgba(255,255,255,0.07)",
          display: "flex",
          flexDirection: "column",
          alignItems: isCollapsed ? "center" : "stretch",
          gap: 4,
          flexShrink: 0,
        }}
      >
        {/* Admin identity */}
        {isCollapsed ? (
          <div
            tabIndex={0}
            aria-label={`Signed in as ${adminName}`}
            onMouseEnter={(e) => showTooltip(e, adminName, "Signed in as")}
            onMouseLeave={hideTooltip}
            onFocus={(e) => showTooltip(e, adminName, "Signed in as")}
            onBlur={hideTooltip}
            style={{
              width: 34,
              height: 34,
              borderRadius: "9999px",
              background: "rgba(255,255,255,0.08)",
              border: "1px solid rgba(255,255,255,0.12)",
              color: "#e2e8f0",
              fontSize: "0.8125rem",
              fontWeight: 700,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              marginBottom: 4,
              cursor: "default",
            }}
          >
            {initial}
          </div>
        ) : (
          <div style={{ padding: "8px 12px", marginBottom: 4 }}>
            <p
              style={{
                fontSize: "0.6875rem",
                color: "#64748b",
                margin: "0 0 2px",
              }}
            >
              Signed in as
            </p>
            <p
              style={{
                fontSize: "0.8125rem",
                color: "#cbd5e1",
                fontWeight: 500,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                margin: 0,
              }}
            >
              {adminName}
            </p>
            <p style={{ fontSize: "0.6875rem", color: "#94a3b8", margin: 0 }}>
              {ADMIN_ROLE_LABELS[role]}
            </p>
          </div>
        )}

        {/* Back to app */}
        <Link
          href="/dashboard"
          aria-label={isCollapsed ? "Back to app" : undefined}
          onClick={() => {
            hideTooltip();
            onNavigate?.();
          }}
          onMouseEnter={(e) => {
            showTooltip(e, "Back to app");
            e.currentTarget.style.background = "rgba(255,255,255,0.06)";
            e.currentTarget.style.color = "#e2e8f0";
          }}
          onMouseLeave={(e) => {
            hideTooltip();
            e.currentTarget.style.background = "transparent";
            e.currentTarget.style.color = "#94a3b8";
          }}
          onFocus={(e) => showTooltip(e, "Back to app")}
          onBlur={hideTooltip}
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: isCollapsed ? "center" : "flex-start",
            gap: isCollapsed ? 0 : 10,
            width: isCollapsed ? 44 : "100%",
            height: isCollapsed ? 38 : "auto",
            padding: isCollapsed ? 0 : "9px 12px",
            borderRadius: 10,
            textDecoration: "none",
            fontSize: "0.8125rem",
            color: "#94a3b8",
            transition: "background 0.15s, color 0.15s",
          }}
        >
          <svg
            width="16"
            height="16"
            fill="none"
            viewBox="0 0 24 24"
            aria-hidden="true"
            style={{ flexShrink: 0 }}
          >
            <path
              d="M19 12H5M12 5l-7 7 7 7"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          {!isCollapsed && <span>Back to app</span>}
        </Link>

        {/* Public home page (admins only; customers are never sent here while signed in) */}
        {!isCollapsed && (
          <Link
            href="/?home=1"
            onClick={() => onNavigate?.()}
            onMouseEnter={(e) => {
              e.currentTarget.style.background = "rgba(255,255,255,0.06)";
              e.currentTarget.style.color = "#e2e8f0";
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.background = "transparent";
              e.currentTarget.style.color = "#94a3b8";
            }}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              width: "100%",
              padding: "9px 12px",
              borderRadius: 10,
              textDecoration: "none",
              fontSize: "0.8125rem",
              color: "#94a3b8",
              transition: "background 0.15s, color 0.15s",
            }}
          >
            <svg
              width="16"
              height="16"
              fill="none"
              viewBox="0 0 24 24"
              aria-hidden="true"
              style={{ flexShrink: 0 }}
            >
              <path
                d="M3 11l9-8 9 8M5 10v10h14V10"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <span>View home page</span>
          </Link>
        )}

        {/* Logout */}
        <button
          type="button"
          onClick={handleLogout}
          aria-label={isCollapsed ? "Log out" : undefined}
          onMouseEnter={(e) => {
            showTooltip(e, "Log out");
            e.currentTarget.style.background = "rgba(239,68,68,0.14)";
          }}
          onMouseLeave={(e) => {
            hideTooltip();
            e.currentTarget.style.background = "transparent";
          }}
          onFocus={(e) => showTooltip(e, "Log out")}
          onBlur={hideTooltip}
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: isCollapsed ? "center" : "flex-start",
            gap: isCollapsed ? 0 : 10,
            width: isCollapsed ? 44 : "100%",
            height: isCollapsed ? 38 : "auto",
            padding: isCollapsed ? 0 : "9px 12px",
            borderRadius: 10,
            background: "transparent",
            border: "none",
            cursor: "pointer",
            fontSize: "0.8125rem",
            color: "#f87171",
            textAlign: "left",
            transition: "background 0.15s",
          }}
        >
          <svg
            width="16"
            height="16"
            fill="none"
            viewBox="0 0 24 24"
            aria-hidden="true"
            style={{ flexShrink: 0 }}
          >
            <path
              d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4M16 17l5-5-5-5M21 12H9"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          {!isCollapsed && <span>Log out</span>}
        </button>
      </div>

      {/* Portal tooltip for collapsed icon rail */}
      {isCollapsed &&
        tooltip &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            role="tooltip"
            style={{
              position: "fixed",
              top: tooltip.rect.top + tooltip.rect.height / 2,
              left: tooltip.rect.right + 12,
              transform: "translateY(-50%)",
              zIndex: 70,
              pointerEvents: "none",
              padding: tooltip.sublabel ? "6px 10px" : "6px 10px",
              borderRadius: 8,
              background: "#0f172a",
              border: "1px solid rgba(255,255,255,0.14)",
              boxShadow: "0 8px 24px rgba(15,23,42,0.45)",
              color: "#f1f5f9",
              fontSize: "0.75rem",
              fontWeight: 500,
              whiteSpace: "nowrap",
              animation: "fadeIn 0.14s ease both",
            }}
          >
            {tooltip.sublabel && (
              <div
                style={{
                  fontSize: "0.625rem",
                  color: "#94a3b8",
                  marginBottom: 1,
                }}
              >
                {tooltip.sublabel}
              </div>
            )}
            <div>{tooltip.label}</div>
          </div>,
          document.body,
        )}
    </aside>
  );
}
