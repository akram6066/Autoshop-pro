/**
 * Client side of authorization failures (Phase 1b):
 *
 *   * /api/sync 403 { code: "not_a_member" }  -> every remaining entry of the
 *     shop becomes a VISIBLE failed entry and is never re-sent automatically;
 *   * any other 401 / 403 / 429 / 5xx         -> temporary (pending, no
 *     attempt counted), exactly as before;
 *   * a per-command { code: "not_authorized" } -> failed at once, with the
 *     server's accurate message;
 *   * a per-command transient result            -> pending, no attempt.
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
  SHOP,
  id,
  session,
  entry,
  seedQueue,
  queueRow,
  fetchResults,
  setupOfflineQueueHarness,
} from "@/test/helpers/offlineQueueHarness";
import { flushQueue, getQueueCounts } from "@/lib/sync/queue";
import { scheduleRetry } from "@/lib/sync/retry";

setupOfflineQueueHarness();

const NOT_A_MEMBER = "You are no longer a member of this shop.";
const respond = (status: number, body: unknown) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }) as Response;

async function twoPendingEntries() {
  session(A);
  const e1 = entry({
    id: id(),
    user_id: A,
    created_at: "2026-11-13T08:00:00.000Z",
  });
  const e2 = entry({
    id: id(),
    user_id: A,
    created_at: "2026-11-13T08:01:00.000Z",
  });
  await seedQueue(e1, e2);
  return [e1, e2];
}

describe("membership revoked: 403 not_a_member", () => {
  it("fails every remaining entry visibly with the server's message, and never re-sends them", async () => {
    const [e1, e2] = await twoPendingEntries();
    vi.mocked(global.fetch).mockResolvedValue(
      respond(403, { error: NOT_A_MEMBER, code: "not_a_member" }),
    );

    await flushQueue(SHOP);
    for (const e of [e1, e2]) {
      expect(queueRow(e.id)).toMatchObject({
        status: "failed",
        attempts: 1,
        error: NOT_A_MEMBER,
      });
    }
    expect(await getQueueCounts(SHOP)).toMatchObject({
      pending: 0,
      failed: 2,
      firstError: NOT_A_MEMBER,
    });

    for (let i = 0; i < 5; i++) await flushQueue(SHOP);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("stops the retry loop: one request in 60 s instead of one every 5 s", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    try {
      await twoPendingEntries();
      vi.mocked(global.fetch).mockResolvedValue(
        respond(403, { error: NOT_A_MEMBER, code: "not_a_member" }),
      );
      const stop = scheduleRetry(SHOP);
      await vi.advanceTimersByTimeAsync(60_000);
      stop();
      expect(global.fetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back to a clear message when the body has the code but no text", async () => {
    const [e1] = await twoPendingEntries();
    vi.mocked(global.fetch).mockResolvedValue(
      respond(403, { code: "not_a_member" }),
    );
    await flushQueue(SHOP);
    expect(queueRow(e1.id)).toMatchObject({
      status: "failed",
      error: NOT_A_MEMBER,
    });
  });
});

describe("recoverable failures stay temporary (pending, attempts 0)", () => {
  it.each([
    ["401 (expired session)", 401, { error: "Unauthorized" }],
    ["403 without a code", 403, { error: "Forbidden" }],
    ["403 with another code", 403, { code: "rate_limited" }],
    ["403 with a non-JSON body", 403, Symbol("not json")],
    ["429", 429, { error: "Too many requests" }],
    [
      "503 (membership lookup failed)",
      503,
      { error: "Could not verify shop membership. Will retry." },
    ],
  ])("%s", async (_l, status, body) => {
    const [e1, e2] = await twoPendingEntries();
    vi.mocked(global.fetch).mockResolvedValue(
      typeof body === "symbol"
        ? ({
            ok: false,
            status,
            json: async () => {
              throw new SyntaxError("Unexpected token");
            },
          } as unknown as Response)
        : respond(status, body),
    );
    for (let i = 0; i < 3; i++) await flushQueue(SHOP);
    for (const e of [e1, e2]) {
      expect(queueRow(e.id)).toMatchObject({ status: "pending", attempts: 0 });
    }
    expect(global.fetch).toHaveBeenCalledTimes(3);
  });
});

describe("per-command results", () => {
  it("code not_authorized -> failed at once with the server's accurate message, never re-sent", async () => {
    session(A);
    const e = entry({ id: id(), user_id: A });
    await seedQueue(e);
    fetchResults([
      {
        id: e.id,
        success: false,
        code: "not_authorized",
        error: "Only owners can delete products",
      },
    ]);
    await flushQueue(SHOP);
    expect(queueRow(e.id)).toMatchObject({
      status: "failed",
      attempts: 1,
      error: "Only owners can delete products",
    });
    await flushQueue(SHOP);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("a transient 'session expired' result -> pending, no attempt counted", async () => {
    session(A);
    const e = entry({ id: id(), user_id: A });
    await seedQueue(e);
    for (let i = 0; i < 3; i++) {
      fetchResults([
        {
          id: e.id,
          success: false,
          transient: true,
          error:
            "Your session expired. This will sync after you sign in again.",
        },
      ]);
      await flushQueue(SHOP);
    }
    expect(queueRow(e.id)).toMatchObject({ status: "pending", attempts: 0 });
  });
});
