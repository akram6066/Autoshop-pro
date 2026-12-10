/**
 * The client side of the idempotency contract (Stage 4):
 *
 *   * a NEW transaction gets a NEW idempotency key: the key of a queued operation is the queue
 *     entry's id, generated once by enqueue(), even when two payloads are identical;
 *   * the key is PERSISTED with the entry (the entry id is the key, in IndexedDB);
 *   * a RETRY of an existing offline transaction reuses that same key: building the wire command
 *     again, flushing again after a transient failure and re-reading the row all give the same id,
 *     the same payload.idempotency_key and (for a sale) the same sale.idempotency_key.
 *
 * The server side (same key + same payload replays, same key + different payload is refused) is
 * tests/docker/saleIdempotencyCharacterization.docker.test.ts.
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
  PRODUCT,
  SHOP,
  id,
  queueRow,
  sentCommands,
  session,
  setupOfflineQueueHarness,
} from "@/test/helpers/offlineQueueHarness";
import { enqueue, flushQueue } from "@/lib/sync/queue";
import { toWireCommand } from "@/lib/sync/flush";
import type { SyncCommand } from "@/types/app";

setupOfflineQueueHarness();

/** The same business sale, as the POS builds it (ids differ per sale, content does not). */
const salePayload = () => {
  const saleId = id();
  return {
    sale: {
      id: saleId,
      shop_id: SHOP,
      total_amount: 200,
      amount_paid: 200,
      payment_method: "cash",
    },
    items: [
      {
        id: id(),
        sale_id: saleId,
        product_id: PRODUCT,
        quantity: 2,
        unit_price: 100,
      },
    ],
  };
};

type WireSale = ReturnType<typeof toWireCommand> & {
  payload: {
    idempotency_key: string;
    sale: { idempotency_key: string; id: string };
  };
};

describe("a new transaction gets a new idempotency key", () => {
  it("two identical sales queued back to back get two different keys, each persisted as the entry id", async () => {
    session(A, "owner");
    const first = await enqueue(SHOP, "RECORD_SALE", salePayload(), {
      triggerFlush: false,
    });
    const second = await enqueue(SHOP, "RECORD_SALE", salePayload(), {
      triggerFlush: false,
    });

    expect(first).not.toBe(second);
    expect(queueRow(first)?.id).toBe(first);
    expect(queueRow(second)?.id).toBe(second);

    const a = toWireCommand(queueRow(first) as SyncCommand) as WireSale;
    const b = toWireCommand(queueRow(second) as SyncCommand) as WireSale;
    expect(a.payload.idempotency_key).toBe(first);
    expect(a.payload.sale.idempotency_key).toBe(first);
    expect(b.payload.idempotency_key).toBe(second);
    expect(b.payload.sale.idempotency_key).toBe(second);
    expect(a.payload.idempotency_key).not.toBe(b.payload.idempotency_key);
  });

  it("every RPC command carries the entry id as its key (sale, payment, return)", async () => {
    session(A, "owner");
    for (const command of [
      "RECORD_SALE",
      "RECORD_CUSTOMER_PAYMENT",
      "PROCESS_CUSTOMER_RETURN",
    ] as const) {
      const key = await enqueue(
        SHOP,
        command,
        { x: id() },
        { triggerFlush: false },
      );
      const wire = toWireCommand(queueRow(key) as SyncCommand);
      expect(wire.id, command).toBe(key);
      expect(wire.payload.idempotency_key, command).toBe(key);
    }
  });
});

describe("a retry reuses the original persisted key", () => {
  it("building the wire command again, and again after re-reading the stored row, gives the same key", async () => {
    session(A, "owner");
    const key = await enqueue(SHOP, "RECORD_SALE", salePayload(), {
      triggerFlush: false,
    });

    const first = toWireCommand(queueRow(key) as SyncCommand) as WireSale;
    const again = toWireCommand(queueRow(key) as SyncCommand) as WireSale;
    expect(again.id).toBe(first.id);
    expect(again.payload.idempotency_key).toBe(first.payload.idempotency_key);
    expect(again.payload.sale.idempotency_key).toBe(
      first.payload.sale.idempotency_key,
    );
    // the business payload is byte-for-byte the same, only the key rides along
    expect(JSON.stringify(again.payload)).toBe(JSON.stringify(first.payload));
  });

  it("a flush that fails transiently leaves the entry pending, and the next flush sends the SAME key and sale id", async () => {
    session(A, "owner");
    const payload = salePayload();
    const key = await enqueue(SHOP, "RECORD_SALE", payload, {
      triggerFlush: false,
    });

    vi.mocked(global.fetch).mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        results: [
          { id: key, success: false, transient: true, error: "temporary" },
        ],
      }),
    } as Response);
    await flushQueue(SHOP);

    vi.mocked(global.fetch).mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ results: [{ id: key, success: true }] }),
    } as Response);
    await flushQueue(SHOP);

    expect(vi.mocked(global.fetch).mock.calls.length).toBe(2);
    const one = sentCommands(0)[0] as unknown as WireSale;
    const two = sentCommands(1)[0] as unknown as WireSale;
    expect(one.id).toBe(key);
    expect(two.id).toBe(key);
    expect(two.payload.idempotency_key).toBe(one.payload.idempotency_key);
    expect(two.payload.sale.idempotency_key).toBe(key);
    expect(two.payload.sale.id).toBe(payload.sale.id);
    expect(two.payload.sale.id).toBe(one.payload.sale.id);
  });
});
