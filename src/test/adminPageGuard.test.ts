/**
 * BE-02 (hotfix): every admin page authorizes itself.
 *
 * The admin pages read with the service role (adminDb). Their only gate used to
 * be app/admin/layout.tsx, and Next.js layouts do not re-run on client-side
 * navigation / partial renders, so a page must not rely on its layout.
 *
 *   1. behaviour: with requireAdmin() rejecting, the page rejects and the
 *      service-role client is NEVER created;
 *   2. control: with requireAdmin() resolving, the page does go on to read;
 *   3. static: requireAdmin() is awaited before the first adminDb() call.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const { requireAdmin, adminDb } = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  adminDb: vi.fn(),
}));

vi.mock("@/lib/admin/require-admin", () => ({ requireAdmin }));
vi.mock("@/lib/admin/db", () => ({ adminDb }));
vi.mock("@/lib/supabase/server", () => ({
  createServerSupabaseClient: async () => ({
    auth: { getUser: async () => ({ data: { user: null } }) },
  }),
}));

type Page = (props?: unknown) => Promise<unknown>;

const PAGES: Record<string, () => Promise<{ default: unknown }>> = {
  dashboard: () => import("@/app/admin/dashboard/page"),
  inquiries: () => import("@/app/admin/inquiries/page"),
  logs: () => import("@/app/admin/logs/page"),
  settings: () => import("@/app/admin/settings/page"),
  shops: () => import("@/app/admin/shops/page"),
  subscriptions: () => import("@/app/admin/subscriptions/page"),
  users: () => import("@/app/admin/users/page"),
};

const props = { searchParams: Promise.resolve({}) };

beforeEach(() => {
  vi.clearAllMocks();
  // Any read the page attempts after the guard fails loudly instead of hitting a database.
  adminDb.mockImplementation(() => {
    throw new Error("adminDb reached");
  });
});

describe.each(Object.keys(PAGES))("admin/%s/page", (name) => {
  it("rejects a non-admin and never creates the service-role client", async () => {
    requireAdmin.mockRejectedValue(new Error("Forbidden"));
    const { default: page } = await PAGES[name]();
    await expect((page as Page)(props)).rejects.toThrow("Forbidden");
    expect(requireAdmin).toHaveBeenCalledTimes(1);
    expect(adminDb).not.toHaveBeenCalled();
  });

  it("control: an admin passes the guard and the page goes on to read", async () => {
    requireAdmin.mockResolvedValue({ adminId: "admin-1" });
    const { default: page } = await PAGES[name]();
    await expect((page as Page)(props)).rejects.toThrow("adminDb reached");
    expect(adminDb).toHaveBeenCalled();
  });

  it("source: awaiting requireAdmin() is the first statement of the page function", () => {
    const src = readFileSync(
      resolve(__dirname, `../app/admin/${name}/page.tsx`),
      "utf8",
    );
    // `export default async function Name(...) {` then only comments, then the guard.
    const firstStatement =
      /export default async function \w+\([^)]*\)[^{\n]*\{\s*(?:\/\/[^\n]*\s*)*await requireAdmin\(\);/;
    expect(src).toMatch(firstStatement);
  });
});
