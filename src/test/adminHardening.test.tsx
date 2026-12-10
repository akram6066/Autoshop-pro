import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";
import {
  AdminInitial,
  AdminPagination,
  parseAdminPage,
} from "@/app/admin/_components/AdminUI";
import { ShopWarningBanner } from "@/app/admin/shops/_components/ShopWarningBanner";

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const mockAdminId = "11111111-1111-4111-8111-111111111111";
const otherUserId = "22222222-2222-4222-8222-222222222222";
let mockRemainingAdmins = 0;

vi.mock("@/lib/admin/require-admin", () => ({
  requirePermission: async () => ({
    adminId: mockAdminId,
    email: "admin@test.local",
    fullName: "Admin",
    role: "super_admin",
  }),
}));

vi.mock("@/lib/admin/audit", () => ({
  recordAudit: vi.fn().mockResolvedValue(undefined),
  recordAuditBestEffort: vi.fn().mockResolvedValue(undefined),
  auditFirst: vi
    .fn()
    .mockResolvedValue({ ok: true, failed: async () => undefined }),
}));

vi.mock("@/lib/admin/logger", () => ({
  logAdminAction: vi.fn(),
  logEvent: vi.fn(),
}));

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));

vi.mock("@/lib/admin/db", () => ({
  adminDb: () => ({
    from: (table: string) => ({
      select: (_cols: string, opts?: { count?: string; head?: boolean }) => {
        if (opts?.head) {
          return {
            eq: () => ({
              neq: async () => ({ count: mockRemainingAdmins, error: null }),
            }),
          };
        }
        return {
          eq: () => ({
            maybeSingle: async () =>
              table === "platform_admins"
                ? { data: { role: "super_admin" }, error: null }
                : { data: { full_name: "Target" }, error: null },
          }),
        };
      },
      // The database trigger refuses to remove the last super_admin; mirror that here.
      delete: () => ({
        eq: async () => ({
          error:
            mockRemainingAdmins === 0
              ? { message: "cannot remove the last super_admin" }
              : null,
        }),
      }),
      upsert: async () => ({ error: null }),
      update: () => ({ eq: async () => ({ error: null }) }),
    }),
    auth: {
      admin: {
        deleteUser: vi.fn().mockResolvedValue({ error: null }),
      },
    },
  }),
}));

describe("Admin security, UI & pagination hardening", () => {
  beforeEach(() => {
    mockRemainingAdmins = 0;
  });

  it("redirects unauthenticated /admin requests to /login at the proxy edge", async () => {
    const req = new NextRequest("https://kazivida.test/admin/shops");
    const res = await proxy(req);
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("https://kazivida.test/login");
  });

  it("parses page query params without NaN on malformed inputs", () => {
    expect(parseAdminPage(undefined)).toBe(1);
    expect(parseAdminPage("abc")).toBe(1);
    expect(parseAdminPage("-4")).toBe(1);
    expect(parseAdminPage("0")).toBe(1);
    expect(parseAdminPage("12")).toBe(12);
  });

  it("renders AdminInitial safely when name is empty or whitespace", () => {
    const { rerender } = render(
      <AdminInitial name="" bg="#eee" color="#111" />,
    );
    expect(screen.getByText("?")).toBeInTheDocument();

    rerender(<AdminInitial name="   " bg="#eee" color="#111" />);
    expect(screen.getByText("?")).toBeInTheDocument();
  });

  it("renders pages beyond 10 with Prev/Next and last-page link in AdminPagination", () => {
    render(
      <AdminPagination current={12} total={25} hrefFn={(p) => `?page=${p}`} />,
    );
    expect(screen.getByRole("link", { name: "Prev" })).toHaveAttribute(
      "href",
      "?page=11",
    );
    expect(screen.getByRole("link", { name: "Next" })).toHaveAttribute(
      "href",
      "?page=13",
    );
    expect(screen.getByRole("link", { name: "25" })).toHaveAttribute(
      "href",
      "?page=25",
    );
  });

  it("shows Empty Trash button even when only 1 shop is in trash", () => {
    render(<ShopWarningBanner deletedCount={1} />);
    expect(
      screen.getByRole("button", { name: /Empty Trash \(1\)/i }),
    ).toBeInTheDocument();
  });

  it("blocks self-demotion, self-deletion, and removing the last admin on the server", async () => {
    const { setAdminRole, deleteUser } =
      await import("@/app/admin/users/_actions");

    const selfDemote = await setAdminRole(mockAdminId, null);
    expect(selfDemote).toEqual({
      ok: false,
      error: "You cannot change your own admin role.",
    });

    const selfDelete = await deleteUser(mockAdminId);
    expect(selfDelete).toEqual({
      ok: false,
      error: "You cannot delete your own account.",
    });

    mockRemainingAdmins = 0;
    const lastAdminDemote = await setAdminRole(otherUserId, null);
    expect(lastAdminDemote).toEqual({
      ok: false,
      error: "Cannot remove the last Super Admin.",
    });

    const lastAdminDelete = await deleteUser(otherUserId);
    expect(lastAdminDelete).toEqual({
      ok: false,
      error: "Cannot delete the last Super Admin.",
    });
  });
});
