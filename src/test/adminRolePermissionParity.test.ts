import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  ADMIN_ROLES,
  hasPermission,
  type Permission,
} from "@/lib/admin/permissions";

const sql = readFileSync(
  resolve(
    __dirname,
    "../../supabase/migrations/20261209160000_shop_delete_platform_roles.sql",
  ),
  "utf8",
);

/** The roles a DB function lists in its _assert_platform_role call. */
function dbRoles(action: string): string[] {
  const m = sql.match(new RegExp(`ARRAY\\[([^\\]]*)\\], '${action}'`));
  if (!m) throw new Error(`no role check found for "${action}"`);
  return [...m[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]).sort();
}
const tsRoles = (p: Permission) =>
  ADMIN_ROLES.filter((r) => hasPermission(r, p)).sort();

describe("database role lists match src/lib/admin/permissions.ts", () => {
  it("moving a business to the trash = businesses.manage", () => {
    expect(dbRoles("moving a business to the trash")).toEqual(
      tsRoles("businesses.manage"),
    );
  });
  it("permanent deletion = businesses.destroy", () => {
    expect(dbRoles("permanently deleting a business")).toEqual(
      tsRoles("businesses.destroy"),
    );
  });
  it("neither function reads the legacy profiles.is_admin flag", () => {
    expect(sql.replace(/--.*$/gm, "")).not.toMatch(/is_admin/);
  });
});
