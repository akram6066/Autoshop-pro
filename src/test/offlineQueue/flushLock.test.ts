/**
 * The flush lock: no overlapping replay from this tab, and the advisory
 * cross-tab lock (FLUSH_START / FLUSH_END / heartbeat / expiry).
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
  fetchResults,
  entry,
  seedQueue,
  queueRow,
  setupOfflineQueueHarness,
} from "@/test/helpers/offlineQueueHarness";
import {
  closeChannel,
  flushQueue,
  isFlushInProgress,
  listenForCrossTabSync,
} from "@/lib/sync/queue";

setupOfflineQueueHarness();

// ─── 7. Flush lock: no overlapping replay from this tab ───────────────────────
//
// The in-tab lock is held for the whole flush (no timer can release it) and
// a FLUSH_END from another tab only clears that tab's advisory lock. The
// cross-tab lock is advisory (BroadcastChannel); it expires 10 s after the
// holder's last heartbeat so a tab that died mid-flush cannot block sync.

describe("flush lock", () => {
  /** Let BroadcastChannel messages between "tabs" be delivered. */
  const deliver = async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  };
  const ok = (results: Array<Record<string, unknown>>) =>
    ({ ok: true, status: 200, json: async () => ({ results }) }) as Response;

  async function hangingFlush() {
    session(A);
    const e = entry({
      id: id(),
      user_id: A,
      payload: { sale: { id: id() }, items: [] },
    });
    await seedQueue(e);
    let release!: (r: Response) => void;
    vi.mocked(global.fetch).mockReturnValueOnce(
      new Promise<Response>((r) => (release = r)),
    );
    const flushing = flushQueue(SHOP);
    await vi.waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(1));
    return {
      e,
      finish: async () => {
        release(ok([{ id: e.id, success: true }]));
        await flushing;
      },
    };
  }

  it("T33: a flush running longer than 10 s keeps its lock; the entry is not sent twice", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    try {
      const f = await hangingFlush();
      await vi.advanceTimersByTimeAsync(11_000);

      expect(isFlushInProgress()).toBe(true);
      fetchResults([{ id: f.e.id, success: true }]);
      await flushQueue(SHOP); // e.g. the 30 s retry timer or an online event
      expect(global.fetch).toHaveBeenCalledTimes(1);

      await f.finish();
      expect(isFlushInProgress()).toBe(false);
      expect(queueRow(f.e.id)?.status).toBe("synced");
    } finally {
      vi.useRealTimers();
    }
  });

  it("T34: another tab's FLUSH_END does not release this tab's in-flight flush", async () => {
    const stop = listenForCrossTabSync(SHOP);
    const otherTab = new BroadcastChannel("autoshop_sync");
    try {
      const f = await hangingFlush();
      otherTab.postMessage({ type: "FLUSH_START", shopId: SHOP });
      otherTab.postMessage({ type: "FLUSH_END", shopId: SHOP });
      await deliver();

      expect(isFlushInProgress()).toBe(true);
      await flushQueue(SHOP);
      expect(global.fetch).toHaveBeenCalledTimes(1);
      await f.finish();
      expect(isFlushInProgress()).toBe(false);
    } finally {
      otherTab.close();
      stop();
    }
  });

  it("T35: another tab's FLUSH_START blocks this tab until its FLUSH_END", async () => {
    const stop = listenForCrossTabSync(SHOP);
    const otherTab = new BroadcastChannel("autoshop_sync");
    try {
      session(A);
      const e = entry({ id: id(), user_id: A });
      await seedQueue(e);
      fetchResults([{ id: e.id, success: true }]);

      otherTab.postMessage({ type: "FLUSH_START", shopId: SHOP });
      await deliver();
      await flushQueue(SHOP);
      expect(global.fetch).not.toHaveBeenCalled();

      otherTab.postMessage({ type: "FLUSH_END", shopId: SHOP });
      await deliver();
      await flushQueue(SHOP);
      expect(global.fetch).toHaveBeenCalledTimes(1);
    } finally {
      otherTab.close();
      stop();
    }
  });

  it("T36: a tab that died mid-flush (no FLUSH_END) stops blocking after 10 s", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    const stop = listenForCrossTabSync(SHOP);
    const otherTab = new BroadcastChannel("autoshop_sync");
    try {
      session(A);
      const e = entry({ id: id(), user_id: A });
      await seedQueue(e);
      fetchResults([{ id: e.id, success: true }]);

      otherTab.postMessage({ type: "FLUSH_START", shopId: SHOP });
      await deliver();
      await flushQueue(SHOP);
      expect(global.fetch).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(10_500);
      await flushQueue(SHOP);
      expect(global.fetch).toHaveBeenCalledTimes(1);
    } finally {
      otherTab.close();
      stop();
      vi.useRealTimers();
    }
  });

  it("T37: a long flush keeps re-announcing FLUSH_START so other tabs' advisory lock does not expire", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    const otherTab = new BroadcastChannel("autoshop_sync");
    const seen: string[] = [];
    otherTab.onmessage = (ev: MessageEvent) => seen.push(ev.data?.type);
    try {
      const f = await hangingFlush();
      await deliver();
      expect(seen).toEqual(["FLUSH_START"]);

      for (let i = 0; i < 4; i++) {
        await vi.advanceTimersByTimeAsync(3_000);
        await deliver();
      }
      // 12 s in: re-announced at least every 3 s, never ended.
      expect(
        seen.filter((t) => t === "FLUSH_START").length,
      ).toBeGreaterThanOrEqual(5);
      expect(seen).not.toContain("FLUSH_END");

      await f.finish();
      await deliver();
      expect(seen.at(-1)).toBe("FLUSH_END");
    } finally {
      otherTab.close();
      vi.useRealTimers();
    }
  });

  it("T39: heartbeats stop after ~2 minutes, so a hung request cannot block other tabs forever", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    const otherTab = new BroadcastChannel("autoshop_sync");
    let starts = 0;
    otherTab.onmessage = (ev: MessageEvent) => {
      if (ev.data?.type === "FLUSH_START") starts++;
    };
    try {
      const f = await hangingFlush();
      for (let s = 0; s < 150; s += 3) {
        await vi.advanceTimersByTimeAsync(3_000);
        await deliver();
      }
      const afterCap = starts;
      expect(afterCap).toBe(1 + 40); // initial + REMOTE_HEARTBEAT_MAX
      await vi.advanceTimersByTimeAsync(30_000);
      await deliver();
      expect(starts).toBe(afterCap);
      expect(isFlushInProgress()).toBe(true); // this tab still holds its own lock
      await f.finish();
      expect(isFlushInProgress()).toBe(false);
    } finally {
      otherTab.close();
      vi.useRealTimers();
    }
  });

  it("T40: sign-out closing the channel mid-flush never throws from the heartbeat and still releases the lock", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    try {
      const f = await hangingFlush();
      closeChannel(); // what the (shop) layout does on SIGNED_OUT
      await vi.advanceTimersByTimeAsync(10_000);
      await f.finish();
      expect(isFlushInProgress()).toBe(false);
      expect(queueRow(f.e.id)?.status).toBe("synced");
    } finally {
      vi.useRealTimers();
    }
  });

  // REGRESSION: the lock used to be taken before the channel was created,
  // outside try. A browser without BroadcastChannel (or a constructor that
  // throws) left the lock held forever — no timer releases it any more — so
  // the tab could never sync again.
  it.each([
    ["missing", undefined],
    [
      "throwing on construction",
      class {
        constructor() {
          throw new Error("BroadcastChannel unavailable");
        }
      },
    ],
  ])(
    "T41: BroadcastChannel %s -> the flush still runs and always releases its lock",
    async (_l, impl) => {
      closeChannel(); // drop the cached channel so getChannel() re-creates it
      vi.stubGlobal("BroadcastChannel", impl);
      try {
        session(A);
        const first = entry({ id: id(), user_id: A });
        await seedQueue(first);
        fetchResults([{ id: first.id, success: true }]);
        await flushQueue(SHOP);
        expect(global.fetch).toHaveBeenCalledTimes(1);
        expect(isFlushInProgress()).toBe(false);

        // A second flush is not blocked by a stuck lock.
        const second = entry({ id: id(), user_id: A });
        await seedQueue(second);
        fetchResults([{ id: second.id, success: true }]);
        await flushQueue(SHOP);
        expect(global.fetch).toHaveBeenCalledTimes(2);
        expect(queueRow(second.id)?.status).toBe("synced");
        expect(isFlushInProgress()).toBe(false);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );
});
