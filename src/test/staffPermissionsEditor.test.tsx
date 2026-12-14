import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const mutateAsync = vi.fn();
let members: Array<{
  user_id: string;
  role: string;
  permissions: Record<string, boolean>;
}> = [];

vi.mock("@/hooks/usePermissions", () => ({
  useMemberPermissions: () => ({
    data: members,
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  }),
  useSetMemberPermissions: () => ({ mutateAsync, isPending: false }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { StaffPermissionsEditor } from "@/app/(shop)/settings/_components/StaffPermissionsEditor";

const sw = (name: RegExp) =>
  screen.getByRole("switch", { name }) as HTMLInputElement;
const mount = () =>
  render(<StaffPermissionsEditor shopId="s1" userId="u1" name="Amina" />);

beforeEach(() => {
  mutateAsync.mockReset().mockResolvedValue({});
  members = [{ user_id: "u1", role: "staff", permissions: {} }];
});

describe("StaffPermissionsEditor", () => {
  it("starts from today's defaults and nothing is savable until something changes", () => {
    mount();
    expect(sw(/Void sales/).checked).toBe(false);
    expect(sw(/Stock adjustments/).checked).toBe(true);
    expect(
      (
        screen.getByRole("button", {
          name: "Save permissions",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });

  it("a preset fills every switch; Manager then saves the full map", async () => {
    mount();
    fireEvent.click(screen.getByRole("button", { name: "Manager" }));
    expect(sw(/Void sales/).checked).toBe(true);
    expect(sw(/Reports/).checked).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Save permissions" }));
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1));
    expect(mutateAsync.mock.calls[0][0]).toEqual({
      userId: "u1",
      permissions: {
        void_sales: true,
        manage_products: true,
        manage_prices: true,
        manage_purchases: true,
        adjust_stock: true,
        process_returns: true,
        delete_customers: true,
        view_reports: true,
        approve_transfers: true,
      },
    });
  });

  it("one switch makes it Custom; Reset puts the saved values back", () => {
    mount();
    fireEvent.click(sw(/Void sales/));
    expect(screen.getByText("Custom")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(sw(/Void sales/).checked).toBe(false);
  });

  it("shows what the owner saved earlier", () => {
    members = [
      {
        user_id: "u1",
        role: "staff",
        permissions: { void_sales: true, adjust_stock: false },
      },
    ];
    mount();
    expect(sw(/Void sales/).checked).toBe(true);
    expect(sw(/Stock adjustments/).checked).toBe(false);
  });
});
