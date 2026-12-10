import { describe, expect, it } from "vitest";
import {
  ADMIN_ROLES,
  PERMISSIONS,
  hasPermission,
  isAdminRole,
  permissionsFor,
} from "@/lib/admin/permissions";

describe("admin permissions", () => {
  it("super_admin has every permission", () => {
    for (const p of PERMISSIONS)
      expect(hasPermission("super_admin", p)).toBe(true);
  });

  it("only super_admin can manage admins, delete users or destroy businesses", () => {
    for (const role of ADMIN_ROLES.filter((r) => r !== "super_admin")) {
      expect(hasPermission(role, "admins.manage")).toBe(false);
      expect(hasPermission(role, "users.delete")).toBe(false);
      expect(hasPermission(role, "businesses.destroy")).toBe(false);
    }
  });

  it("support_admin: tickets and read access, no billing changes or system control", () => {
    expect(permissionsFor("support_admin").sort()).toEqual(
      [
        "dashboard.view",
        "businesses.view",
        "users.view",
        "support.view",
        "support.manage",
        "billing.view",
      ].sort(),
    );
    expect(hasPermission("support_admin", "billing.manage")).toBe(false);
    expect(hasPermission("support_admin", "system.manage")).toBe(false);
  });

  it("billing_admin: plans, subscriptions and payments, but not businesses or support", () => {
    expect(hasPermission("billing_admin", "billing.manage")).toBe(true);
    expect(hasPermission("billing_admin", "payments.reconcile")).toBe(true);
    expect(hasPermission("billing_admin", "businesses.manage")).toBe(false);
    expect(hasPermission("billing_admin", "support.manage")).toBe(false);
    expect(hasPermission("billing_admin", "settings.manage")).toBe(false);
  });

  it("technical_admin: system and audit only, no customer or billing data changes", () => {
    expect(hasPermission("technical_admin", "system.manage")).toBe(true);
    expect(hasPermission("technical_admin", "audit.view")).toBe(true);
    expect(hasPermission("technical_admin", "billing.manage")).toBe(false);
    expect(hasPermission("technical_admin", "businesses.manage")).toBe(false);
    expect(hasPermission("technical_admin", "users.manage")).toBe(false);
  });

  it("no role or no permission means no access", () => {
    expect(hasPermission(null, "dashboard.view")).toBe(false);
    expect(hasPermission(undefined, "dashboard.view")).toBe(false);
    // @ts-expect-error unknown permission
    expect(hasPermission("super_admin", "nope")).toBe(false);
  });

  it("isAdminRole accepts only the four roles", () => {
    for (const r of ADMIN_ROLES) expect(isAdminRole(r)).toBe(true);
    for (const bad of ["admin", "", null, undefined, 1, "SUPER_ADMIN"]) {
      expect(isAdminRole(bad)).toBe(false);
    }
  });
});
