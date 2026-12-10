/**
 * Several accounts on one device, and failures that are not the commands'
 * fault (auth, network, server outage) never exhausting retries.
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

import { describe, expect, it, vi } from "vitest";
import {
  A,
  B,
  SHOP,
  id,
  session,
  serverMemberships,
  fetchResults,
  sentCommands,
  entry,
  seedQueue,
  queueRow,
  mockGetSession,
  setupOfflineQueueHarness,
} from "@/test/helpers/offlineQueueHarness";
import { clearLocalDataPreservingQueue } from "@/lib/db/instance";
import { useAuthStore } from "@/stores/authStore";
import {
  SyncNotAuthorizedError,
  discardFailedCommand,
  flushQueue,
  getQueueCounts,
  retryFailed,
  retryFailedCommand,
} from "@/lib/sync/queue";

setupOfflineQueueHarness();

// ─── 4. Account switching ─────────────────────────────────────────────────────

describe("account switching on one device", () => {
  it("T12: user B never syncs, counts, retries or discards user A's entries", async () => {
    const aPending = entry({
      id: id(),
      user_id: A,
      created_at: "2026-11-12T08:00:00Z",
    });
    const aFailed = entry({
      id: id(),
      user_id: A,
      status: "failed",
      attempts: 1,
      created_at: "2026-11-12T08:01:00Z",
    });
    const bPending = entry({
      id: id(),
      user_id: B,
      created_at: "2026-11-12T08:02:00Z",
    });
    await seedQueue(aPending, aFailed, bPending);
    await clearLocalDataPreservingQueue(); // A signed out

    session(B, "staff");
    serverMemberships([{ shop_id: SHOP, role: "staff" }]);
    fetchResults([{ id: bPending.id, success: true }]);
    await flushQueue(SHOP);

    expect(sentCommands().map((c) => c.id)).toEqual([bPending.id]);
    expect(sentCommands()[0].owner_user_id).toBe(B);
    expect(await getQueueCounts(SHOP)).toMatchObject({ pending: 0, failed: 0 });

    await retryFailedCommand(SHOP, aFailed.id);
    await retryFailed(SHOP);
    expect(queueRow(aFailed.id)).toMatchObject({
      status: "failed",
      attempts: 1,
    });
    await expect(discardFailedCommand(SHOP, aFailed.id)).rejects.toBeInstanceOf(
      SyncNotAuthorizedError,
    );
    expect(queueRow(aPending.id)?.status).toBe("pending");
  });

  it("T13: when A signs back in, A's held entries sync in creation order", async () => {
    const first = entry({
      id: id(),
      user_id: A,
      created_at: "2026-11-12T08:00:00Z",
    });
    const second = entry({
      id: id(),
      user_id: A,
      created_at: "2026-11-12T09:00:00Z",
    });
    await seedQueue(second, first);
    session(A);
    fetchResults([
      { id: first.id, success: true },
      { id: second.id, success: true },
    ]);
    await flushQueue(SHOP);
    expect(sentCommands().map((c) => c.id)).toEqual([first.id, second.id]);
  });

  it("T13b: no authenticated session -> nothing is synced even with a persisted id", async () => {
    await seedQueue(entry({ id: id(), user_id: A }));
    mockGetSession.mockResolvedValue({ data: { session: null }, error: null });
    useAuthStore.setState({ user: null, userId: A });
    await flushQueue(SHOP);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

// ─── 5. Infrastructure failures never exhaust retries ─────────────────────────

describe("infrastructure / auth failures keep entries pending", () => {
  it.each([401, 403, 408, 429, 500, 502, 503])(
    "T16: HTTP %s ten times -> pending, attempts 0",
    async (status) => {
      session(A);
      const e = entry({ id: id(), user_id: A });
      await seedQueue(e);
      vi.mocked(global.fetch).mockResolvedValue({
        ok: false,
        status,
        json: async () => ({}),
      } as Response);
      for (let i = 0; i < 10; i++) await flushQueue(SHOP);
      expect(queueRow(e.id)).toMatchObject({ status: "pending", attempts: 0 });
    },
  );

  it("T16b: network failure ten times -> pending, attempts 0", async () => {
    session(A);
    const e = entry({ id: id(), user_id: A });
    await seedQueue(e);
    vi.mocked(global.fetch).mockRejectedValue(new TypeError("Failed to fetch"));
    for (let i = 0; i < 10; i++) await flushQueue(SHOP);
    expect(queueRow(e.id)).toMatchObject({ status: "pending", attempts: 0 });
  });

  it.each([
    [{ success: false, error: "Something went wrong", transient: true }],
    [{ success: false, error: "RPC timeout" }],
    [{ success: false, error: "x", code: "owner_mismatch" }],
  ])(
    "T17: per-command infrastructure error %j -> pending, attempts 0",
    async (result) => {
      session(A);
      const e = entry({ id: id(), user_id: A });
      await seedQueue(e);
      for (let i = 0; i < 10; i++) {
        fetchResults([{ id: e.id, ...result }]);
        await flushQueue(SHOP);
      }
      expect(queueRow(e.id)).toMatchObject({ status: "pending", attempts: 0 });
    },
  );

  it("T18: a business rejection still fails immediately and is kept", async () => {
    session(A);
    const e = entry({ id: id(), user_id: A });
    await seedQueue(e);
    fetchResults([
      { id: e.id, success: false, error: "Insufficient stock (available: 0)" },
    ]);
    await flushQueue(SHOP);
    expect(queueRow(e.id)).toMatchObject({ status: "failed", attempts: 1 });
  });

  it("T19: whole-batch HTTP 400 keeps today's behaviour (attempt counted)", async () => {
    session(A);
    const e = entry({ id: id(), user_id: A });
    await seedQueue(e);
    vi.mocked(global.fetch).mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({}),
    } as Response);
    await flushQueue(SHOP);
    expect(queueRow(e.id)).toMatchObject({ status: "pending", attempts: 1 });
  });
});
