import { afterEach, describe, expect, it, vi } from "vitest";

// site.ts reads NEXT_PUBLIC_* at import time (build-time inlining), so each case re-imports it.
async function load(env: Record<string, string | undefined>) {
  vi.resetModules();
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) vi.stubEnv(k, "");
    else vi.stubEnv(k, v);
  }
  return import("@/lib/site");
}

afterEach(() => vi.unstubAllEnvs());

describe("site config", () => {
  it("defaults to the production hosts", async () => {
    const s = await load({});
    expect(s.ROOT_DOMAIN).toBe("kazivida.com");
    expect(s.APP_HOST).toBe("app.kazivida.com");
    expect(s.SUPERADMIN_HOST).toBe("superadmin.kazivida.com");
    expect(s.SITE_URL).toBe("https://kazivida.com");
    expect(s.SUPPORT_EMAIL).toBe("support@kazivida.com");
  });

  it("derives every host and URL from the env vars", async () => {
    const s = await load({
      NEXT_PUBLIC_ROOT_DOMAIN: "staging.example.com",
      NEXT_PUBLIC_APP_SUBDOMAIN: "shop",
      NEXT_PUBLIC_ADMIN_SUBDOMAIN: "ops",
    });
    expect(s.MARKETING_HOST).toBe("staging.example.com");
    expect(s.APP_HOST).toBe("shop.staging.example.com");
    expect(s.SUPERADMIN_HOST).toBe("ops.staging.example.com");
    expect(s.SITE_URL).toBe("https://staging.example.com");
    expect(s.APP_URL).toBe("https://shop.staging.example.com");
    expect(s.SUPPORT_EMAIL).toBe("support@staging.example.com");
  });

  it("tolerates a pasted protocol, path, case and whitespace", async () => {
    const s = await load({
      NEXT_PUBLIC_ROOT_DOMAIN: "  HTTPS://Example.COM/  ",
    });
    expect(s.ROOT_DOMAIN).toBe("example.com");
  });

  it("routes by the configured hosts", async () => {
    vi.resetModules();
    vi.stubEnv("NEXT_PUBLIC_ROOT_DOMAIN", "example.com");
    vi.stubEnv("NEXT_PUBLIC_APP_SUBDOMAIN", "shop");
    const h = await import("@/lib/hosts");
    expect(h.hostKind("shop.example.com")).toBe("app");
    expect(h.hostKind("app.example.com")).toBe("other");
    expect(
      h.resolveHostRedirect({
        kind: "marketing",
        pathname: "/login",
        search: "",
      }),
    ).toBe("https://shop.example.com/login");
  });
});
