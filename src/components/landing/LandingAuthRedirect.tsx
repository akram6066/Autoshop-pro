"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";

function getIsAuthenticatedLocally(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const raw = localStorage.getItem("autoshop-auth");
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    return Boolean(parsed?.state?.shopId || parsed?.state?.shop);
  } catch {
    return false;
  }
}

/**
 * Ensures authenticated users visiting or launching the app on the root URL
 * (including installed desktop and mobile PWAs) are immediately routed to
 * their dashboard instead of seeing the marketing landing page. Exception:
 * /?home=1 (used by platform admins to review the public site).
 */
export function LandingAuthRedirect() {
  const router = useRouter();

  useEffect(() => {
    // 1. Never intercept auth callback params or auth error params on the root URL
    //    (let AuthCallbackHandler forward them to /api/auth/callback)
    const url = new URL(window.location.href);
    if (
      url.searchParams.has("code") ||
      url.searchParams.has("token_hash") ||
      url.searchParams.has("error") ||
      url.searchParams.has("error_code") ||
      window.location.hash.includes("access_token") ||
      window.location.hash.includes("error")
    ) {
      return;
    }

    // 2. Detect if running as an installed standalone app on desktop or mobile
    const isStandalone =
      window.matchMedia("(display-mode: standalone)").matches ||
      (window.navigator as unknown as { standalone?: boolean }).standalone ===
        true;

    // A platform admin who opened /?home=1 on purpose stays on the home page.
    if (url.searchParams.get("home") === "1") {
      document.cookie = "kz_home=1; path=/; SameSite=Lax"; // session-only
      return;
    }
    if (document.cookie.split("; ").includes("kz_home=1")) return;

    // 3. Fast synchronous check: if shopId/shop is already persisted in local store, redirect immediately
    if (getIsAuthenticatedLocally()) {
      router.replace("/dashboard");
      return;
    }

    // 4. Verify Supabase session asynchronously
    try {
      const supabase = createClient();
      supabase.auth.getSession().then(({ data: { session } }) => {
        if (session?.user) {
          router.replace("/dashboard");
        } else if (isStandalone) {
          // If the user opened the installed standalone app without an active session,
          // direct them to the login screen instead of the marketing landing page.
          router.replace("/login");
        }
      });
    } catch (e) {
      console.warn("[LandingAuthRedirect] Session check error:", e);
    }
  }, [router]);

  return null;
}
