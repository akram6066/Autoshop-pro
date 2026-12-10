/**
 * ONLINE-FIRST sale that falls back to the offline queue (the real useRecordSale, the real
 * enqueue, the real flush; only the network and IndexedDB are stand-ins).
 *
 * What is proven, and what the code does today:
 *   * the sale's OPERATION id (sale.id) and its line ids are minted once, before the network call;
 *     the SAME ids are sent online and, after a network failure, written locally and queued:
 *     a network failure never makes a second logical transaction;
 *   * the online attempt carries NO idempotency_key. The key is minted exactly once, by enqueue()
 *     when the queue is the fallback, is the queue entry id, and is persisted with the entry;
 *   * every retry (a transient flush failure, a rebuild of the wire command, a re-read of the
 *     stored row) sends the same key and the same sale id;
 *   * two separate identical sales get different sale ids AND different keys.
 *
 * Server side: tests/docker/saleIdempotencyCharacterization.docker.test.ts.
 */
const { rpc } = vi.hoisted(() => ({ rpc: vi.fn() }));

vi.mock("@/lib/supabase/client", async () => {
  const m = await import("@/test/helpers/offlineQueueMocks");
  return {
    createClient: () => ({
      ...m.supabaseClientModule.createClient(),
      rpc,
    }),
  };
});
vi.mock(
  "@/lib/monitoring/sentry",
  async () => (await import("@/test/helpers/offlineQueueMocks")).sentryModule,
);

import React from "react";
import { describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  A,
  SHOP,
  db,
  sentCommands,
  session,
  setupOfflineQueueHarness,
} from "@/test/helpers/offlineQueueHarness";
import { useRecordSale } from "@/hooks/useSales";
import { flushQueue } from "@/lib/sync/queue";
import { toWireCommand } from "@/lib/sync/flush";
import type { CartItem, Product, SyncCommand } from "@/types/app";

setupOfflineQueueHarness();

function wrapper({ children }: { children: React.ReactNode }) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

const product = (): Product =>
  ({
    id: "55555555-5555-4555-8555-555555555555",
    shop_id: SHOP,
    name: "Tyre",
    sku: "T",
    category: "Tire",
    quantity: 50,
    min_stock: 1,
    price: 100,
    size: null,
    room_id: "66666666-6666-4666-8666-666666666666",
    is_archived: false,
    updated_at: "",
  }) as unknown as Product;
const cart = (): CartItem[] => [
  {
    cartKey: "p:100",
    product: product(),
    maxQuantity: 50,
    quantity: 2,
    unit_price: 100,
  },
];
const input = () => ({
  shopId: SHOP,
  userId: A,
  paymentMethod: "cash" as const,
  items: cart(),
});

type Sent = {
  p_sale: Record<string, unknown>;
  p_items: Array<Record<string, unknown>>;
};
const sentOnline = (n = 0) => rpc.mock.calls[n]![1] as Sent;

type QueuedSale = SyncCommand & {
  payload: {
    sale: Record<string, unknown>;
    items: Array<Record<string, unknown>>;
  };
};
const queued = () => db.rows("sync_queue") as unknown as QueuedSale[];

/** The sale as the POS records it while the network is down (a fetch failure, not a server refusal). */
async function sellWithNetworkDown() {
  rpc.mockRejectedValue(new TypeError("Failed to fetch"));
  const { result } = renderHook(() => useRecordSale(), { wrapper });
  await act(async () => {
    await result.current.mutateAsync(input());
  });
}

describe("online-first sale, network fails: ONE logical transaction", () => {
  it("the operation id and line ids sent online are exactly the ones queued and stored locally; nothing is duplicated", async () => {
    session(A, "owner");
    await sellWithNetworkDown();

    expect(rpc).toHaveBeenCalledTimes(1);
    const online = sentOnline();

    const rows = queued();
    expect(rows).toHaveLength(1);
    const q = rows[0]!;
    expect(q.command).toBe("RECORD_SALE");
    expect(q.status).toBe("pending");

    // same operation id, same line ids, same business content
    expect(q.payload.sale.id).toBe(online.p_sale.id);
    expect(q.payload.items.map((i) => i.id)).toEqual(
      online.p_items.map((i) => i.id),
    );
    expect(q.payload.sale.total_amount).toBe(online.p_sale.total_amount);

    // exactly one local sale, under that id (not one for the attempt and one for the fallback)
    const sales = db.rows("sales");
    expect(sales).toHaveLength(1);
    expect(sales[0]!.id).toBe(online.p_sale.id);
    expect(db.rows("sale_items")).toHaveLength(1);
  });
});

describe("the idempotency key: minted once, persisted, reused", () => {
  it("the online attempt has no key; the queue mints it once and persists it (the entry id), distinct from the sale id", async () => {
    session(A, "owner");
    await sellWithNetworkDown();

    expect(sentOnline().p_sale).not.toHaveProperty("idempotency_key");

    const rows = queued();
    expect(rows).toHaveLength(1); // minted once: one entry, one key
    const key = rows[0]!.id;
    expect(typeof key).toBe("string");
    expect(key).not.toBe(rows[0]!.payload.sale.id);

    // IndexedDB persistence: the row (and so the key) is stored with its owner
    const stored = db.rows("sync_queue").find((r) => r.id === key);
    expect(stored).toBeDefined();
    expect(stored).toMatchObject({
      shop_id: SHOP,
      user_id: A,
      status: "pending",
    });
  });

  it("rebuilding the wire command, and again after re-reading the stored row, sends the same key and the same sale id", async () => {
    session(A, "owner");
    await sellWithNetworkDown();
    const row = queued()[0]!;

    const one = toWireCommand(row) as ReturnType<typeof toWireCommand> & {
      payload: { sale: Record<string, unknown> };
    };
    const two = toWireCommand(
      db.rows("sync_queue")[0] as unknown as SyncCommand,
    ) as typeof one;
    expect(one.id).toBe(row.id);
    expect(one.payload.idempotency_key).toBe(row.id);
    expect(one.payload.sale.idempotency_key).toBe(row.id);
    expect(two.payload.sale.idempotency_key).toBe(
      one.payload.sale.idempotency_key,
    );
    expect(two.payload.sale.id).toBe(row.payload.sale.id);
    expect(JSON.stringify(two.payload)).toBe(JSON.stringify(one.payload));
  });

  it("every flush attempt (the automatic one after queueing, a transient failure, then the success) sends the same key and the same sale id; still one local sale", async () => {
    session(A, "owner");
    // Falling back to the queue triggers an automatic flush; the server is temporarily failing.
    const transient = (key: string) =>
      ({
        ok: true,
        status: 200,
        json: async () => ({
          results: [
            { id: key, success: false, transient: true, error: "temporary" },
          ],
        }),
      }) as Response;
    vi.mocked(global.fetch).mockImplementation((async (
      _u: unknown,
      init?: RequestInit,
    ) => {
      const cmd = JSON.parse(String(init?.body)).commands[0];
      return transient(cmd.id);
    }) as never);
    await sellWithNetworkDown();
    const row = queued()[0]!;
    const key = row.id;
    const saleId = row.payload.sale.id;

    await flushQueue(SHOP); // an explicit retry, still failing transiently
    expect(queued()[0]!.status).toBe("pending"); // not failed, not duplicated

    vi.mocked(global.fetch).mockImplementation((async (
      _u: unknown,
      init?: RequestInit,
    ) => {
      const cmd = JSON.parse(String(init?.body)).commands[0];
      return {
        ok: true,
        status: 200,
        json: async () => ({ results: [{ id: cmd.id, success: true }] }),
      } as Response;
    }) as never);
    await flushQueue(SHOP); // the retry that succeeds

    const calls = vi.mocked(global.fetch).mock.calls.length;
    expect(calls).toBeGreaterThanOrEqual(2);
    type Wire = {
      id: string;
      payload: {
        idempotency_key: string;
        sale: { id: string; idempotency_key: string };
      };
    };
    for (let n = 0; n < calls; n++) {
      const w = sentCommands(n)[0] as unknown as Wire;
      expect(w.id).toBe(key);
      expect(w.payload.idempotency_key).toBe(key);
      expect(w.payload.sale.idempotency_key).toBe(key);
      expect(w.payload.sale.id).toBe(saleId);
    }
    expect(queued()).toHaveLength(1); // never a second entry
    expect(db.rows("sales")).toHaveLength(1);
  });
});

describe("two separate identical transactions", () => {
  it("get different sale ids, different line ids and different keys; each is its own queue entry and local sale", async () => {
    session(A, "owner");
    rpc.mockRejectedValue(new TypeError("Failed to fetch"));
    const { result } = renderHook(() => useRecordSale(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync(input());
    });
    await act(async () => {
      await result.current.mutateAsync(input()); // the very same cart, rung up again
    });

    expect(rpc).toHaveBeenCalledTimes(2);
    expect(sentOnline(0).p_sale.id).not.toBe(sentOnline(1).p_sale.id);

    const rows = queued();
    expect(rows).toHaveLength(2);
    expect(rows[0]!.id).not.toBe(rows[1]!.id); // different keys
    expect(rows[0]!.payload.sale.id).not.toBe(rows[1]!.payload.sale.id);
    expect(rows[0]!.payload.items[0]!.id).not.toBe(
      rows[1]!.payload.items[0]!.id,
    );
    // identical BUSINESS content
    expect(rows[0]!.payload.sale.total_amount).toBe(
      rows[1]!.payload.sale.total_amount,
    );

    const keys = rows.map(
      (r) =>
        (toWireCommand(r) as { payload: { sale: { idempotency_key: string } } })
          .payload.sale.idempotency_key,
    );
    expect(new Set(keys).size).toBe(2);
    expect(db.rows("sales")).toHaveLength(2);
  });
});
