/**
 * End-to-end wire contract for offline replay of the room-aware POS and
 * customer-return commands:
 *
 *   sync_queue entry ──flushQueue()──▶ POST /api/sync ──▶ supabase.rpc(...)
 *
 * The SQL RPCs themselves are not executed here (no database in CI); these
 * tests pin the exact argument shapes the RPCs receive so a replayed offline
 * operation reaches the server with its room_id and idempotency id intact.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

// ─── Mocks ────────────────────────────────────────────────────────────────────

const rpc = vi.fn();
const membershipSingle = vi.fn();

const mockSupabase = {
  rpc,
  from: vi.fn(() => ({
    select: () => ({
      eq: () => ({ eq: () => ({ single: membershipSingle }) }),
    }),
  })),
};

vi.mock("@/lib/api/with-auth", () => ({
  withAuth:
    (handler: (req: unknown, ctx: unknown) => Promise<Response>) =>
    (req: unknown) =>
      handler(req, { user: { id: USER_ID }, supabase: mockSupabase }),
}));
vi.mock("@/lib/api/rate-limit", () => ({
  enforceRateLimit: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/api/logger", () => ({
  logRequest: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@/lib/monitoring/sentry", () => ({ captureException: vi.fn() }));
vi.mock("@/lib/db/instance", () => ({ getDb: vi.fn() }));

import { getDb } from "@/lib/db/instance";

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const USER_ID = "00000000-0000-4000-8000-000000000001";
const SHOP_ID = "11111111-1111-4111-8111-111111111111";
const ROOM_FRONT = "22222222-2222-4222-8222-222222222222";
const ROOM_BACK = "33333333-3333-4333-8333-333333333333";
const PRODUCT_ID = "44444444-4444-4444-8444-444444444444";
const SALE_ID = "55555555-5555-4555-8555-555555555555";
const RETURN_ID = "66666666-6666-4666-8666-666666666666";
const CUSTOMER_ID = "77777777-7777-4777-8777-777777777777";
const QUEUE_SALE_ID = "88888888-8888-4888-8888-888888888888";
const QUEUE_RETURN_ID = "99999999-9999-4999-8999-999999999999";
const QUEUE_DELETE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CREATED_AT = "2026-11-10T09:00:00.000Z";

const saleItems = [
  {
    id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    product_id: PRODUCT_ID,
    variant_id: null,
    room_id: ROOM_FRONT,
    quantity: 2,
    unit_price: 100,
  },
  {
    id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    product_id: PRODUCT_ID,
    variant_id: null,
    room_id: ROOM_BACK,
    quantity: 1,
    unit_price: 100,
  },
];

const returnPayload = {
  id: RETURN_ID,
  shop_id: SHOP_ID,
  product_id: PRODUCT_ID,
  variant_id: null,
  room_id: ROOM_BACK,
  quantity: 1,
  unit_price: 100,
  refund_amount: 100,
  refund_method: "credit",
  reason: "Wrong size",
  sale_id: SALE_ID,
  sale_item_id: saleItems[1].id,
  customer_id: CUSTOMER_ID,
  device_id: "web-client",
};

function syncRequest(commands: unknown[]) {
  // Fixture: every queued command belongs to the authenticated test user.
  const owned = commands.map((c) => ({
    owner_user_id: USER_ID,
    ...(c as Record<string, unknown>),
  }));
  const body = JSON.stringify({ shop_id: SHOP_ID, commands: owned });
  return new NextRequest("http://localhost/api/sync", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
}

async function callRoute(commands: unknown[]) {
  const { POST } = await import("@/app/api/sync/route");
  const res = await POST(syncRequest(commands));
  return {
    status: res.status,
    body: (await res.json()) as {
      results: Array<{ id: string; success: boolean; error?: string }>;
    },
  };
}

function rpcCallsFor(name: string) {
  return rpc.mock.calls.filter(([fn]) => fn === name);
}

beforeEach(() => {
  rpc.mockReset();
  rpc.mockResolvedValue({ data: null, error: null });
  membershipSingle.mockReset();
  membershipSingle.mockResolvedValue({ data: { role: "staff" }, error: null });
});

// ─── /api/sync routing ────────────────────────────────────────────────────────

describe("/api/sync routes offline room-aware and customer-return commands", () => {
  it("forwards RECORD_SALE items to record_sale with each line's room_id intact", async () => {
    const { status, body } = await callRoute([
      {
        id: QUEUE_SALE_ID,
        command: "RECORD_SALE",
        created_at: CREATED_AT,
        payload: {
          idempotency_key: QUEUE_SALE_ID,
          sale: {
            id: SALE_ID,
            shop_id: SHOP_ID,
            total_amount: 300,
            idempotency_key: QUEUE_SALE_ID,
          },
          items: saleItems,
        },
      },
    ]);

    expect(status).toBe(200);
    expect(body.results).toEqual([{ id: QUEUE_SALE_ID, success: true }]);

    const [[, args]] = rpcCallsFor("record_sale");
    expect(args.p_sale).toMatchObject({
      id: SALE_ID,
      idempotency_key: QUEUE_SALE_ID,
    });
    expect(
      (args.p_items as typeof saleItems).map((i) => [i.id, i.room_id]),
    ).toEqual([
      [saleItems[0].id, ROOM_FRONT],
      [saleItems[1].id, ROOM_BACK],
    ]);
  });

  it("forwards PROCESS_CUSTOMER_RETURN to process_customer_return using the nested return object (its id is the idempotency guard)", async () => {
    const { body } = await callRoute([
      {
        id: QUEUE_RETURN_ID,
        command: "PROCESS_CUSTOMER_RETURN",
        created_at: CREATED_AT,
        // flushQueue injects the queue id at the TOP level only
        payload: { return: returnPayload, idempotency_key: QUEUE_RETURN_ID },
      },
    ]);

    expect(body.results).toEqual([{ id: QUEUE_RETURN_ID, success: true }]);
    const calls = rpcCallsFor("process_customer_return");
    expect(calls).toHaveLength(1);
    const pReturn = calls[0][1].p_return as Record<string, unknown>;
    expect(pReturn).toEqual(returnPayload);
    // The return's own id is what the RPC dedupes on; the top-level queue key
    // never reaches p_return, so a stable client id is mandatory.
    expect(pReturn.id).toBe(RETURN_ID);
    expect(pReturn).not.toHaveProperty("idempotency_key");
  });

  it("still accepts a legacy flat PROCESS_CUSTOMER_RETURN payload", async () => {
    await callRoute([
      {
        id: QUEUE_RETURN_ID,
        command: "PROCESS_CUSTOMER_RETURN",
        created_at: CREATED_AT,
        payload: returnPayload,
      },
    ]);
    const [[, args]] = rpcCallsFor("process_customer_return");
    expect((args.p_return as Record<string, unknown>).id).toBe(RETURN_ID);
  });

  it("forwards MANAGE_CUSTOMER DELETE to manage_customer with p_op DELETE", async () => {
    const { body } = await callRoute([
      {
        id: QUEUE_DELETE_ID,
        command: "MANAGE_CUSTOMER",
        created_at: CREATED_AT,
        payload: {
          op: "DELETE",
          customer: { id: CUSTOMER_ID, shop_id: SHOP_ID },
        },
      },
    ]);

    expect(body.results).toEqual([{ id: QUEUE_DELETE_ID, success: true }]);
    expect(rpcCallsFor("manage_customer")).toEqual([
      [
        "manage_customer",
        {
          p_op: "DELETE",
          p_customer: { id: CUSTOMER_ID, shop_id: SHOP_ID },
        },
      ],
    ]);
  });

  it("replays commands strictly in order and isolates a failed return from the rest of the batch", async () => {
    rpc.mockImplementation(async (fn: string) =>
      fn === "process_customer_return"
        ? { data: null, error: { message: "Product not found in this shop" } }
        : { data: null, error: null },
    );

    const { body } = await callRoute([
      {
        id: QUEUE_SALE_ID,
        command: "RECORD_SALE",
        created_at: CREATED_AT,
        payload: { sale: { id: SALE_ID, shop_id: SHOP_ID }, items: saleItems },
      },
      {
        id: QUEUE_RETURN_ID,
        command: "PROCESS_CUSTOMER_RETURN",
        created_at: CREATED_AT,
        payload: { return: returnPayload },
      },
      {
        id: QUEUE_DELETE_ID,
        command: "MANAGE_CUSTOMER",
        created_at: CREATED_AT,
        payload: {
          op: "DELETE",
          customer: { id: CUSTOMER_ID, shop_id: SHOP_ID },
        },
      },
    ]);

    const order = rpc.mock.calls
      .map(([fn]) => fn)
      .filter((fn) => fn !== "refresh_sales_summary");
    expect(order).toEqual([
      "record_sale",
      "process_customer_return",
      "manage_customer",
    ]);
    expect(body.results.map((r) => [r.id, r.success])).toEqual([
      [QUEUE_SALE_ID, true],
      [QUEUE_RETURN_ID, false],
      [QUEUE_DELETE_ID, true],
    ]);
    expect(body.results[1].error).toBeTruthy();
  });

  it("passes the cap / void rejection text through to the client unchanged", async () => {
    const message = "Invalid return: only 0 of 2 units are still returnable";
    rpc.mockImplementation(async (fn: string) =>
      fn === "process_customer_return"
        ? { data: null, error: { message, code: "22023" } }
        : { data: null, error: null },
    );
    const { body } = await callRoute([
      {
        id: QUEUE_RETURN_ID,
        command: "PROCESS_CUSTOMER_RETURN",
        created_at: CREATED_AT,
        payload: { return: returnPayload },
      },
    ]);
    expect(body.results).toEqual([
      { id: QUEUE_RETURN_ID, success: false, error: message },
    ]);
  });

  it("rejects the batch for non-members before any RPC runs", async () => {
    membershipSingle.mockResolvedValue({ data: null, error: null });
    const { status } = await callRoute([
      {
        id: QUEUE_RETURN_ID,
        command: "PROCESS_CUSTOMER_RETURN",
        created_at: CREATED_AT,
        payload: { return: returnPayload },
      },
    ]);
    expect(status).toBe(403);
    expect(rpc).not.toHaveBeenCalled();
  });
});

// ─── flushQueue wire payload ──────────────────────────────────────────────────

describe("flushQueue wire payload for room-aware sales and customer returns", () => {
  function mockQueueDb(pending: unknown[]) {
    const update = vi.fn().mockResolvedValue(1);
    // Fixture: queued entries belong to the authenticated test user.
    const owned = pending.map((p) => ({
      user_id: USER_ID,
      ...(p as Record<string, unknown>),
    }));
    const db = {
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
            sortBy: vi.fn().mockResolvedValue(owned),
          }),
        }),
        get: vi.fn(async (id: string) =>
          owned.find((p) => (p as { id?: string }).id === id),
        ),
        update,
      },
      sales: { update: vi.fn().mockResolvedValue(1) },
      stock_movements: {
        where: vi.fn().mockReturnValue({
          equals: vi.fn().mockReturnValue({
            modify: vi.fn().mockResolvedValue(0),
          }),
        }),
      },
    };
    vi.mocked(getDb).mockReturnValue(db as never);
    return { db, update };
  }

  beforeEach(async () => {
    global.fetch = vi.fn();
    const { setSessionUserId } = await import("@/lib/sync/ownership");
    setSessionUserId(USER_ID);
  });

  it("strips internal optimistic metadata, keeps per-line room_id, and stamps the queue id as the sale idempotency key", async () => {
    const { update } = mockQueueDb([
      {
        id: QUEUE_SALE_ID,
        shop_id: SHOP_ID,
        command: "RECORD_SALE",
        status: "pending",
        attempts: 0,
        created_at: CREATED_AT,
        payload: {
          sale: { id: SALE_ID, shop_id: SHOP_ID, created_at: CREATED_AT },
          items: saleItems,
          __localDeltaApplied: true,
          __appliedDeltas: [{ key: "x", delta: -2 }],
        },
      },
      {
        id: QUEUE_RETURN_ID,
        shop_id: SHOP_ID,
        command: "PROCESS_CUSTOMER_RETURN",
        status: "pending",
        attempts: 0,
        created_at: CREATED_AT,
        payload: { return: returnPayload },
      },
    ]);

    vi.mocked(global.fetch).mockResolvedValue({
      ok: true,
      json: async () => ({
        results: [
          { id: QUEUE_SALE_ID, success: true },
          { id: QUEUE_RETURN_ID, success: true },
        ],
      }),
    } as Response);

    const { flushQueue } = await import("@/lib/sync/queue");
    await flushQueue(SHOP_ID);

    expect(global.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = vi.mocked(global.fetch).mock.calls[0];
    expect(url).toBe("/api/sync");
    const sent = JSON.parse(String((init as RequestInit).body)) as {
      commands: Array<{
        id: string;
        command: string;
        payload: Record<string, unknown>;
      }>;
    };

    const sale = sent.commands.find((c) => c.id === QUEUE_SALE_ID)!;
    expect(sale.payload).not.toHaveProperty("__localDeltaApplied");
    expect(sale.payload).not.toHaveProperty("__appliedDeltas");
    expect((sale.payload.sale as Record<string, unknown>).idempotency_key).toBe(
      QUEUE_SALE_ID,
    );
    expect(
      (sale.payload.items as typeof saleItems).map((i) => i.room_id),
    ).toEqual([ROOM_FRONT, ROOM_BACK]);

    const ret = sent.commands.find((c) => c.id === QUEUE_RETURN_ID)!;
    expect(ret.command).toBe("PROCESS_CUSTOMER_RETURN");
    expect(ret.payload.return).toEqual(returnPayload);

    expect(update).toHaveBeenCalledWith(QUEUE_SALE_ID, {
      status: "synced",
      error: null,
    });
    expect(update).toHaveBeenCalledWith(QUEUE_RETURN_ID, {
      status: "synced",
      error: null,
    });
  });

  it.each([
    "Invalid return: only 0 of 2 units are still returnable",
    "Invalid return: this sale has been voided",
    "Invalid return: select the sale and the sale item being returned",
  ])(
    "a queued return rejected with %j fails permanently on the first attempt",
    async (message) => {
      const { update } = mockQueueDb([
        {
          id: QUEUE_RETURN_ID,
          shop_id: SHOP_ID,
          command: "PROCESS_CUSTOMER_RETURN",
          status: "pending",
          attempts: 0,
          created_at: CREATED_AT,
          payload: { return: returnPayload },
        },
      ]);
      vi.mocked(global.fetch).mockResolvedValue({
        ok: true,
        json: async () => ({
          results: [{ id: QUEUE_RETURN_ID, success: false, error: message }],
        }),
      } as Response);

      const { flushQueue } = await import("@/lib/sync/queue");
      await flushQueue(SHOP_ID);

      expect(update).toHaveBeenCalledWith(
        QUEUE_RETURN_ID,
        expect.objectContaining({
          status: "failed",
          attempts: 1,
          error: message,
        }),
      );
    },
  );

  it("marks a return rejected for a cross-shop location as permanently failed instead of retrying", async () => {
    const { update } = mockQueueDb([
      {
        id: QUEUE_RETURN_ID,
        shop_id: SHOP_ID,
        command: "PROCESS_CUSTOMER_RETURN",
        status: "pending",
        attempts: 0,
        created_at: CREATED_AT,
        payload: { return: returnPayload },
      },
    ]);
    vi.mocked(global.fetch).mockResolvedValue({
      ok: true,
      json: async () => ({
        results: [
          {
            id: QUEUE_RETURN_ID,
            success: false,
            error: "Selected location does not belong to this shop",
          },
        ],
      }),
    } as Response);

    const { flushQueue } = await import("@/lib/sync/queue");
    await flushQueue(SHOP_ID);

    expect(update).toHaveBeenCalledWith(
      QUEUE_RETURN_ID,
      expect.objectContaining({ status: "failed", attempts: 1 }),
    );
  });

  it("a queued cross-shop TRANSFER_STOCK refused by the server fails permanently on the first attempt and is never retried", async () => {
    const QUEUE_TRANSFER_ID = "88888888-8888-4888-8888-888888888888";
    const message = "Not authorized for destination shop";
    const { update } = mockQueueDb([
      {
        id: QUEUE_TRANSFER_ID,
        shop_id: SHOP_ID,
        command: "TRANSFER_STOCK",
        status: "pending",
        attempts: 0,
        created_at: CREATED_AT,
        payload: {
          transfer: {
            transferId: QUEUE_TRANSFER_ID,
            sourceProductId: "77777777-7777-4777-8777-777777777777",
            variantId: null,
            fromRoomId: ROOM_FRONT,
            destShopId: "66666666-6666-4666-8666-666666666666", // another shop
            destRoomId: ROOM_BACK,
            quantity: 3,
          },
        },
      },
    ]);
    vi.mocked(global.fetch).mockResolvedValue({
      ok: true,
      json: async () => ({
        results: [
          {
            id: QUEUE_TRANSFER_ID,
            success: false,
            code: "not_authorized",
            error: message,
          },
        ],
      }),
    } as Response);

    const { flushQueue } = await import("@/lib/sync/queue");
    await flushQueue(SHOP_ID);

    // permanent and visible: failed after ONE attempt, with the server's reason
    expect(update).toHaveBeenCalledWith(
      QUEUE_TRANSFER_ID,
      expect.objectContaining({
        status: "failed",
        attempts: 1,
        error: message,
      }),
    );
    // never put back to pending for a retry
    expect(update).not.toHaveBeenCalledWith(
      QUEUE_TRANSFER_ID,
      expect.objectContaining({ status: "pending" }),
    );
  });
});
