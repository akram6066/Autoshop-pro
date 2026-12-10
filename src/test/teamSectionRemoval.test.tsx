/**
 * Team settings UI: owners can only "Remove from this shop". No password reset
 * and no global account deletion are offered.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

const SHOP = "00000000-0000-4000-8000-000000000010";
const OWNER = "00000000-0000-4000-8000-000000000001";
const STAFF = "00000000-0000-4000-8000-000000000002";

// ─── U12: hook ────────────────────────────────────────────────────────────────

describe("useRemoveStaffFromShop", () => {
  beforeEach(() => vi.restoreAllMocks());

  function wrapper() {
    const qc = new QueryClient();
    const invalidate = vi.spyOn(qc, "invalidateQueries");
    const Wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    return { Wrapper, invalidate };
  }

  it("U12: POSTs {shop_id, user_id} to /api/shop/members/remove and refreshes the team", async () => {
    const { useRemoveStaffFromShop } =
      await vi.importActual<typeof import("@/hooks/useTeam")>(
        "@/hooks/useTeam",
      );
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        new Response(JSON.stringify({ ok: true }), { status: 200 }),
      );
    const { Wrapper, invalidate } = wrapper();
    const { result } = renderHook(() => useRemoveStaffFromShop(), {
      wrapper: Wrapper,
    });

    await act(() => result.current(SHOP, STAFF));

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe("/api/shop/members/remove");
    expect((init as RequestInit).method).toBe("POST");
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({
      shop_id: SHOP,
      user_id: STAFF,
    });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["team", SHOP] });
  });

  it("U12: surfaces the server error message and does not refresh", async () => {
    const { useRemoveStaffFromShop } =
      await vi.importActual<typeof import("@/hooks/useTeam")>(
        "@/hooks/useTeam",
      );
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: "Shop owners cannot be removed" }), {
        status: 403,
      }),
    );
    const { Wrapper, invalidate } = wrapper();
    const { result } = renderHook(() => useRemoveStaffFromShop(), {
      wrapper: Wrapper,
    });

    await expect(result.current(SHOP, STAFF)).rejects.toThrow(
      "Shop owners cannot be removed",
    );
    expect(invalidate).not.toHaveBeenCalled();
  });
});

// ─── U13: TeamSection ─────────────────────────────────────────────────────────

const { removeSpy } = vi.hoisted(() => ({
  removeSpy: vi.fn(async () => undefined),
}));

// The permission editor has its own tests and needs a QueryClient; this file is about removal only.
vi.mock("@/app/(shop)/settings/_components/StaffPermissionsEditor", () => ({
  StaffPermissionsEditor: () => null,
}));

vi.mock("@/hooks/useTeam", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useTeam")>();
  return {
    ...actual,
    useTeam: () => ({
      data: [
        { user_id: OWNER, role: "owner", full_name: "Olive Owner" },
        { user_id: STAFF, role: "staff", full_name: "Sam Staff" },
      ],
      isError: false,
      isLoading: false,
    }),
    useAddStaff: () => vi.fn(),
    useRemoveStaffFromShop: () => removeSpy,
  };
});

vi.mock("@/stores/authStore", () => {
  const state = {
    shopId: SHOP,
    user: { id: OWNER, email: "owner@example.com" },
    profile: { full_name: "Olive Owner" },
  };
  type S = typeof state;
  return {
    useAuthStore: <T,>(sel: (s: S) => T) => sel(state),
    selectShopId: (s: S) => s.shopId,
    selectUser: (s: S) => s.user,
    selectProfile: (s: S) => s.profile,
  };
});

// jsdom has no <dialog>.showModal(); render the modal body inline.
vi.mock("@/components/ui/Modal", () => ({
  Modal: ({
    isOpen,
    title,
    children,
  }: {
    isOpen: boolean;
    title: string;
    children: ReactNode;
  }) =>
    isOpen ? (
      <div role="dialog" aria-label={title}>
        {children}
      </div>
    ) : null,
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

describe("TeamSection", () => {
  beforeEach(() => removeSpy.mockClear());

  it("U13: offers only 'Remove from this shop' — no password reset, no account deletion", async () => {
    const { TeamSection } =
      await import("@/app/(shop)/settings/_components/TeamSection");
    render(<TeamSection maxStaff={5} />);

    // Owners have no Manage button; staff do.
    const manageButtons = screen.getAllByRole("button", { name: "Manage" });
    expect(manageButtons).toHaveLength(1);
    fireEvent.click(manageButtons[0]);

    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("Remove from this shop");
    expect(dialog).not.toHaveTextContent(/reset password/i);
    expect(dialog).not.toHaveTextContent(/delete/i);
    expect(screen.queryByPlaceholderText(/new password/i)).toBeNull();

    fireEvent.click(
      screen.getByRole("button", { name: "Remove from this shop" }),
    );
    expect(screen.getByRole("dialog")).toHaveTextContent(
      /They keep their account/i,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Yes, remove from this shop" }),
    );

    await waitFor(() => expect(removeSpy).toHaveBeenCalledWith(SHOP, STAFF));
    expect(removeSpy).toHaveBeenCalledTimes(1);
  });
});
