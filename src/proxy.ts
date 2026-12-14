import { NextRequest, NextResponse } from "next/server";
import { createServerClient } from "@supabase/ssr";
import { hostKind, resolveHostRedirect } from "@/lib/hosts";
import { isTransientAuthError } from "@/lib/auth/transientError";

// Routes inside the (shop) group that require an authenticated session.
// Listed explicitly so new public routes don't accidentally get locked out.
const SHOP_PREFIXES = [
  "/dashboard",
  "/pos",
  "/inventory",
  "/stock-alerts",
  "/stock-ledger",
  "/transfers",
  "/reports",
  "/settings",
  "/activity",
  "/customers",
  "/suppliers",
  "/purchases",
  "/sales",
  "/profile",
  "/billing",
  "/overview",
  "/invites",
];

function isShopRoute(pathname: string): boolean {
  return SHOP_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

function isAdminRoute(pathname: string): boolean {
  return pathname === "/admin" || pathname.startsWith("/admin/");
}

function isAuthRoute(pathname: string): boolean {
  return pathname === "/login" || pathname === "/signup";
}

function isAuthFetchFailure(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { name?: unknown; status?: unknown; message?: unknown };
  if (err.name === "AuthRetryableFetchError") return true;
  if (err.status === 0) return true;
  const msg = typeof err.message === "string" ? err.message.toLowerCase() : "";
  return (
    msg.includes("fetch failed") ||
    msg.includes("failed to fetch") ||
    msg.includes("network") ||
    msg.includes("enotfound") ||
    msg.includes("econnrefused") ||
    msg.includes("timed out")
  );
}

export async function proxy(request: NextRequest): Promise<NextResponse> {
  const { pathname } = request.nextUrl;

  // Host routing (kazivida.com / app. / superadmin.). Unknown hosts (localhost, the
  // old *.vercel.app address) get no rules, so nothing changes for them.
  const kind = hostKind(request.headers.get("host"));
  const hostTarget = resolveHostRedirect({
    kind,
    pathname,
    search: request.nextUrl.search,
  });
  if (hostTarget) return NextResponse.redirect(hostTarget);

  const isShop = isShopRoute(pathname);
  const isAdmin = isAdminRoute(pathname);
  const isProtected = isShop || isAdmin;
  const isRoot = pathname === "/";
  const isAuth = isAuthRoute(pathname);
  // /?home=1 opens the public home page on purpose; the client then drops a
  // session cookie so later links to "/" (logo, "Home") stay on it too.
  const viewHome =
    request.nextUrl.searchParams.get("home") === "1" ||
    request.cookies.get("kz_home")?.value === "1";

  // Fast-path: skip routes that need neither protection nor auth-based redirection.
  if (!isProtected && !isRoot && !isAuth) return NextResponse.next();

  // Allow auth callbacks and auth errors on root (email confirmation, OTP, OAuth) to reach AuthCallbackHandler.
  if (
    isRoot &&
    (request.nextUrl.searchParams.has("code") ||
      request.nextUrl.searchParams.has("token_hash") ||
      request.nextUrl.searchParams.has("error") ||
      request.nextUrl.searchParams.has("error_code"))
  ) {
    return NextResponse.next();
  }

  // Check if any Supabase auth cookies exist on the request.
  const allCookies = request.cookies.getAll();
  const hasAuthCookie = allCookies.some(
    (c) => c.name.includes("-auth-token") || c.name.startsWith("sb-"),
  );

  // Fast-path for guests: unauthenticated visitors hitting root or login/signup
  // bypass Supabase network calls completely, keeping landing page load instantaneous.
  if (!hasAuthCookie && (isRoot || isAuth)) {
    // The app host has no landing page: a guest at "/" goes straight to login.
    if (kind === "app" && isRoot) {
      return NextResponse.redirect(new URL("/login", request.url));
    }
    return NextResponse.next();
  }

  // Fast-path for unauthenticated users hitting a protected route: redirect to /login immediately.
  if (!hasAuthCookie && isProtected) {
    const loginUrl = new URL("/login", request.url);
    return NextResponse.redirect(loginUrl);
  }

  // Build a mutable response so Supabase can refresh the session cookie.
  const response = NextResponse.next({ request });

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (!supabaseUrl || !supabaseAnonKey) {
    // Env vars missing — fail open so the client-side redirect can still run.
    console.error("[proxy] Supabase env vars not set");
    return response;
  }

  const supabase = createServerClient(supabaseUrl, supabaseAnonKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        // Write to both the mutated request and the response so the session
        // cookie refresh propagates to the browser.
        cookiesToSet.forEach(({ name, value }) =>
          request.cookies.set(name, value),
        );
        cookiesToSet.forEach(({ name, value, options }) =>
          response.cookies.set(name, value, options),
        );
      },
    },
  });

  try {
    // getUser() validates the JWT against the Supabase auth server on every
    // request — never trusts the client-side session object alone.
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    // A temporary hiccup of the auth server (a deploy cold start, a maintenance window, a dropped
    // connection) comes back as { user: null, error } instead of throwing. That is NOT "logged
    // out": a person who has a session cookie is let through to the shop so its own check (and the
    // offline cache) can carry on, instead of being thrown to the login page.
    if (!user && isShop && hasAuthCookie && isTransientAuthError(authError)) {
      return response;
    }

    if (user) {
      // Authenticated users visiting root or auth pages (login/signup) are
      // directed straight to the dashboard so they never see the landing page.
      // Customers never see the landing page while signed in. A platform admin can
      // open it on purpose with /?home=1 (not offered anywhere in the customer UI).
      if (isAuth || (isRoot && !viewHome)) {
        return NextResponse.redirect(new URL("/dashboard", request.url));
      }
      return response;
    }

    // @supabase/auth-js catches network errors into AuthRetryableFetchError and
    // resolves with user: null instead of throwing. Route those to the offline fallback.
    if (authError && isAuthFetchFailure(authError)) {
      throw authError;
    }

    // Unauthenticated user trying to access a protected shop or admin route
    if (isProtected) {
      const loginUrl = new URL("/login", request.url);
      return NextResponse.redirect(loginUrl);
    }

    return response;
  } catch (err) {
    console.warn("[proxy] Supabase auth check failed:", err);
    // On network failure:
    // If shop route with auth cookie, allow through so client-side offline cache
    // (IndexedDB / Dexie) in ShopLayout can proceed.
    if (isShop && hasAuthCookie) {
      return response;
    }
    // If root route with auth cookie (e.g. desktop/mobile app opened offline),
    // redirect to dashboard so the offline app/POS can load.
    if (isRoot && hasAuthCookie && !viewHome) {
      return NextResponse.redirect(new URL("/dashboard", request.url));
    }
    if (isAdmin) {
      return NextResponse.redirect(new URL("/login", request.url));
    }
    return response;
  }
}

export const config = {
  matcher: [
    // Run on all paths except static files, _next internals, and the offline page.
    "/((?!_next/static|_next/image|favicon\\.ico|offline|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
