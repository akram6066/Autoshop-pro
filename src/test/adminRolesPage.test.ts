import { describe, expect, it } from "vitest";
import {
  ADMIN_ROLES,
  PERMISSIONS,
  PERMISSION_LABELS,
  ROLE_PERMISSIONS,
  hasPermission,
} from "@/lib/admin/permissions";

describe("roles and permissions model", () => {
  it("every permission has a plain-language label, and no label is orphaned", () => {
    expect(Object.keys(PERMISSION_LABELS).sort()).toEqual(
      [...PERMISSIONS].sort(),
    );
  });

  it("only Super Admin can manage administrators or permanently delete anything", () => {
    for (const r of ADMIN_ROLES) {
      const isSuper = r === "super_admin";
      expect(hasPermission(r, "admins.manage")).toBe(isSuper);
      expect(hasPermission(r, "businesses.destroy")).toBe(isSuper);
      expect(hasPermission(r, "users.delete")).toBe(isSuper);
    }
  });

  it("Super Admin holds every permission; every other role is a strict subset", () => {
    expect(ROLE_PERMISSIONS.super_admin.size).toBe(PERMISSIONS.length);
    for (const r of ADMIN_ROLES.filter((x) => x !== "super_admin")) {
      expect(ROLE_PERMISSIONS[r].size).toBeLessThan(PERMISSIONS.length);
    }
  });

  it("role scopes match their purpose", () => {
    expect(hasPermission("support_admin", "support.manage")).toBe(true);
    expect(hasPermission("support_admin", "billing.manage")).toBe(false);
    expect(hasPermission("billing_admin", "billing.manage")).toBe(true);
    expect(hasPermission("billing_admin", "users.manage")).toBe(false);
    expect(hasPermission("technical_admin", "system.manage")).toBe(true);
    expect(hasPermission("technical_admin", "billing.view")).toBe(false);
    expect(hasPermission("technical_admin", "businesses.view")).toBe(false);
  });
});
