import { describe, expect, it } from "vitest";
import { hostKind, resolveHostRedirect, type HostKind } from "@/lib/hosts";

const go = (kind: HostKind, pathname: string, search = "") =>
  resolveHostRedirect({ kind, pathname, search });

describe("hostKind", () => {
  it("recognises the three hosts, www and ports, case-insensitively", () => {
    expect(hostKind("kazivida.com")).toBe("marketing");
    expect(hostKind("www.kazivida.com")).toBe("marketing");
    expect(hostKind("APP.Kazivida.com")).toBe("app");
    expect(hostKind("superadmin.kazivida.com:443")).toBe("superadmin");
  });

  it("gives unknown hosts no rules (localhost, old vercel address, lookalikes)", () => {
    expect(hostKind("localhost:3000")).toBe("other");
    expect(hostKind("127.0.0.1:3000")).toBe("other");
    expect(hostKind("autoshop-pro-phi.vercel.app")).toBe("other");
    expect(hostKind("app.kazivida.com.evil.com")).toBe("other");
    expect(hostKind("evilkazivida.com")).toBe("other");
    expect(hostKind(null)).toBe("other");
  });
});

describe("other hosts are never redirected", () => {
  for (const p of ["/", "/dashboard", "/admin/users", "/login", "/privacy"]) {
    it(p, () => expect(go("other", p)).toBeNull());
  }
});

describe("marketing host (kazivida.com)", () => {
  it("serves the landing and legal pages", () => {
    for (const p of [
      "/",
      "/privacy",
      "/terms",
      "/contact",
      "/api/contact",
      "/sitemap.xml",
    ]) {
      expect(go("marketing", p), p).toBeNull();
    }
  });

  it("sends app paths to the app host, keeping path and query", () => {
    expect(go("marketing", "/login")).toBe("https://app.kazivida.com/login");
    expect(go("marketing", "/signup", "?plan=pro")).toBe(
      "https://app.kazivida.com/signup?plan=pro",
    );
    expect(go("marketing", "/dashboard")).toBe(
      "https://app.kazivida.com/dashboard",
    );
    expect(go("marketing", "/billing")).toBe(
      "https://app.kazivida.com/billing",
    );
  });

  it("sends /admin to the superadmin host", () => {
    expect(go("marketing", "/admin/users")).toBe(
      "https://superadmin.kazivida.com/admin/users",
    );
  });

  it("does not treat a lookalike prefix as an app path", () => {
    expect(go("marketing", "/loginfoo")).toBeNull();
    expect(go("marketing", "/administrator")).toBeNull();
  });
});

describe("app host (app.kazivida.com)", () => {
  it("serves the app and its auth pages", () => {
    for (const p of [
      "/",
      "/login",
      "/signup",
      "/dashboard",
      "/pos",
      "/billing",
      "/api/subscription/status",
    ]) {
      expect(go("app", p), p).toBeNull();
    }
  });

  it("sends /admin to the superadmin host and legal pages to the marketing host", () => {
    expect(go("app", "/admin")).toBe("https://superadmin.kazivida.com/admin");
    expect(go("app", "/terms")).toBe("https://kazivida.com/terms");
  });
});

describe("superadmin host (superadmin.kazivida.com)", () => {
  it("serves /admin, login and password update", () => {
    for (const p of [
      "/admin",
      "/admin/shops",
      "/login",
      "/update-password",
      "/api/admin/run-prune",
    ]) {
      expect(go("superadmin", p), p).toBeNull();
    }
  });

  it("opens the admin dashboard at the root", () => {
    expect(go("superadmin", "/")).toBe("https://superadmin.kazivida.com/admin");
  });

  it("sends shop paths and signup to the app host, legal pages to marketing", () => {
    expect(go("superadmin", "/dashboard")).toBe(
      "https://app.kazivida.com/dashboard",
    );
    expect(go("superadmin", "/pos")).toBe("https://app.kazivida.com/pos");
    expect(go("superadmin", "/signup")).toBe("https://app.kazivida.com/signup");
    expect(go("superadmin", "/privacy")).toBe("https://kazivida.com/privacy");
  });
});
