/**
 * The recovery flow end to end through the real SyncBadge (badge -> Held
 * operations -> review -> approve -> flush -> result), against the in-memory
 * queue. Complements recoveryApproval / recoveryFlush (logic) and
 * heldOperationsUi (components). Not a real browser, not a real Supabase.
 */
vi.mock(
  "@/lib/supabase/client",
  async () =>
    (await import("@/test/helpers/offlineQueueMocks")).supabaseClientModule,
);
vi.mock(
  "@/lib/monitoring/sentry",
  async () => (await import("@/test/helpers/offlineQueueMocks")).sentryModule,
);
// jsdom has no <dialog>.showModal(); render modal content inline.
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
// Real liveQuery cannot observe the in-memory store; poll instead.
vi.mock("dexie", async (importOriginal) => {
  const actual = await importOriginal<typeof import("dexie")>();
  return {
    ...actual,
    liveQuery: (querier: () => Promise<unknown>) => ({
      subscribe: ({ next }: { next: (v: unknown) => void }) => {
        let active = true;
        const run = () => {
          querier().then(
            (v) => active && next(v),
            () => undefined,
          );
        };
        run();
        const timer = setInterval(run, 25);
        return {
          unsubscribe: () => {
            active = false;
            clearInterval(timer);
          },
        };
      },
    }),
  };
});

import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  A,
  B,
  PRODUCT,
  SHOP,
  fetchResults,
  legacySale,
  queueRow,
  seedQueue,
  session,
  setupOfflineQueueHarness,
} from "@/test/helpers/offlineQueueHarness";
import { serverData } from "@/test/helpers/recoveryFixtures";
import { classifyLegacyEntry } from "@/lib/sync/legacyOwnership";
import { SyncBadge } from "@/components/shop/SyncBadge";
import { toast } from "sonner";

setupOfflineQueueHarness();

const CONFLICT =
  "Sync conflict: this sale id is already used by another shop or user. The sale was not recorded.";

function renderBadge() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <SyncBadge shopId={SHOP} />
    </QueryClientProvider>,
  );
}

function heldSale() {
  const legacy = legacySale(A); // sale queued by A (staff) in a legacy build
  return { ...legacy, ...classifyLegacyEntry(legacy)! };
}

const syncCalls = () =>
  vi
    .mocked(global.fetch)
    .mock.calls.filter(([u]) => String(u).includes("/api/sync"));

async function openReview() {
  fireEvent.click(
    await screen.findByRole("button", {
      name: "Review 1 held offline operation",
    }),
  );
  fireEvent.click(
    await screen.findByRole("button", { name: "Review & recover" }),
  );
  await screen.findByRole("button", { name: "Approve recovery" });
}

describe("owner-reviewed recovery through the sync badge", () => {
  const asVerifiedOwner = (role: "owner" | "staff" = "owner") => {
    session(B, "owner"); // owner B reviews entries a staff member (A) queued
    serverData({
      role,
      tables: { products: [{ id: PRODUCT, shop_id: SHOP }] },
    });
  };

  it("review, explicit confirmation, approve: sent under the ORIGINAL id as owner B; the original completes and leaves the held list", async () => {
    const held = heldSale();
    await seedQueue(held);
    asVerifiedOwner();
    fetchResults([{ id: held.id, success: true }]);
    renderBadge();

    await openReview();
    const approve = screen.getByRole("button", {
      name: "Approve recovery",
    }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true); // nothing is recorded without confirmation
    fireEvent.click(screen.getByLabelText(/recorded under my name/i));
    await waitFor(() => expect(approve.disabled).toBe(false));
    fireEvent.click(approve);

    // exactly one request, under the original operation id, as owner B
    await waitFor(() => expect(syncCalls()).toHaveLength(1));
    const body = JSON.parse(
      String((syncCalls()[0][1] as RequestInit).body),
    ) as {
      commands: Array<{
        id: string;
        owner_user_id: string;
        recovery?: { legacy_actor_id: string | null };
      }>;
    };
    expect(body.commands).toHaveLength(1);
    expect(body.commands[0]).toMatchObject({
      id: held.id,
      owner_user_id: B,
      recovery: { legacy_actor_id: A }, // the hint, audit information only
    });

    await waitFor(() =>
      expect(queueRow(held.id)?.recovery?.state).toBe("completed"),
    );
    expect(queueRow(`recovery:${held.id}`)).toMatchObject({
      status: "synced",
      user_id: B,
      wire_id: held.id,
    });
    expect(queueRow(held.id)).toMatchObject({
      status: "quarantined", // never turned into a sendable entry
      recovered_by: B,
    });
    // ... and it no longer counts as held
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: /held offline operation/i }),
      ).toBeNull(),
    );
  });

  it("a creator-scoped conflict ends the recovery for good: the entry stays held, shows the final message, and offers no way to try again", async () => {
    const held = heldSale();
    await seedQueue(held);
    asVerifiedOwner();
    fetchResults([{ id: held.id, success: false, error: CONFLICT }]);
    renderBadge();

    await openReview();
    fireEvent.click(screen.getByLabelText(/recorded under my name/i));
    const approve = screen.getByRole("button", { name: "Approve recovery" });
    await waitFor(() =>
      expect((approve as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(approve);

    await waitFor(() =>
      expect(queueRow(held.id)?.recovery?.state).toBe("conflict"),
    );
    expect(queueRow(held.id)?.status).toBe("quarantined");
    expect(queueRow(`recovery:${held.id}`)?.status).toBe("failed");

    // still held: the list shows it as final, with no review / retry control
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Review 1 held offline operation",
      }),
    );
    expect(
      await screen.findByText(/Already recorded by someone else/),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: /review & recover/i }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: /review again/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
    expect(syncCalls()).toHaveLength(1); // never re-sent
  });

  it("a cached owner whom the server reports as staff is refused: nothing is created", async () => {
    const held = heldSale();
    await seedQueue(held);
    asVerifiedOwner("staff"); // cached role owner, server truth staff
    renderBadge();

    await openReview();
    fireEvent.click(screen.getByLabelText(/recorded under my name/i));
    const approve = screen.getByRole("button", { name: "Approve recovery" });
    await waitFor(() =>
      expect((approve as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(approve);

    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(queueRow(`recovery:${held.id}`)).toBeUndefined();
    expect(queueRow(held.id)?.recovery).toBeUndefined();
    expect(syncCalls()).toHaveLength(0);
  });

  it("a held operation whose product is missing on the server cannot be approved, and says why", async () => {
    const held = heldSale();
    await seedQueue(held);
    session(B, "owner");
    serverData({ role: "owner", tables: { products: [] } });
    renderBadge();

    fireEvent.click(
      await screen.findByRole("button", {
        name: "Review 1 held offline operation",
      }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Review & recover" }),
    );
    expect(await screen.findByText(/Not found on the server/)).toBeTruthy();
    fireEvent.click(screen.getByLabelText(/recorded under my name/i));
    expect(
      (
        screen.getByRole("button", {
          name: "Approve recovery",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(queueRow(`recovery:${held.id}`)).toBeUndefined();
  });
});

describe("removing a failed recovery attempt through the Held operations screen", () => {
  function failedPair(state: "conflict" | "blocked") {
    const original = heldSale();
    const key = `recovery:${original.id}`;
    original.recovery = {
      state,
      entry_id: key,
      approved_by: B,
      approved_at: "2026-11-13T09:00:00.000Z",
      approvals: 1,
      error: "reason it failed",
      code: state === "conflict" ? "idempotency_conflict" : "rejected",
    };
    const attempt = {
      id: key,
      shop_id: SHOP,
      command: "RECORD_SALE" as const,
      payload: original.payload,
      status: "failed" as const,
      error: "reason it failed",
      attempts: 1,
      created_at: original.created_at,
      user_id: B,
      wire_id: original.id,
      recovered_from: original.id,
    };
    return { original, attempt, key };
  }

  it("asks first: nothing is removed until the owner confirms, and the original is never touched", async () => {
    const p = failedPair("conflict");
    await seedQueue(p.original, p.attempt);
    session(B, "owner");
    serverData({ role: "owner" });
    renderBadge();
    const originalBefore = JSON.stringify(queueRow(p.original.id));

    fireEvent.click(
      await screen.findByRole("button", {
        name: "Review 1 held offline operation",
      }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Remove failed attempt" }),
    );

    // the confirmation explains it; the attempt is still there
    expect(await screen.findByText(/only the failed attempt/i)).toBeTruthy();
    expect(screen.getByText(/stays on this device, unchanged/i)).toBeTruthy();
    expect(queueRow(p.key)).toBeTruthy();

    // cancel: still there
    fireEvent.click(screen.getByRole("button", { name: "Keep it" }));
    await waitFor(() =>
      expect(screen.queryByText(/only the failed attempt/i)).toBeNull(),
    );
    expect(queueRow(p.key)).toBeTruthy();

    // confirm: only the attempt goes
    fireEvent.click(
      screen.getByRole("button", { name: "Remove failed attempt" }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Remove attempt" }),
    );
    await waitFor(() => expect(queueRow(p.key)).toBeUndefined());
    expect(JSON.stringify(queueRow(p.original.id))).toBe(originalBefore);
    expect(queueRow(p.original.id)).toMatchObject({
      status: "quarantined",
      recovery: { state: "conflict" }, // still final
    });
    // the original is still listed, and still exportable
    expect(
      screen.getByRole("button", { name: "Export all as JSON" }),
    ).toBeTruthy();
    expect(syncCalls()).toHaveLength(0); // nothing was sent
  });
});
