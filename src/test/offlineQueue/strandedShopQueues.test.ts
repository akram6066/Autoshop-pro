/**
 * Stranded queues: pending entries for a shop that is NOT the active shop.
 *
 * Before this change every automatic flush path (30 s interval, service-worker
 * sync, the "online" retry loop, enqueue) only flushed the ACTIVE shop. So a
 * removed member's pending entries for the shop they can no longer select
 * (and, equally, a multi-shop user's entries for a shop they simply are not
 * viewing) never reached /api/sync: they sat pending forever, invisible in
 * the badge, and were not even told "you are no longer a member".
 *
 * Required now:
 *   * the other shops' own pending entries are sent through the SAME
 *     authenticated /api/sync path, so the server's CURRENT membership check
 *     (and the RPCs' own check) is what decides. The client never decides by
 *     itself that an entry may sync, and never marks one synced locally;
 *   * a confirmed non-member gets those entries as VISIBLE failed entries
 *     with the server's message, no retries, and the data is kept intact
 *     (never deleted, never discarded automatically);
 *   * a still-valid member's entries for a non-active shop simply sync;
 *   * a temporary failure (membership lookup 503, 401, network) keeps them
 *     pending without burning attempts;
 *   * other users' entries and quarantined entries are never sent;
 *   * the user can see what is stranded (getOtherShopQueues) and, if
 *     re-admitted, retry it; the server still re-checks membership then.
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
  SHOP2,
  id,
  session,
  entry,
  seedQueue,
  queueRow,
  setupOfflineQueueHarness,
} from "@/test/helpers/offlineQueueHarness";
import {
  countOwnUnsynced,
  flushOtherOwnQueues,
  getOtherShopQueues,
  retryFailed,
} from "@/lib/sync/queue";
import { pruneOldData } from "@/lib/db/instance";

setupOfflineQueueHarness();

const NOT_A_MEMBER = "You are no longer a member of this shop.";

type Reply = { status: number; body?: unknown };

/** /api/sync answers per shop_id in the request body; records every request. */
function serverByShop(replies: Record<string, Reply>) {
  vi.mocked(global.fetch).mockImplementation((async (
    _url: unknown,
    init?: RequestInit,
  ) => {
    const { shop_id, commands } = JSON.parse(String(init?.body)) as {
      shop_id: string;
      commands: Array<{ id: string }>;
    };
    const r = replies[shop_id] ?? { status: 500 };
    if (r.status === 200) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          results: commands.map((c) => ({ id: c.id, success: true })),
        }),
      } as Response;
    }
    return {
      ok: false,
      status: r.status,
      json: async () => r.body ?? {},
    } as Response;
  }) as typeof fetch);
}

const requestedShops = () =>
  vi
    .mocked(global.fetch)
    .mock.calls.map(
      (c) => JSON.parse(String((c[1] as RequestInit).body)).shop_id,
    );

const REMOVED = {
  status: 403,
  body: { error: NOT_A_MEMBER, code: "not_a_member" },
};

async function strandedEntries() {
  session(A); // active shop = SHOP
  const e1 = entry({
    id: id(),
    user_id: A,
    shop_id: SHOP2,
    payload: { sale: { id: "keep-me-1" }, items: [] },
    created_at: "2026-11-13T08:00:00.000Z",
  });
  const e2 = entry({
    id: id(),
    user_id: A,
    shop_id: SHOP2,
    payload: { sale: { id: "keep-me-2" }, items: [] },
    created_at: "2026-11-13T08:01:00.000Z",
  });
  await seedQueue(e1, e2);
  return [e1, e2];
}

describe("a removed member's entries for a non-active shop", () => {
  it("are sent (so the server decides), then failed visibly with the server's message and kept intact", async () => {
    const [e1, e2] = await strandedEntries();
    serverByShop({ [SHOP2]: REMOVED, [SHOP]: { status: 200 } });

    await flushOtherOwnQueues(SHOP);

    expect(requestedShops()).toEqual([SHOP2]); // never the active shop
    for (const e of [e1, e2]) {
      expect(queueRow(e.id)).toMatchObject({
        status: "failed",
        error: NOT_A_MEMBER,
        shop_id: SHOP2,
        user_id: A,
        payload: e.payload, // data preserved, byte for byte
      });
    }
    expect(await countOwnUnsynced()).toBe(2); // still counted: nothing was lost
  });

  it("are never retried automatically afterwards (no endless loop)", async () => {
    await strandedEntries();
    serverByShop({ [SHOP2]: REMOVED });
    for (let i = 0; i < 5; i++) await flushOtherOwnQueues(SHOP);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("are never marked synced or deleted by the client, whatever the local shop list says", async () => {
    const [e1] = await strandedEntries();
    // The device still believes it belongs to SHOP2: the client must not
    // shortcut anything; only the server's answer matters.
    const { useAuthStore } = await import("@/stores/authStore");
    useAuthStore.setState({
      shops: [{ id: SHOP2, name: "Gone", role: "staff" } as never],
    });
    serverByShop({ [SHOP2]: REMOVED });
    await flushOtherOwnQueues(SHOP);
    expect(queueRow(e1.id).status).toBe("failed");
    expect(queueRow(e1.id).status).not.toBe("synced");
  });

  it("survive the 90-day prune and sign-out cleanup (failed work is retained)", async () => {
    const [e1] = await strandedEntries();
    serverByShop({ [SHOP2]: REMOVED });
    await flushOtherOwnQueues(SHOP);
    await pruneOldData();
    expect(queueRow(e1.id)).toMatchObject({ status: "failed", shop_id: SHOP2 });
  });

  it("are listed per shop so the user can SEE them (not hidden behind the active shop badge)", async () => {
    await strandedEntries();
    expect(await getOtherShopQueues(SHOP)).toEqual([
      { shopId: SHOP2, pending: 2, failed: 0, firstError: undefined },
    ]);
    serverByShop({ [SHOP2]: REMOVED });
    await flushOtherOwnQueues(SHOP);
    expect(await getOtherShopQueues(SHOP)).toEqual([
      { shopId: SHOP2, pending: 0, failed: 2, firstError: NOT_A_MEMBER },
    ]);
  });

  it("can be retried once re-admitted: the server's membership check, not the client, lets them through", async () => {
    const [e1, e2] = await strandedEntries();
    serverByShop({ [SHOP2]: REMOVED });
    await flushOtherOwnQueues(SHOP);

    // Retry while STILL removed: reset to pending, refused again, still kept.
    await retryFailed(SHOP2);
    expect(queueRow(e1.id).status).toBe("pending");
    await flushOtherOwnQueues(SHOP);
    expect(queueRow(e1.id)).toMatchObject({
      status: "failed",
      error: NOT_A_MEMBER,
    });

    // Re-admitted: the same retry now succeeds on the server's say-so.
    serverByShop({ [SHOP2]: { status: 200 } });
    await retryFailed(SHOP2);
    await flushOtherOwnQueues(SHOP);
    expect(queueRow(e1.id).status).toBe("synced");
    expect(queueRow(e2.id).status).toBe("synced");
  });
});

describe("a member's entries for a non-active shop", () => {
  it("sync without switching shops", async () => {
    const [e1, e2] = await strandedEntries();
    serverByShop({ [SHOP2]: { status: 200 } });
    await flushOtherOwnQueues(SHOP);
    expect(queueRow(e1.id).status).toBe("synced");
    expect(queueRow(e2.id).status).toBe("synced");
  });

  it.each([
    [
      "membership lookup failed (503)",
      {
        status: 503,
        body: { error: "Could not verify shop membership. Will retry." },
      },
    ],
    ["expired session (401)", { status: 401, body: { error: "Unauthorized" } }],
    [
      "a 403 without the not_a_member code",
      { status: 403, body: { error: "Forbidden" } },
    ],
    ["rate limited (429)", { status: 429, body: {} }],
  ])("stay pending, no attempt counted: %s", async (_l, reply) => {
    const [e1, e2] = await strandedEntries();
    serverByShop({ [SHOP2]: reply });
    await flushOtherOwnQueues(SHOP);
    for (const e of [e1, e2]) {
      expect(queueRow(e.id)).toMatchObject({ status: "pending", attempts: 0 });
    }
  });

  it("stay pending when offline / the network drops", async () => {
    const [e1] = await strandedEntries();
    vi.mocked(global.fetch).mockRejectedValue(new TypeError("Failed to fetch"));
    await flushOtherOwnQueues(SHOP);
    expect(queueRow(e1.id)).toMatchObject({ status: "pending", attempts: 0 });
  });
});

describe("what is never sent", () => {
  it("another user's entries, quarantined entries and the active shop's entries", async () => {
    session(A);
    const mine = entry({ id: id(), user_id: A, shop_id: SHOP2 });
    const others = entry({ id: id(), user_id: B, shop_id: SHOP2 });
    const legacy = entry({ id: id(), user_id: null, shop_id: SHOP2 });
    const quarantined = entry({
      id: id(),
      user_id: A,
      shop_id: SHOP2,
      status: "quarantined",
      quarantine_reason: "legacy_owner_unknown",
      quarantined_from: "pending",
    });
    const activeShop = entry({ id: id(), user_id: A, shop_id: SHOP });
    await seedQueue(mine, others, legacy, quarantined, activeShop);
    serverByShop({ [SHOP2]: { status: 200 }, [SHOP]: { status: 200 } });

    await flushOtherOwnQueues(SHOP);

    expect(queueRow(mine.id).status).toBe("synced");
    expect(queueRow(others.id).status).toBe("pending");
    expect(queueRow(legacy.id).status).toBe("pending");
    expect(queueRow(quarantined.id).status).toBe("quarantined");
    expect(queueRow(activeShop.id).status).toBe("pending");
    const sent = vi
      .mocked(global.fetch)
      .mock.calls.flatMap(
        (c) => JSON.parse(String((c[1] as RequestInit).body)).commands,
      )
      .map((c: { id: string }) => c.id);
    expect(sent).toEqual([mine.id]);
  });

  it("nothing at all without a live, Auth-server-validated session", async () => {
    await strandedEntries();
    session(null);
    serverByShop({ [SHOP2]: { status: 200 } });
    await flushOtherOwnQueues(SHOP);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("nothing for shops when the signed-in user is a different account than the entries' owner", async () => {
    await strandedEntries(); // owned by A
    session(B);
    serverByShop({ [SHOP2]: { status: 200 } });
    await flushOtherOwnQueues(SHOP);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
