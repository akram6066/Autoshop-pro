/**
 * Owner-only actions on held work: permanent discard of failed entries and
 * the read-only JSON export of quarantined entries (logic + SyncBadge UI).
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
  SHOP,
  SHOP2,
  id,
  session,
  serverMemberships,
  entry,
  legacySale,
  seedQueue,
  queueRow,
  mockGetSession,
  setupOfflineQueueHarness,
} from "@/test/helpers/offlineQueueHarness";
import { useAuthStore } from "@/stores/authStore";
import { classifyLegacyEntry } from "@/lib/sync/legacyOwnership";
import {
  SyncNotAuthorizedError,
  clearFailed,
  discardFailedCommand,
  exportQuarantinedEntries,
  retryFailedCommand,
} from "@/lib/sync/queue";
import { SyncBadge } from "@/components/shop/SyncBadge";
import { toast } from "sonner";

setupOfflineQueueHarness();

// ─── 7. Owner-only discard ────────────────────────────────────────────────────

describe("permanent discard: verified shop owners only", () => {
  it("T23: staff (server role staff) cannot discard, even with a cached owner role", async () => {
    session(A, "owner"); // cached role says owner...
    serverMemberships([{ shop_id: SHOP, role: "staff" }]); // ...server says staff
    const e = entry({ id: id(), user_id: A, status: "failed" });
    await seedQueue(e);
    await expect(discardFailedCommand(SHOP, e.id)).rejects.toBeInstanceOf(
      SyncNotAuthorizedError,
    );
    await expect(clearFailed(SHOP)).rejects.toBeInstanceOf(
      SyncNotAuthorizedError,
    );
    expect(queueRow(e.id)?.status).toBe("failed");
  });

  it("T24/T25: a verified owner may discard another member's failed entry, but not retry it", async () => {
    session(A, "owner");
    serverMemberships([{ shop_id: SHOP, role: "owner" }]);
    const bFailed = entry({
      id: id(),
      user_id: B,
      status: "failed",
      attempts: 2,
    });
    await seedQueue(bFailed);

    await retryFailedCommand(SHOP, bFailed.id);
    expect(queueRow(bFailed.id)).toMatchObject({
      status: "failed",
      attempts: 2,
    });

    expect(await discardFailedCommand(SHOP, bFailed.id)).toEqual({
      discarded: true,
    });
    expect(queueRow(bFailed.id)).toBeUndefined();
  });

  it("T24b: ownership is checked against the ENTRY's shop", async () => {
    session(A, "owner");
    serverMemberships([
      { shop_id: SHOP, role: "owner" },
      { shop_id: SHOP2, role: "staff" },
    ]);
    const e = entry({ id: id(), user_id: B, status: "failed", shop_id: SHOP2 });
    await seedQueue(e);
    // Wrong shop context: nothing happens.
    expect(await discardFailedCommand(SHOP, e.id)).toEqual({
      discarded: false,
    });
    // Correct shop, but caller is only staff there.
    await expect(discardFailedCommand(SHOP2, e.id)).rejects.toBeInstanceOf(
      SyncNotAuthorizedError,
    );
    expect(queueRow(e.id)?.status).toBe("failed");
  });

  it("T24c: offline / unauthenticated -> discard refused", async () => {
    useAuthStore.setState({ user: null, userId: A, role: "owner" });
    mockGetSession.mockResolvedValue({ data: { session: null }, error: null });
    const e = entry({ id: id(), user_id: A, status: "failed" });
    await seedQueue(e);
    await expect(discardFailedCommand(SHOP, e.id)).rejects.toBeInstanceOf(
      SyncNotAuthorizedError,
    );
  });

  function renderBadge() {
    return render(
      <QueryClientProvider client={new QueryClient()}>
        <SyncBadge shopId={SHOP} />
      </QueryClientProvider>,
    );
  }

  it("T23-UI: staff see Retry for their own failure and no Discard controls", async () => {
    session(A, "staff");
    await seedQueue(
      entry({
        id: id(),
        user_id: A,
        status: "failed",
        error: "Insufficient stock",
      }),
    );
    renderBadge();
    fireEvent.click(
      await screen.findByRole("button", { name: /1 failed sync operation/i }),
    );
    expect(
      await screen.findByRole("button", { name: "Retry" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /discard/i })).toBeNull();
  });

  it("T24-UI: owners must confirm before a permanent discard", async () => {
    session(A, "owner");
    serverMemberships([{ shop_id: SHOP, role: "owner" }]);
    const e = entry({
      id: id(),
      user_id: B,
      status: "failed",
      error: "Insufficient stock",
    });
    await seedQueue(e);
    renderBadge();
    fireEvent.click(
      await screen.findByRole("button", { name: /1 failed sync operation/i }),
    );
    expect(
      await screen.findByText("Created by another team member"),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(queueRow(e.id)).toBeDefined(); // nothing yet
    const dialog = await screen.findByRole("dialog", {
      name: /discard this failed operation/i,
    });
    expect(dialog).toHaveTextContent(/cannot be undone/i);
    fireEvent.click(
      screen.getByRole("button", { name: "Yes, discard permanently" }),
    );
    await waitFor(() => expect(queueRow(e.id)).toBeUndefined());
  });
});

// ─── 8. Quarantine export ─────────────────────────────────────────────────────

describe("quarantine export (owners only, read-only)", () => {
  it("T26: verified owner exports held entries without changing them; staff cannot", async () => {
    const legacy = legacySale(A);
    const held = {
      ...legacy,
      ...classifyLegacyEntry(legacy)!,
      payload: { ...legacy.payload, __appliedDeltas: [1] },
    };
    await seedQueue(held);

    session(B, "staff");
    serverMemberships([{ shop_id: SHOP, role: "staff" }]);
    await expect(exportQuarantinedEntries(SHOP)).rejects.toBeInstanceOf(
      SyncNotAuthorizedError,
    );

    session(B, "owner");
    serverMemberships([{ shop_id: SHOP, role: "owner" }]);
    const before = queueRow(held.id);
    const out = await exportQuarantinedEntries(SHOP);
    expect(out).toMatchObject({ shop_id: SHOP, exported_by: B });
    expect(out.entries).toHaveLength(1);
    expect(out.entries[0]).toMatchObject({
      id: held.id,
      quarantine_reason: "legacy_actor_unverified",
      legacy_actor_id: A,
    });
    expect(out.entries[0].payload).not.toHaveProperty("__appliedDeltas");
    expect(queueRow(held.id)).toEqual(before);
  });

  function renderBadge() {
    return render(
      <QueryClientProvider client={new QueryClient()}>
        <SyncBadge shopId={SHOP} />
      </QueryClientProvider>,
    );
  }

  function heldEntry() {
    const legacy = legacySale(A);
    return { ...legacy, ...classifyLegacyEntry(legacy)! };
  }

  it("T26-UI: a verified owner sees 'held · Review', opens Held operations, exports JSON; the entry is untouched and nothing is sent", async () => {
    const held = heldEntry();
    await seedQueue(held);
    const before = queueRow(held.id);
    const blobs: Blob[] = [];
    URL.createObjectURL = vi.fn((b: Blob) => {
      blobs.push(b);
      return "blob:held";
    }) as never;
    URL.revokeObjectURL = vi.fn();
    const downloads: string[] = [];
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(function (this: HTMLAnchorElement) {
        downloads.push(this.download);
      });
    session(B, "owner");
    serverMemberships([{ shop_id: SHOP, role: "owner" }]);

    renderBadge();
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Review 1 held offline operation",
      }),
    );
    // Export lives inside the Held operations screen (read-only, as before).
    fireEvent.click(
      await screen.findByRole("button", { name: "Export all as JSON" }),
    );

    await waitFor(() => expect(blobs).toHaveLength(1));
    expect(downloads).toEqual([
      expect.stringMatching(/^held-operations-.*\.json$/),
    ]);
    click.mockRestore();
    const text = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.readAsText(blobs[0]);
    });
    const exported = JSON.parse(text);
    expect(exported.entries.map((e: { id: string }) => e.id)).toEqual([
      held.id,
    ]);
    expect(queueRow(held.id)).toEqual(before); // still quarantined, unchanged
    // Never synced (the only other fetch is useOnlineStatus' connectivity ping).
    expect(
      vi
        .mocked(global.fetch)
        .mock.calls.filter(([u]) => String(u).includes("/api/sync")),
    ).toEqual([]);
  });

  it("T26-UI-b: staff see no export control", async () => {
    await seedQueue(heldEntry());
    session(A, "staff");
    serverMemberships([{ shop_id: SHOP, role: "staff" }]);
    renderBadge();
    // Wait for the badge to render its (synced) state, then assert absence.
    await screen.findByTitle(/synced with server/i);
    expect(screen.queryByRole("button", { name: /held/i })).toBeNull();
  });

  it("T26-UI-c: a cached owner whom the server reports as staff gets an error and no file", async () => {
    const held = heldEntry();
    await seedQueue(held);
    URL.createObjectURL = vi.fn(() => "blob:x") as never;
    session(B, "owner"); // cached role
    serverMemberships([{ shop_id: SHOP, role: "staff" }]); // server truth
    renderBadge();
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Review 1 held offline operation",
      }),
    );
    // Export lives inside the Held operations screen (read-only, as before).
    fireEvent.click(
      await screen.findByRole("button", { name: "Export all as JSON" }),
    );
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(queueRow(held.id)?.status).toBe("quarantined");
  });
});
