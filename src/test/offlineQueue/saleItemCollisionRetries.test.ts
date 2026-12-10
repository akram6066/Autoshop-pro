/**
 * What the client does when record_sale reports that a sale item id is already
 * used by another sale (sale_items.id is a GLOBAL primary key; the database
 * side is tests/db/saleItemIdConflict.db.test.ts).
 *
 * record_sale raises "Sync conflict: this sale item id is already used by
 * another sale. The sale was not recorded." (SQLSTATE 23505, DETAIL
 * 'sync_conflict'). The route passes that message through, and the queue
 * treats it as a PERMANENT conflict:
 *   * it is not transient and isDeterministicBusinessError() matches it, so the
 *     entry is marked FAILED on the FIRST attempt (no blind retries);
 *   * it is never marked synced, the payload is kept intact, and a failed
 *     entry is not retried automatically;
 *   * it does not hold up the entries queued after it.
 * A RAW unique violation (no marker) keeps its old, retried handling: see the
 * last describe block.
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
vi.mock("@/lib/api/logger", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
  logRequest: vi.fn(),
}));

import { describe, expect, it, vi } from "vitest";
import {
  A,
  SHOP,
  id,
  session,
  entry,
  seedQueue,
  queueRow,
  setupOfflineQueueHarness,
} from "@/test/helpers/offlineQueueHarness";
import { flushQueue } from "@/lib/sync/queue";
import { runSyncCommand } from "@/app/api/sync/_lib/runSyncCommand";
import { isDeterministicBusinessError } from "@/lib/sync/syncProtocol";

setupOfflineQueueHarness();

const CONFLICT = {
  code: "23505",
  message:
    "Sync conflict: this sale item id is already used by another sale. The sale was not recorded.",
  details: "sync_conflict",
};
const SHOWN = CONFLICT.message;
const RAW = {
  code: "23505",
  message: 'duplicate key value violates unique constraint "sale_items_pkey"',
  details: "Key (id)=(…) already exists.",
};
const RAW_SHOWN = "This already exists. Please use a different name or SKU.";

describe("route: RECORD_SALE answered with the sale item id conflict", () => {
  const supabase = {
    rpc: vi.fn().mockResolvedValue({ data: null, error: CONFLICT }),
    from: vi.fn(),
  } as never;
  const run = () =>
    runSyncCommand(
      {
        id: "22222222-2222-4222-8222-222222222222",
        owner_user_id: A,
        command: "RECORD_SALE",
        payload: { sale: { id: "s" }, items: [] },
        created_at: "2026-11-13T08:00:00.000Z",
      },
      { user: { id: A } as never, supabase, shopId: SHOP },
    );

  it("passes the stable conflict message through: not transient, and classified as permanent", async () => {
    const r = await run();
    expect(r).toEqual({
      id: "22222222-2222-4222-8222-222222222222",
      success: false,
      error: SHOWN,
    });
    expect(r.transient).toBeUndefined();
    expect(isDeterministicBusinessError(r.error)).toBe(true);
    // no constraint / table name reaches the client
    expect(r.error).not.toMatch(/sale_items_pkey|duplicate key|unique/i);
  });

  it("a recovery command gets the terminal idempotency_conflict code", async () => {
    const r = await runSyncCommand(
      {
        id: "33333333-3333-4333-8333-333333333333",
        owner_user_id: A,
        command: "RECORD_SALE",
        payload: { sale: { id: "s" }, items: [] },
        created_at: "2026-11-13T08:00:00.000Z",
      },
      {
        user: { id: A } as never,
        supabase,
        shopId: SHOP,
        structuredErrors: true,
      },
    );
    expect(r).toMatchObject({ success: false, code: "idempotency_conflict" });
  });
});

describe("queue: that failure", () => {
  const fail = () =>
    vi.mocked(global.fetch).mockImplementation((async (
      _u: unknown,
      init?: RequestInit,
    ) => {
      const { commands } = JSON.parse(String(init?.body)) as {
        commands: Array<{ id: string }>;
      };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          results: commands.map((c) => ({
            id: c.id,
            success: false,
            error: SHOWN,
          })),
        }),
      } as Response;
    }) as typeof fetch);

  it("is FAILED on the FIRST attempt: never synced, payload intact, no retries", async () => {
    session(A);
    const e = entry({
      id: id(),
      user_id: A,
      payload: { sale: { id: "keep-me" }, items: [{ id: "item-1" }] },
    });
    await seedQueue(e);
    fail();

    await flushQueue(SHOP);
    expect(queueRow(e.id)).toMatchObject({
      status: "failed",
      attempts: 1,
      error: SHOWN,
      payload: e.payload,
    });

    const calls = vi.mocked(global.fetch).mock.calls.length;
    for (let i = 0; i < 3; i++) await flushQueue(SHOP);
    expect(vi.mocked(global.fetch).mock.calls.length).toBe(calls); // no more tries
    expect(queueRow(e.id).status).not.toBe("synced");
  });

  it("does not hold up the entries queued after it", async () => {
    session(A);
    const bad = entry({
      id: id(),
      user_id: A,
      created_at: "2026-11-13T08:00:00.000Z",
    });
    const good = entry({
      id: id(),
      user_id: A,
      command: "RECORD_CUSTOMER_PAYMENT",
      created_at: "2026-11-13T08:01:00.000Z",
    });
    await seedQueue(bad, good);
    vi.mocked(global.fetch).mockImplementation((async (
      _u: unknown,
      init?: RequestInit,
    ) => {
      const { commands } = JSON.parse(String(init?.body)) as {
        commands: Array<{ id: string }>;
      };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          results: commands.map((c) =>
            c.id === bad.id
              ? { id: c.id, success: false, error: SHOWN }
              : { id: c.id, success: true },
          ),
        }),
      } as Response;
    }) as typeof fetch);
    await flushQueue(SHOP);
    expect(queueRow(good.id).status).toBe("synced");
    expect(queueRow(bad.id).status).toBe("failed");
  });
});

describe("contrast: a RAW unique violation (no sync_conflict marker) is still not permanent", () => {
  const supabase = {
    rpc: vi.fn().mockResolvedValue({ data: null, error: RAW }),
    from: vi.fn(),
  } as never;

  it("keeps the generic wording and is not classified as a conflict", async () => {
    const r = await runSyncCommand(
      {
        id: "44444444-4444-4444-8444-444444444444",
        owner_user_id: A,
        command: "RECORD_SALE",
        payload: { sale: { id: "s" }, items: [] },
        created_at: "2026-11-13T08:00:00.000Z",
      },
      { user: { id: A } as never, supabase, shopId: SHOP },
    );
    expect(r).toEqual({
      id: "44444444-4444-4444-8444-444444444444",
      success: false,
      error: RAW_SHOWN,
    });
    expect(isDeterministicBusinessError(r.error)).toBe(false);
  });
});
