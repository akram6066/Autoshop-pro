/**
 * Single source of truth for the public domain name and its subdomains.
 *
 * Everything that used to hardcode "kazivida.com" / "app." / "superadmin." derives from here, so
 * a staging or white-label deployment only sets environment variables (all optional):
 *
 *   NEXT_PUBLIC_ROOT_DOMAIN      default "kazivida.com"   e.g. "staging.example.com"
 *   NEXT_PUBLIC_APP_SUBDOMAIN    default "app"
 *   NEXT_PUBLIC_ADMIN_SUBDOMAIN  default "superadmin"
 *
 * These are NEXT_PUBLIC_*: they are inlined at build time (redeploy after changing them). Each
 * must be referenced as a literal `process.env.NEXT_PUBLIC_X` so the bundler can inline it.
 *
 * Pure, no I/O, safe to import from server, client and edge code. `next.config.ts` cannot import
 * this file and carries a copy of `cleanHost`; keep the two in step.
 */

/** Lower-cases and strips any protocol, path or trailing slash a human might paste into an env var. */
function cleanHost(value: string | undefined, fallback: string): string {
  const host = (value ?? "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "");
  return host || fallback;
}

export const ROOT_DOMAIN = cleanHost(
  process.env.NEXT_PUBLIC_ROOT_DOMAIN,
  "kazivida.com",
);
export const APP_SUBDOMAIN = cleanHost(
  process.env.NEXT_PUBLIC_APP_SUBDOMAIN,
  "app",
);
export const ADMIN_SUBDOMAIN = cleanHost(
  process.env.NEXT_PUBLIC_ADMIN_SUBDOMAIN,
  "superadmin",
);

export const MARKETING_HOST = ROOT_DOMAIN;
export const APP_HOST = `${APP_SUBDOMAIN}.${ROOT_DOMAIN}`;
export const SUPERADMIN_HOST = `${ADMIN_SUBDOMAIN}.${ROOT_DOMAIN}`;

/** Absolute origins (no trailing slash). */
export const SITE_URL = `https://${MARKETING_HOST}`;
export const APP_URL = `https://${APP_HOST}`;

export const SUPPORT_EMAIL = `support@${ROOT_DOMAIN}`;
