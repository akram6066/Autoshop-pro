/**
 * Sync queue tests.
 *
 * We mock IndexedDB (Dexie) and fetch to test the queue logic
 * in isolation, without real network or storage calls.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

// ─── Mocks ────────────────────────────────────────────────────────────────────

// Mock the db instance
vi.mock("@/lib/db/instance", () => ({
  getDb: vi.fn(),
}));

// Mock the supabase client (no longer used in flushQueue but kept for other tests)
vi.mock("@/lib/supabase/client", () => ({
  createClient: vi.fn(),
}));

// Mock fetch globally
global.fetch = vi.fn();

import { getDb } from "@/lib/db/instance";
import { setSessionUserId } from "@/lib/sync/ownership";

// Queue entries are owned: fixtures belong to the signed-in test user.
const USER = "00000000-0000-4000-8000-0000000000aa";
beforeEach(() => {
  setSessionUserId(USER);
});

// ─── getQueueCounts ───────────────────────────────────────────────────────────

describe("getQueueCounts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns zero counts when queue is empty", async () => {
    const mockDb = {
      sync_queue: {
        toArray: vi.fn().mockResolvedValue([]),
      },
    };
    vi.mocked(getDb).mockReturnValue(mockDb as never);

    const { getQueueCounts } = await import("@/lib/sync/queue");
    const counts = await getQueueCounts("shop-1");

    expect(counts.pending).toBe(0);
    expect(counts.failed).toBe(0);
  });

  it("returns correct counts with pending and failed items", async () => {
    const mockDb = {
      sync_queue: {
        toArray: vi.fn().mockResolvedValue([
          { shop_id: "shop-1", status: "pending", user_id: USER },
          { shop_id: "shop-1", status: "pending", user_id: USER },
          { shop_id: "shop-1", status: "pending", user_id: USER },
          { shop_id: "shop-1", status: "failed", user_id: USER },
        ]),
      },
    };
    vi.mocked(getDb).mockReturnValue(mockDb as never);

    const { getQueueCounts } = await import("@/lib/sync/queue");
    const counts = await getQueueCounts("shop-1");

    expect(counts.pending).toBe(3);
    expect(counts.failed).toBe(1);
  });
});

// ─── retryFailed ─────────────────────────────────────────────────────────────

describe("retryFailed", () => {
  it("resets failed items to pending with 0 attempts", async () => {
    const mockUpdate = vi.fn().mockResolvedValue(undefined);
    const failedItems = [
      { id: "a", attempts: 5, status: "failed", user_id: USER },
      { id: "b", attempts: 5, status: "failed", user_id: USER },
    ];

    const mockDb = {
      sync_queue: {
        where: vi.fn().mockReturnValue({
          equals: vi.fn().mockReturnValue({
            toArray: vi.fn().mockResolvedValue(failedItems),
          }),
        }),
        update: mockUpdate,
      },
    };
    vi.mocked(getDb).mockReturnValue(mockDb as never);

    const { retryFailed } = await import("@/lib/sync/queue");
    await retryFailed("shop-1");

    expect(mockUpdate).toHaveBeenCalledTimes(2);
    expect(mockUpdate).toHaveBeenCalledWith("a", {
      status: "pending",
      attempts: 0,
      error: null,
    });
  });
});

// ─── flushQueue ──────────────────────────────────────────────────────────────

describe("flushQueue", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("does not run two flushes simultaneously", async () => {
    // Set up a slow flush
    let flushCount = 0;
    const mockDb = {
      sync_queue: {
        where: vi.fn().mockReturnValue({
          equals: vi.fn().mockReturnValue({
            toArray: vi.fn().mockResolvedValue([]),
            sortBy: vi.fn().mockImplementation(async () => {
              flushCount++;
              await new Promise((r) => setTimeout(r, 50));
              return [];
            }),
          }),
        }),
      },
    };
    vi.mocked(getDb).mockReturnValue(mockDb as never);

    const { flushQueue } = await import("@/lib/sync/queue");

    // Call twice simultaneously
    await Promise.all([flushQueue("shop-1"), flushQueue("shop-1")]);

    // Only one actual flush should have run (second call sees _flushing=true)
    expect(flushCount).toBe(1);
  });

  it("processes chunks and updates status correctly", async () => {
    const mockUpdate = vi.fn().mockResolvedValue(undefined);
    const pendingItems = [
      {
        id: "1",
        command: "RECORD_SALE",
        payload: {},
        attempts: 0,
        created_at: "2026-01-01",
        user_id: USER,
      },
      {
        id: "2",
        command: "RECORD_SALE",
        payload: {},
        attempts: 0,
        created_at: "2026-01-01",
        user_id: USER,
      },
    ];

    const mockDb = {
      // Dexie runs the callback inside one transaction; here it just runs it
      transaction: async (
        _mode: string,
        _tables: unknown,
        fn: () => Promise<unknown>,
      ) => fn(),
      sync_queue: {
        where: vi.fn().mockReturnValue({
          equals: vi.fn().mockReturnValue({
            toArray: vi.fn().mockResolvedValue([]),
            sortBy: vi.fn().mockResolvedValue(pendingItems),
          }),
        }),
        get: vi.fn(async (id: string) => pendingItems.find((p) => p.id === id)),
        update: mockUpdate,
      },
    };
    vi.mocked(getDb).mockReturnValue(mockDb as never);

    vi.mocked(global.fetch).mockResolvedValue({
      ok: true,
      json: async () => ({
        results: [
          { id: "1", success: true },
          { id: "2", success: false, error: "Failed" },
        ],
      }),
    } as Response);

    const { flushQueue } = await import("@/lib/sync/queue");
    await flushQueue("shop-1");

    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(mockUpdate).toHaveBeenCalledTimes(2);

    // Check successful update
    expect(mockUpdate).toHaveBeenCalledWith("1", {
      status: "synced",
      error: null,
    });

    // Check failed update (increments attempts, stays pending if < MAX)
    expect(mockUpdate).toHaveBeenCalledWith(
      "2",
      expect.objectContaining({
        status: "pending",
        error: "Failed",
        attempts: 1,
      }),
    );
  });
});
