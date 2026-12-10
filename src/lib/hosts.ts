/**
 * Host-based routing for the three public hostnames (defaults shown; configurable in ./site):
 *
 *   kazivida.com              marketing site (landing, privacy, terms, contact)
 *   app.kazivida.com          the shop app (login, signup, dashboard, POS ...)
 *   superadmin.kazivida.com   the platform admin panel (/admin)
 *
 * Any other host (localhost, the old *.vercel.app address, preview deployments)
 * is "other" and gets NO rules, so development and installs made from an older
 * address keep working exactly as before.
 *
 * Pure: no I/O, so every rule is unit-tested. Cookies are host-only, so a login
 * on app.kazivida.com is deliberately NOT shared with superadmin.kazivida.com.
 */

import { ROOT_DOMAIN, MARKETING_HOST, APP_HOST, SUPERADMIN_HOST } from "./site";

// Re-exported so existing imports keep working. The names live in ./site (env-driven).
export { ROOT_DOMAIN, MARKETING_HOST, APP_HOST, SUPERADMIN_HOST };

export type HostKind = "marketing" | "app" | "superadmin" | "other";

export function hostKind(rawHost: string | null | undefined): HostKind {
  if (!rawHost) return "other";
  const host = rawHost.toLowerCase().split(":")[0];
  if (host === APP_HOST) return "app";
  if (host === SUPERADMIN_HOST) return "superadmin";
  if (host === MARKETING_HOST || host === `www.${ROOT_DOMAIN}`)
    return "marketing";
  return "other";
}

/** Paths that belong to the shop app (authenticated shell and its auth pages). */
const APP_PREFIXES = [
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
  "/login",
  "/signup",
  "/setup",
  "/choose-plan",
  "/update-password",
];

/** Public marketing pages. */
const MARKETING_PREFIXES = ["/privacy", "/terms", "/contact"];

const under = (pathname: string, prefix: string) =>
  pathname === prefix || pathname.startsWith(`${prefix}/`);

const isApp = (p: string) => APP_PREFIXES.some((x) => under(p, x));
const isMarketing = (p: string) => MARKETING_PREFIXES.some((x) => under(p, x));
const isAdmin = (p: string) => under(p, "/admin");

const to = (host: string, pathname: string, search: string) =>
  `https://${host}${pathname}${search}`;

/**
 * The absolute URL this request should be redirected to, or null to serve it here.
 * `search` includes the leading "?" (or is empty).
 */
export function resolveHostRedirect(input: {
  kind: HostKind;
  pathname: string;
  search: string;
}): string | null {
  const { kind, pathname, search } = input;

  switch (kind) {
    case "marketing":
      if (isAdmin(pathname)) return to(SUPERADMIN_HOST, pathname, search);
      if (isApp(pathname)) return to(APP_HOST, pathname, search);
      return null;

    case "app":
      if (isAdmin(pathname)) return to(SUPERADMIN_HOST, pathname, search);
      if (isMarketing(pathname)) return to(MARKETING_HOST, pathname, search);
      return null;

    case "superadmin":
      if (pathname === "/") return to(SUPERADMIN_HOST, "/admin", search);
      if (
        isApp(pathname) &&
        !under(pathname, "/login") &&
        !under(pathname, "/update-password")
      ) {
        return to(APP_HOST, pathname, search);
      }
      if (isMarketing(pathname)) return to(MARKETING_HOST, pathname, search);
      return null;

    default:
      return null;
  }
}
