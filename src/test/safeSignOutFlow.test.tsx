/**
 * useSafeSignOut (extracted from the (shop) layout) and the pure
 * syncProtocol helpers (extracted from lib/sync/queue.ts).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import type { ReactNode } from "react";

const { prepareSignOut } = vi.hoisted(() => ({ prepareSignOut: vi.fn() }));
vi.mock("@/lib/auth/safeSignOut", async (orig) => ({
  ...(await orig<typeof import("@/lib/auth/safeSignOut")>()),
  prepareSignOut,
}));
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

import { useSafeSignOut } from "@/hooks/useSafeSignOut";
import { SignOutWarningModal } from "@/components/shop/SignOutWarningModal";
import {
  isDeterministicBusinessError,
  isTransientCommandError,
  isTransientHttpStatus,
  stripInternalMeta,
} from "@/lib/sync/syncProtocol";

beforeEach(() => vi.clearAllMocks());

describe("useSafeSignOut", () => {
  it("signs out immediately when nothing is left unsynced", async () => {
    prepareSignOut.mockResolvedValue({ online: true, remaining: 0 });
    const signOut = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useSafeSignOut(signOut));
    await act(() => result.current.requestSignOut());
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(result.current.warning).toBeNull();
  });

  it("warns instead of signing out while work is unsynced; Stay keeps the session, confirm signs out", async () => {
    prepareSignOut.mockResolvedValue({ online: false, remaining: 2 });
    const signOut = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useSafeSignOut(signOut));

    await act(() => result.current.requestSignOut());
    expect(signOut).not.toHaveBeenCalled();
    expect(result.current.warning).toMatch(
      /offline\. 2 operations have not synced/i,
    );

    act(() => result.current.cancelSignOut());
    expect(result.current.warning).toBeNull();
    expect(signOut).not.toHaveBeenCalled();

    await act(() => result.current.requestSignOut());
    await act(() => result.current.confirmSignOut());
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(result.current.warning).toBeNull();
  });

  it("SignOutWarningModal wires Stay and Sign out anyway", () => {
    const onStay = vi.fn();
    const onSignOut = vi.fn();
    render(
      <SignOutWarningModal
        warning="2 operations"
        onStay={onStay}
        onSignOut={onSignOut}
      />,
    );
    expect(
      screen.getByRole("dialog", { name: "Unsynced work on this device" }),
    ).toHaveTextContent("2 operations");
    fireEvent.click(screen.getByRole("button", { name: "Stay signed in" }));
    fireEvent.click(screen.getByRole("button", { name: "Sign out anyway" }));
    expect(onStay).toHaveBeenCalledTimes(1);
    expect(onSignOut).toHaveBeenCalledTimes(1);
  });
});

describe("syncProtocol", () => {
  it.each([401, 403, 408, 425, 429, 500, 503])("HTTP %s is transient", (s) =>
    expect(isTransientHttpStatus(s)).toBe(true),
  );
  it.each([400, 404, 409, 422])("HTTP %s is not transient", (s) =>
    expect(isTransientHttpStatus(s)).toBe(false),
  );
  it("classifies command errors", () => {
    expect(isTransientCommandError("RPC timeout")).toBe(true);
    expect(isTransientCommandError("Insufficient stock")).toBe(false);
    expect(
      isDeterministicBusinessError("Insufficient stock (available: 0)"),
    ).toBe(true);
    // A concurrent duplicate's 23505 message is neither: one attempt, then the replay succeeds.
    const dup =
      "A product or record with this SKU or Name already exists in your inventory.";
    expect(isDeterministicBusinessError(dup)).toBe(false);
    expect(isTransientCommandError(dup)).toBe(false);
  });
  it("strips internal payload keys only", () => {
    expect(
      stripInternalMeta({
        sale: { id: "s" },
        __localDeltaApplied: true,
        __appliedDeltas: [],
        __rolledBack: false,
      }),
    ).toEqual({ sale: { id: "s" } });
  });
});
