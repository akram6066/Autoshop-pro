/**
 * Syncing around sign-out: prepareSignOut(), and a sign-out that races an
 * in-flight /api/sync request (lost or late responses, replays).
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
  PRODUCT,
  CUSTOMER,
  id,
  db,
  session,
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
import { setSessionUserId } from "@/lib/sync/ownership";
import { flushQueue } from "@/lib/sync/queue";
import { prepareSignOut, unsyncedWarning } from "@/lib/auth/safeSignOut";

setupOfflineQueueHarness();

// ─── 6. Sign-out preparation ──────────────────────────────────────────────────

describe("prepareSignOut", () => {
  it("T20: online -> syncs the user's entries in EVERY shop, then reports what is left", async () => {
    session(A);
    const s1 = entry({ id: id(), user_id: A, shop_id: SHOP });
    const s2 = entry({ id: id(), user_id: A, shop_id: SHOP2 });
    const other = entry({ id: id(), user_id: B, shop_id: SHOP });
    await seedQueue(s1, s2, other);
    vi.mocked(global.fetch).mockImplementation(async (_u, init) => {
      const cmds = JSON.parse(String((init as RequestInit).body))
        .commands as Array<{ id: string }>;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          results: cmds.map((c) => ({
            id: c.id,
            success: c.id !== s2.id,
            error: c.id === s2.id ? "Insufficient stock" : undefined,
          })),
        }),
      } as Response;
    });

    const r = await prepareSignOut(true);

    expect(vi.mocked(global.fetch).mock.calls).toHaveLength(2);
    expect(r).toEqual({ online: true, remaining: 1 }); // s2 failed; B's entry not counted
    expect(unsyncedWarning(r)).toMatch(/1 operation has not synced/);
  });

  it("T21: nothing left -> remaining 0", async () => {
    session(A);
    expect(await prepareSignOut(true)).toEqual({ online: true, remaining: 0 });
  });

  it("T22: offline -> no sync attempt, offline warning, nothing deleted", async () => {
    session(A);
    const e = entry({ id: id(), user_id: A });
    await seedQueue(e);
    const r = await prepareSignOut(false);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(r).toEqual({ online: false, remaining: 1 });
    expect(unsyncedWarning(r)).toMatch(/You are offline/);
    expect(queueRow(e.id)).toBeDefined();
  });
});

// ─── 9. Sign-out racing an in-flight sync request ─────────────────────────────

describe("sign-out while a sync request is in flight", () => {
  /** What the (shop) layout SIGNED_OUT handler does to local state. */
  async function signOutLikeLayout() {
    setSessionUserId(null);
    mockGetSession.mockResolvedValue({ data: { session: null }, error: null });
    useAuthStore.setState({ user: null, role: null });
    await clearLocalDataPreservingQueue();
  }

  /** One entry per money/stock command that must never apply twice. */
  function replayCandidates() {
    const at = (h: number) => `2026-11-12T0${h}:00:00.000Z`;
    const saleId = id();
    const transferId = id();
    return [
      entry({
        id: id(),
        user_id: A,
        command: "RECORD_SALE",
        created_at: at(1),
        payload: {
          sale: { id: saleId, shop_id: SHOP, user_id: A },
          items: [{ id: id(), sale_id: saleId, product_id: PRODUCT }],
        },
      }),
      entry({
        id: id(),
        user_id: A,
        command: "RECORD_CUSTOMER_PAYMENT",
        created_at: at(2),
        payload: {
          payment: { id: id(), shop_id: SHOP, customer_id: CUSTOMER },
        },
      }),
      entry({
        id: id(),
        user_id: A,
        command: "PROCESS_CUSTOMER_RETURN",
        created_at: at(3),
        // Real shape (useCustomers.ts): nested, deduplicated by return.id.
        payload: { return: { id: id(), shop_id: SHOP } },
      }),
      entry({
        id: id(),
        user_id: A,
        command: "TRANSFER_STOCK",
        created_at: at(4),
        payload: { transfer: { transferId, sourceProductId: PRODUCT } },
      }),
    ];
  }

  it("T27: response LOST after sign-out -> held (attempts 0), never sent for another user, replayed by its creator with identical ids/idempotency keys", async () => {
    session(A);
    const entries = replayCandidates();
    await seedQueue(...entries);

    let lose!: (e: unknown) => void;
    vi.mocked(global.fetch).mockReturnValueOnce(
      new Promise<Response>((_, reject) => (lose = reject)),
    );
    const flushing = flushQueue(SHOP);
    await vi.waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(1));

    // The server may already have committed these. A signs out mid-request…
    await signOutLikeLayout();
    // …and the response never arrives.
    lose(new TypeError("Failed to fetch"));
    await flushing;

    for (const e of entries) {
      expect(queueRow(e.id)).toMatchObject({
        status: "pending",
        attempts: 0,
        user_id: A,
      });
    }

    // B signs in on the same device: A's entries are not sent.
    session(B);
    fetchResults([]);
    await flushQueue(SHOP);
    expect(global.fetch).toHaveBeenCalledTimes(1);

    // A signs back in: every entry is re-sent exactly once, byte-identical,
    // so the server's id / idempotency_key checks make the replay a no-op.
    session(A);
    fetchResults(entries.map((e) => ({ id: e.id, success: true })));
    await flushQueue(SHOP);
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(sentCommands(1)).toEqual(sentCommands(0));
    const replay = sentCommands(1) as unknown as Array<{
      id: string;
      owner_user_id: string;
      payload: Record<string, Record<string, unknown> & { id?: string }>;
    }>;
    expect(replay.map((c) => c.owner_user_id)).toEqual([A, A, A, A]);
    expect(replay.map((c) => c.payload.idempotency_key)).toEqual(
      entries.map((e) => e.id),
    );
    expect(replay[0].payload.sale).toMatchObject({
      id: (entries[0].payload.sale as { id: string }).id,
      idempotency_key: entries[0].id,
    });
    expect(replay[1].payload.payment.id).toBe(
      (entries[1].payload.payment as { id: string }).id,
    );
    expect(replay[2].payload.return).toEqual(entries[2].payload.return);
    expect(replay[3].payload.transfer.transferId).toBe(
      (entries[3].payload.transfer as { transferId: string }).transferId,
    );
    for (const e of entries) expect(queueRow(e.id)?.status).toBe("synced");

    // Nothing left to send.
    await flushQueue(SHOP);
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it("T28: response ARRIVES after sign-out and after another user signed in -> marked synced, never re-sent by anyone", async () => {
    session(A);
    const entries = replayCandidates();
    await seedQueue(...entries);

    let deliver!: (r: Response) => void;
    vi.mocked(global.fetch).mockReturnValueOnce(
      new Promise<Response>((r) => (deliver = r)),
    );
    const flushing = flushQueue(SHOP);
    await vi.waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(1));

    await signOutLikeLayout();
    session(B);
    deliver({
      ok: true,
      status: 200,
      json: async () => ({
        results: entries.map((e) => ({ id: e.id, success: true })),
      }),
    } as Response);
    await flushing;

    for (const e of entries) expect(queueRow(e.id)?.status).toBe("synced");
    fetchResults([]);
    await flushQueue(SHOP); // B
    session(A);
    await flushQueue(SHOP); // A
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  // Two requests for the same entry overlap (other tab, or a second flush
  // after the 10 s lock expiry). The server applies it once; the loser gets a
  // 23505 duplicate-key error (proven on real PostgreSQL, see report). The
  // loser's late result must not un-sync the entry or burn an attempt.
  it.each([
    [
      "duplicate-key rejection (concurrent loser)",
      (settle: { ok: (r: Response) => void; ko: (e: unknown) => void }) =>
        settle.ok({
          ok: true,
          status: 200,
          json: async () => ({
            results: [
              {
                id: "SELF",
                success: false,
                error:
                  "A product or record with this SKU or Name already exists in your inventory.",
              },
            ],
          }),
        } as Response),
    ],
    [
      "network loss",
      (settle: { ok: (r: Response) => void; ko: (e: unknown) => void }) =>
        settle.ko(new TypeError("Failed to fetch")),
    ],
    [
      "HTTP 503",
      (settle: { ok: (r: Response) => void; ko: (e: unknown) => void }) =>
        settle.ok({
          ok: false,
          status: 503,
          json: async () => ({}),
        } as Response),
    ],
  ])(
    "T32: a late %s from an overlapping request never un-syncs an entry another request already synced",
    async (_l, finish) => {
      session(A);
      const e = entry({
        id: id(),
        user_id: A,
        payload: { sale: { id: id() }, items: [] },
      });
      await seedQueue(e);
      const settle = {} as {
        ok: (r: Response) => void;
        ko: (e: unknown) => void;
      };
      vi.mocked(global.fetch).mockReturnValueOnce(
        new Promise<Response>((ok, ko) => Object.assign(settle, { ok, ko })),
      );
      const flushing = flushQueue(SHOP);
      await vi.waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(1));

      // The overlapping request (e.g. another tab) wins and records success.
      await db.sync_queue.update(e.id, {
        status: "synced",
        error: null,
      } as never);

      const original = settle.ok;
      settle.ok = (r) =>
        original(
          r.ok
            ? ({
                ...r,
                json: async () => {
                  const body = (await r.json()) as {
                    results: Array<{ id: string }>;
                  };
                  return {
                    results: body.results.map((x) => ({ ...x, id: e.id })),
                  };
                },
              } as Response)
            : r,
        );
      finish(settle);
      await flushing;

      expect(queueRow(e.id)).toMatchObject({ status: "synced", attempts: 0 });
    },
  );
});
