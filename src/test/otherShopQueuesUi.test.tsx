/**
 * "Work held in other shops": the modal (what is offered) and the badge entry
 * point (what happens on export / retry, including refusal for a removed
 * member). The authorization itself (server-verified identity / membership) is
 * tested in offlineQueue/otherShopsActions.test.ts; here the lib calls are
 * mocked. Not covered: a real browser.
 */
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
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

const hookState = vi.hoisted(() => ({ items: [] as unknown[] }));
vi.mock("@/hooks/useOtherShopQueues", () => ({
  useOtherShopQueues: () => hookState.items,
}));

const lib = vi.hoisted(() => ({
  exportOwnEntries: vi.fn(),
  retryOtherShop: vi.fn(),
}));
vi.mock("@/lib/sync/queue", async () => {
  class SyncNotAuthorizedError extends Error {}
  return { ...lib, SyncNotAuthorizedError };
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { OtherShopQueues } from "@/components/shop/sync/OtherShopQueues";
import { OtherShopQueuesModal } from "@/components/shop/sync/OtherShopQueuesModal";
import { SyncNotAuthorizedError } from "@/lib/sync/queue";
import { useAuthStore } from "@/stores/authStore";

const SHOP_X = "22222222-2222-4222-8222-222222222222";
const SHOP_Y = "33333333-3333-4333-8333-333333333333";

const items = [
  {
    shopId: SHOP_X,
    pending: 0,
    failed: 2,
    firstError: "You are no longer a member of this shop.",
  },
  { shopId: SHOP_Y, pending: 3, failed: 0, firstError: undefined },
];

beforeEach(() => {
  vi.clearAllMocks();
  hookState.items = [];
  useAuthStore.setState({
    shops: [{ id: SHOP_Y, name: "Mombasa Tyres", role: "staff" } as never],
  });
  URL.createObjectURL = vi.fn(() => "blob:x");
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
});

describe("OtherShopQueuesModal", () => {
  const props = {
    items,
    shopName: (id: string) => (id === SHOP_Y ? "Mombasa Tyres" : "Old shop"),
    busyShopId: null,
    onExport: vi.fn(),
    onRetry: vi.fn(),
    onClose: vi.fn(),
  };

  it("shows pending and failed counts and the error for each shop", () => {
    render(<OtherShopQueuesModal {...props} />);
    expect(screen.getByText("Old shop")).toBeTruthy();
    expect(screen.getByText("0 pending · 2 failed")).toBeTruthy();
    expect(
      screen.getByText("You are no longer a member of this shop."),
    ).toBeTruthy();
    expect(screen.getByText("Mombasa Tyres")).toBeTruthy();
    expect(screen.getByText("3 pending · 0 failed")).toBeTruthy();
  });

  it("offers export for every shop, retry only where something failed, and never a discard", () => {
    render(<OtherShopQueuesModal {...props} />);
    expect(
      screen.getAllByRole("button", { name: /export my entries/i }),
    ).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: /retry/i })).toHaveLength(1);
    expect(
      screen.queryByRole("button", { name: /discard|delete|remove|clear/i }),
    ).toBeNull();
  });

  it("routes the buttons to the right shop", () => {
    render(<OtherShopQueuesModal {...props} />);
    fireEvent.click(
      screen.getAllByRole("button", { name: /export my entries/i })[1],
    );
    expect(props.onExport).toHaveBeenCalledWith(SHOP_Y);
    fireEvent.click(screen.getByRole("button", { name: /retry/i }));
    expect(props.onRetry).toHaveBeenCalledWith(SHOP_X);
  });

  it("disables the actions while one is running", () => {
    render(<OtherShopQueuesModal {...props} busyShopId={SHOP_X} />);
    for (const b of screen.getAllByRole("button", { name: /export|retry/i })) {
      expect((b as HTMLButtonElement).disabled).toBe(true);
    }
  });
});

describe("OtherShopQueues (badge entry point)", () => {
  it("renders nothing when nothing is held elsewhere", () => {
    const { container } = render(<OtherShopQueues activeShopId="active" />);
    expect(container.innerHTML).toBe("");
  });

  it("shows the total and opens the list; unknown shops get a neutral name", () => {
    hookState.items = items;
    render(<OtherShopQueues activeShopId="active" />);
    fireEvent.click(screen.getByRole("button", { name: /5 operations held/i }));
    expect(
      screen.getByRole("dialog", { name: /held in other shops/i }),
    ).toBeTruthy();
    expect(screen.getByText("Mombasa Tyres")).toBeTruthy();
    expect(screen.getByText(/Another shop \(22222222\)/)).toBeTruthy();
  });

  it("export downloads the user's own entries and changes nothing", async () => {
    hookState.items = items;
    lib.exportOwnEntries.mockResolvedValue({ entries: [] });
    render(<OtherShopQueues activeShopId="active" />);
    fireEvent.click(screen.getByRole("button", { name: /operations held/i }));
    fireEvent.click(
      screen.getAllByRole("button", { name: /export my entries/i })[0],
    );
    await waitFor(() =>
      expect(lib.exportOwnEntries).toHaveBeenCalledWith(SHOP_X),
    );
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(lib.retryOtherShop).not.toHaveBeenCalled();
  });

  it("a removed member's retry is refused with the server-backed message, and nothing else happens", async () => {
    hookState.items = items;
    lib.retryOtherShop.mockRejectedValue(
      new SyncNotAuthorizedError(
        "Retry is only available while the server confirms you are a member of this shop.",
      ),
    );
    render(<OtherShopQueues activeShopId="active" />);
    fireEvent.click(screen.getByRole("button", { name: /operations held/i }));
    fireEvent.click(screen.getByRole("button", { name: /retry/i }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Retry is only available while the server confirms you are a member of this shop.",
      ),
    );
    expect(toast.info).not.toHaveBeenCalled();
  });

  it("an unexpected error is reported without losing anything", async () => {
    hookState.items = items;
    lib.retryOtherShop.mockRejectedValue(new Error("boom"));
    render(<OtherShopQueues activeShopId="active" />);
    fireEvent.click(screen.getByRole("button", { name: /operations held/i }));
    fireEvent.click(screen.getByRole("button", { name: /retry/i }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        expect.stringContaining("still saved on this device"),
      ),
    );
  });
});
