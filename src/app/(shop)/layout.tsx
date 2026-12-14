"use client";

import { useSyncMyPermissions } from "@/hooks/usePermissions";
import {
  useEffect,
  useRef,
  useCallback,
  useState,
  type ReactNode,
} from "react";
import { useRouter } from "next/navigation";
import { RouteErrorBoundary } from "@/components/ErrorBoundary";
import { createClient } from "@/lib/supabase/client";
import { FREE_PLAN_NAMES } from "@/lib/plans";
import {
  useAuthStore,
  selectRole,
  selectShopId,
  selectIsPaidPlan,
  isForeignPersistedSession,
} from "@/stores/authStore";
import { useRestockStore } from "@/stores/restockStore";
import {
  seedLocalCache,
  clearLocalDataPreservingQueue,
} from "@/lib/db/instance";
import { listenForCrossTabSync, closeChannel } from "@/lib/sync/queue";
import { setSessionUserId } from "@/lib/sync/ownership";
import { useSafeSignOut } from "@/hooks/useSafeSignOut";
import { SignOutWarningModal } from "@/components/shop/SignOutWarningModal";
import { ShopHeader } from "@/components/shop/ShopHeader";
import { Sidebar } from "@/components/shop/Sidebar";
import EmailConfirmBanner from "@/components/EmailConfirmBanner";
import { PendingInviteBanner } from "@/components/shop/PendingInviteBanner";
import { TrialBanner } from "@/components/TrialBanner";
import { SuspendedBanner } from "@/components/SuspendedBanner";
import { fetchAllProducts } from "@/lib/supabase/fetchAllProducts";
import { isTransientAuthError } from "@/lib/auth/transientError";
import type { Profile, Room, ShopWithRole } from "@/types/app";

// ─── Types ────────────────────────────────────────────────────────────────────

interface MembershipRow {
  shop_id: string;
  role: "owner" | "staff";
  shops: {
    id: string;
    name: string;
    address: string | null;
    phone?: string | null;
    created_at: string;
    plan: string;
  };
}

// ─── Layout ───────────────────────────────────────────────────────────────────

// "<userId>:<shopId>" whose offline cache was refreshed in this tab session, so a
// token refresh (which re-runs init) does not re-download every product.
let lastSeededKey: string | null = null;

export default function ShopLayout({ children }: { children: ReactNode }) {
  const router = useRouter();
  const role = useAuthStore(selectRole);
  const shopId = useAuthStore(selectShopId);
  const setAll = useAuthStore((s) => s.setAll);
  const setUser = useAuthStore((s) => s.setUser);
  const setPlanName = useAuthStore((s) => s.setPlanName);
  const reset = useAuthStore((s) => s.reset);

  // Keep this member's owner-granted permissions fresh for the active shop.
  useSyncMyPermissions();

  // Desktop sidebar icon-rail preference (persisted in localStorage).
  // Defaults to expanded; mobile never uses this because the sidebar is lg:flex.
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);

  useEffect(() => {
    try {
      if (localStorage.getItem("autoshop_sidebar_collapsed") === "true") {
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setSidebarCollapsed(true);
      }
    } catch {
      // Ignore storage access errors in restricted environments
    }
  }, []);

  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("autoshop_sidebar_collapsed", String(next));
      } catch {
        // Ignore storage access errors
      }
      return next;
    });
  }, []);

  // Keyboard shortcut: Ctrl+B / Cmd+B toggles the desktop icon rail.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "b") return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (window.innerWidth < 1024) return;
      e.preventDefault();
      toggleSidebar();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [toggleSidebar]);

  const initialised = useRef(false);
  const initInFlight = useRef(false);
  const signingOut = useRef(false);

  const init = useCallback(async () => {
    if (initInFlight.current) return;
    initInFlight.current = true;
    try {
      // Load persisted shop/role from localStorage immediately so the nav
      // renders with real data while the Supabase fetch is in-flight.
      // This runs after hydration, so it never causes a hydration mismatch.
      useAuthStore.persist.rehydrate();
      // Whose persisted state was just loaded (read NOW: the live-session tracking may overwrite
      // userId afterwards, and the shop / role that came with it would then look verified).
      const persistedUserId = useAuthStore.getState().userId;

      const supabase = createClient();

      // Startup speed: start the profile + membership queries from the locally
      // stored session NOW, while getUser() verifies it with the auth server.
      // The result is only used if getUser() confirms the same user id, so
      // nothing unverified is ever shown; a mismatch just refetches below.
      const {
        data: { session: storedSession },
      } = await supabase.auth.getSession();
      const prefetchUserId = storedSession?.user?.id ?? null;
      const prefetched = prefetchUserId
        ? Promise.all([
            supabase
              .from("profiles")
              .select("*")
              .eq("id", prefetchUserId)
              .single<Profile>(),
            supabase
              .from("shop_members")
              .select("shop_id, role, shops!inner(*)")
              .eq("user_id", prefetchUserId)
              .is("shops.deleted_at", null),
          ])
        : null;

      let {
        data: { user },
        error: userError,
      } = await supabase.auth.getUser();

      // A temporary hiccup of the sign-in server (a deploy cold start, a maintenance window) is
      // not "logged out": try once more before deciding anything.
      if (!user && isTransientAuthError(userError)) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        ({
          data: { user },
          error: userError,
        } = await supabase.auth.getUser());
      }

      if (userError || !user) {
        const isNetworkError =
          isTransientAuthError(userError) ||
          userError?.message?.toLowerCase().includes("failed to fetch") ||
          userError?.message?.toLowerCase().includes("networkerror") ||
          (typeof navigator !== "undefined" && !navigator.onLine);

        if (isNetworkError) {
          const currentShopId = useAuthStore.getState().shopId;
          if (currentShopId) {
            console.warn(
              "[ShopLayout] Network error verifying user. Falling back to offline state.",
            );
            initialised.current = true;
            return;
          }
        }

        const isStaleToken =
          userError?.message?.includes("refresh_token_not_found") ||
          userError?.message?.includes("Invalid Refresh Token");
        if (isStaleToken) {
          // Wipe the corrupted token locally so the login page starts clean.
          // scope:"local" avoids an HTTP call to an already-invalidated session.
          await supabase.auth.signOut({ scope: "local" });
          router.replace("/login?reason=session_expired");
        } else {
          router.replace("/login");
        }
        return;
      }

      // The persisted shop / role / shops belong to a DIFFERENT account than the one the server
      // just verified (a sign-out whose cleanup never ran, a swapped session): never show them.
      if (isForeignPersistedSession(persistedUserId, user.id)) {
        useAuthStore.getState().reset();
        useAuthStore.persist.clearStorage();
      }

      const [profileRes, membershipsRes] =
        prefetched && prefetchUserId === user.id
          ? await prefetched
          : await Promise.all([
              supabase
                .from("profiles")
                .select("*")
                .eq("id", user.id)
                .single<Profile>(),
              supabase
                .from("shop_members")
                .select("shop_id, role, shops!inner(*)")
                .eq("user_id", user.id)
                .is("shops.deleted_at", null),
            ]);

      const profile = profileRes.data;

      if (profileRes.error) {
        // Network/Supabase error — don't misread a failed fetch as "user has no shop".
        // If the store already has a shopId from the login flow, stay on the dashboard.
        const currentShopId = useAuthStore.getState().shopId;
        if (currentShopId) {
          initialised.current = true;
          return;
        }
        // No store state at all — session is genuinely broken, send to login.
        router.replace("/login");
        return;
      }

      // Profile row missing entirely — account not fully set up yet.
      if (!profile) {
        router.replace("/setup");
        return;
      }

      const rows = (membershipsRes.data ?? []) as MembershipRow[];
      const shops: ShopWithRole[] = rows.map((m) => ({
        ...m.shops,
        role: m.role,
      }));

      // No active shop on profile AND no memberships → first-time setup.
      // Admin users skip setup and go directly to the admin panel.
      if (!profile.shop_id && shops.length === 0) {
        router.replace(profile.is_admin ? "/admin" : "/setup");
        return;
      }

      const activeShop =
        shops.find((s) => s.id === profile.shop_id) ?? shops[0] ?? null;

      // profile.shop_id may point to a permanently deleted shop that is no
      // longer in shop_members. Treat this the same as having no shop.
      if (!activeShop && shops.length === 0) {
        router.replace(profile.is_admin ? "/admin" : "/setup");
        return;
      }

      if (activeShop && lastSeededKey !== `${user.id}:${activeShop.id}`) {
        const seedKey = `${user.id}:${activeShop.id}`;
        // Offline-cache refresh is not needed to show the app: run it when the
        // browser is idle so it never competes with the first screen.
        const refreshCache = () => {
          lastSeededKey = seedKey;
          Promise.all([
            supabase.from("rooms").select("*").eq("shop_id", activeShop.id),
            fetchAllProducts(supabase, activeShop.id),
          ])
            .then(([roomsRes, products]) =>
              seedLocalCache(
                activeShop,
                (roomsRes.data as Room[]) ?? [],
                products,
              ),
            )
            .catch((err) => {
              lastSeededKey = null; // let the next init retry
              console.error(err);
            });
        };
        const idle = (
          window as unknown as {
            requestIdleCallback?: (cb: () => void, o?: object) => void;
          }
        ).requestIdleCallback;
        if (idle) idle(refreshCache, { timeout: 3000 });
        else setTimeout(refreshCache, 800);
      }

      setAll(
        user,
        { ...profile, role: activeShop?.role ?? profile.role },
        activeShop,
        shops,
      );

      // shops.plan is kept in sync with subscriptions by migration 058
      const planName =
        (activeShop as (typeof activeShop & { plan?: string }) | null)?.plan ??
        FREE_PLAN_NAMES[0];
      setPlanName(planName);

      initialised.current = true;
    } finally {
      initInFlight.current = false;
    }
  }, [router, setAll, setPlanName]);

  // Auth init + cross-tab sign-out listener — runs once, stable deps only
  useEffect(() => {
    const supabase = createClient();

    if (!initialised.current) {
      init();
    }

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, session) => {
      // Track the live Supabase session user for queue ownership.
      setSessionUserId(event === "SIGNED_OUT" ? null : session?.user?.id);

      if (event === "SIGNED_OUT") {
        // Delete this user's restock drafts (all shops) before the user is forgotten.
        // If the user is not known here, delete every workspace on the device.
        const signedOutUserId = useAuthStore.getState().user?.id;
        if (signedOutUserId)
          useRestockStore.getState().clearForUser(signedOutUserId);
        else useRestockStore.getState().clearAll();
        initialised.current = false;
        lastSeededKey = null; // local cache is wiped below
        reset();
        // Clear persisted shop context so the next user starts clean
        useAuthStore.persist.clearStorage();
        // Clear POS cart (sessionStorage) so stale items don't bleed into next session
        try {
          sessionStorage.removeItem("autoshop_pos_cart");
        } catch {}
        // Release BroadcastChannel so the next session starts with a fresh one.
        closeChannel();
        // Clear cached data, but NEVER unsynced work: pending / failed /
        // quarantined queue entries and the local rows they depend on are
        // kept and stay owned by their creator (other users cannot see,
        // sync, retry or discard them).
        clearLocalDataPreservingQueue().catch(console.error);
        if (signingOut.current) {
          signingOut.current = false;
          router.replace("/login");
        } else {
          router.replace("/login?reason=session_expired");
        }
      }
      if (event === "TOKEN_REFRESHED") {
        initialised.current = false;
        init();
      }
      // Fires when the user confirms their email (possibly in another tab).
      // Update just the user object so EmailConfirmBanner auto-dismisses.
      if (event === "USER_UPDATED" && session?.user) {
        setUser(session.user);
      }
    });

    return () => subscription.unsubscribe();
  }, [init, reset, router, setUser]);

  // Cross-tab sync listener — updates when the active shop changes
  useEffect(() => {
    if (!shopId) return;
    return listenForCrossTabSync(shopId);
  }, [shopId]);

  const performSignOut = async () => {
    const supabase = createClient();
    signingOut.current = true;
    initialised.current = false;
    await supabase.auth.signOut();
    reset();
    // router.replace("/login") is handled by the SIGNED_OUT listener above
  };

  // Sync first; if anything is still unsynced, warn before signing out.
  const signOutFlow = useSafeSignOut(performSignOut);

  const isPaidPlan = useAuthStore(selectIsPaidPlan);

  return (
    <div className="min-h-screen flex overflow-x-hidden bg-[var(--color-surface-1)] text-[var(--color-ink-primary)] selection:bg-brand-500/30 selection:text-brand-200">
      <Sidebar
        role={role}
        isPaidPlan={isPaidPlan}
        collapsed={sidebarCollapsed}
        onToggle={toggleSidebar}
      />

      <div
        className={`flex-1 flex flex-col min-w-0 transition-[padding-left] duration-200 ease-out motion-reduce:transition-none ${
          sidebarCollapsed ? "lg:pl-[72px]" : "lg:pl-64"
        }`}
      >
        <ShopHeader
          role={role}
          shopId={shopId}
          onSignOut={signOutFlow.requestSignOut}
        />

        {/* Not sticky: banners scroll away so they never permanently eat screen height */}
        <div>
          <SuspendedBanner />
          <TrialBanner />
          <PendingInviteBanner />
          <EmailConfirmBanner />
        </div>

        <main className="flex-1 w-full max-w-7xl mx-auto px-4 sm:px-6 py-8">
          <RouteErrorBoundary>{children}</RouteErrorBoundary>
        </main>
      </div>

      {signOutFlow.warning !== null && (
        <SignOutWarningModal
          warning={signOutFlow.warning}
          onStay={signOutFlow.cancelSignOut}
          onSignOut={signOutFlow.confirmSignOut}
        />
      )}
    </div>
  );
}
