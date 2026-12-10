/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Offline inventory movements: the local product / size total, the location
 * level and the queue entry stay consistent through queueing, reseeding (app
 * restart), permanent rejection and discard.
 *
 * Runs the REAL hook, queue, level replay, pending deductions and discard code
 * on the in-memory Dexie of the offline-queue harness (only the network is
 * faked).
 *
 * Data flow under test:
 *   offline hook  -> one transaction: queue entry (+ __appliedDeltas) AND the local
 *                    size/product total AND the local room level AND the local ledger row
 *   reseed        -> server figure - getPendingDeductions (totals);
 *                    server levels + replayMovement (levels)   => same numbers
 *   discard       -> reverseEntryDeltasInTx undoes __appliedDeltas exactly once
 */
const rpcMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/supabase/client", async () => {
  const m = await import("@/test/helpers/offlineQueueMocks");
  return {
    createClient: () => ({
      auth: { getSession: m.mockGetSession, getUser: m.mockGetUser },
      from: m.mockFrom,
      rpc: rpcMock,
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
  entry,
  put,
  queueRow,
  seedQueue,
  serverMemberships,
  session,
  setupOfflineQueueHarness,
} from "@/test/helpers/offlineQueueHarness";
import { useRecordInventoryMovement } from "@/hooks/useInventoryMovements";
import { getPendingDeductions, seedProducts } from "@/lib/db/seedProducts";
import { seedInventoryLevels } from "@/lib/db/inventoryLevels";
import { levelRowKey } from "@/lib/db/levelKey";
import { clearFailed, discardFailedCommand } from "@/lib/sync/queue";

setupOfflineQueueHarness();

const PRODUCT = "30000000-0000-4000-8000-000000000001";
const SIZED = "30000000-0000-4000-8000-000000000002";
const SIZE = "40000000-0000-4000-8000-000000000001";
const R1 = "50000000-0000-4000-8000-000000000001";
const R2 = "50000000-0000-4000-8000-000000000002";

/** the local rows a shop has after a normal online session */
function seedLocal() {
  put("products", {
    id: PRODUCT,
    shop_id: SHOP,
    room_id: R1,
    name: "Tyre",
    quantity: 10,
    is_archived: false,
  });
  put("products", {
    id: SIZED,
    shop_id: SHOP,
    room_id: R1,
    name: "Battery",
    quantity: 0,
    is_archived: false,
  });
  put("product_variants", {
    id: SIZE,
    product_id: SIZED,
    size: "70Ah",
    quantity: 8,
  });
  const lv = (room: string, p: string, v: string | null, q: number) =>
    put("inventory_levels", {
      id: levelRowKey(room, p, v),
      shop_id: SHOP,
      room_id: room,
      product_id: p,
      variant_id: v,
      quantity: q,
      min_stock: 0,
      updated_at: "t",
    });
  lv(R1, PRODUCT, null, 10);
  lv(R1, SIZED, SIZE, 8);
}
const offline = () =>
  Object.defineProperty(navigator, "onLine", {
    value: false,
    configurable: true,
  });
const goOffline = () => rpcMock.mockRejectedValue(new Error("Failed to fetch"));

function hook() {
  const qc = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  return renderHook(() => useRecordInventoryMovement(), { wrapper });
}
type Input = Parameters<
  ReturnType<typeof hook>["result"]["current"]["mutateAsync"]
>[0];
let k = 0;
async function move(
  o: Partial<Input> & Pick<Input, "movement_type" | "quantity">,
  h = hook(),
) {
  let res: unknown;
  await act(async () => {
    res = await h.result.current.mutateAsync({
      shop_id: SHOP,
      product_id: PRODUCT,
      variant_id: null,
      location_id: R1,
      metadata: {},
      idempotency_key: `adj_test_${k++}`,
      ...o,
    } as Input);
  });
  return res as { status: string };
}
const row = (
  t: "products" | "product_variants" | "inventory_levels",
  id: string,
) => db.rows(t).find((r) => r.id === id) as { quantity: number } | undefined;
const level = (room: string, p: string, v: string | null) =>
  row("inventory_levels", levelRowKey(room, p, v))?.quantity;
const queue = () =>
  db
    .rows("sync_queue")
    .filter((e) => e.command === "RECORD_INVENTORY_MOVEMENT");
const payloadOf = (i: number) => queue()[i].payload as Record<string, any>;
const setup = () => {
  session(A, "owner");
  serverMemberships([{ shop_id: SHOP, role: "owner" }]);
  offline();
  goOffline();
  seedLocal();
};

/** the local state a fresh app start builds from the server's figures + the persisted queue */
async function restart(server: {
  product?: number;
  size?: number;
  levelProduct?: number;
  levelSize?: number;
}) {
  for (const t of ["products", "product_variants", "inventory_levels"] as const)
    for (const r of db.rows(t)) await db[t].delete(r.id as string);
  const products = [
    {
      id: PRODUCT,
      shop_id: SHOP,
      room_id: R1,
      name: "Tyre",
      quantity: server.product ?? 10,
      is_archived: false,
    },
    {
      id: SIZED,
      shop_id: SHOP,
      room_id: R1,
      name: "Battery",
      quantity: 0,
      is_archived: false,
    },
  ];
  await seedProducts(SHOP, products as never);
  const ded = await getPendingDeductions(SHOP, "variant");
  const sizeQty = Math.max(0, (server.size ?? 8) - (ded.get(SIZE) || 0));
  await db.product_variants.put({
    id: SIZE,
    product_id: SIZED,
    size: "70Ah",
    quantity: sizeQty,
  } as never);
  await seedInventoryLevels(SHOP, [
    {
      product_id: PRODUCT,
      variant_id: null,
      room_id: R1,
      quantity: server.levelProduct ?? server.product ?? 10,
    },
    {
      product_id: SIZED,
      variant_id: SIZE,
      room_id: R1,
      quantity: server.levelSize ?? server.size ?? 8,
    },
  ]);
}

describe("queueing an offline movement: totals, levels and the entry agree", () => {
  it("IN on a product WITHOUT sizes: total and level go up; the entry records both deltas", async () => {
    setup();
    expect((await move({ movement_type: "RESTOCK", quantity: 5 })).status).toBe(
      "offline",
    );
    expect(row("products", PRODUCT)?.quantity).toBe(15);
    expect(level(R1, PRODUCT, null)).toBe(15);
    const p = payloadOf(0);
    expect(p.__localDeltaApplied).toBe(true);
    expect(p.__appliedDeltas).toEqual([
      { kind: "product", productId: PRODUCT, delta: 5 },
      {
        kind: "level",
        shopId: SHOP,
        roomId: R1,
        productId: PRODUCT,
        variantId: null,
        delta: 5,
      },
    ]);
    expect(p.movement).toMatchObject({
      product_id: PRODUCT,
      variant_id: null,
      location_id: R1,
      movement_type: "RESTOCK",
      quantity: 5,
    });
  });

  it("OUT on a product WITHOUT sizes lowers both; an OUT larger than the stock is clamped and records what REALLY moved", async () => {
    setup();
    await move({ movement_type: "ADJUSTMENT_OUT", quantity: 4 });
    expect([
      row("products", PRODUCT)?.quantity,
      level(R1, PRODUCT, null),
    ]).toEqual([6, 6]);
    await move({ movement_type: "LOSS", quantity: 99 });
    expect([
      row("products", PRODUCT)?.quantity,
      level(R1, PRODUCT, null),
    ]).toEqual([0, 0]);
    expect(payloadOf(1).__appliedDeltas).toEqual([
      { kind: "product", productId: PRODUCT, delta: -6 },
      {
        kind: "level",
        shopId: SHOP,
        roomId: R1,
        productId: PRODUCT,
        variantId: null,
        delta: -6,
      },
    ]);
  });

  it("IN and OUT on a SIZE change the size and its level, never the parent", async () => {
    setup();
    await move({
      product_id: SIZED,
      variant_id: SIZE,
      movement_type: "RECEIVE",
      quantity: 3,
    });
    expect([
      row("product_variants", SIZE)?.quantity,
      level(R1, SIZED, SIZE),
      row("products", SIZED)?.quantity,
    ]).toEqual([11, 11, 0]);
    await move({
      product_id: SIZED,
      variant_id: SIZE,
      movement_type: "DAMAGE",
      quantity: 2,
    });
    expect([
      row("product_variants", SIZE)?.quantity,
      level(R1, SIZED, SIZE),
      row("products", SIZED)?.quantity,
    ]).toEqual([9, 9, 0]);
    expect(payloadOf(0).__appliedDeltas).toEqual([
      { kind: "variant", variantId: SIZE, delta: 3 },
      {
        kind: "level",
        shopId: SHOP,
        roomId: R1,
        productId: SIZED,
        variantId: SIZE,
        delta: 3,
      },
    ]);
  });

  it("a movement into ANOTHER room updates that room's level (created if absent); the other room is untouched", async () => {
    setup();
    await move({ movement_type: "RECEIVE", quantity: 4, location_id: R2 });
    expect(level(R2, PRODUCT, null)).toBe(4);
    expect(level(R1, PRODUCT, null)).toBe(10);
    expect(row("products", PRODUCT)?.quantity).toBe(14);
    await move({ movement_type: "LOSS", quantity: 3, location_id: R2 });
    expect([
      level(R2, PRODUCT, null),
      level(R1, PRODUCT, null),
      row("products", PRODUCT)?.quantity,
    ]).toEqual([1, 10, 11]);
  });

  it("a movement with NO location goes to the product's own room locally, sends no location, and replays into that room", async () => {
    setup();
    await move({ movement_type: "RESTOCK", quantity: 2, location_id: null });
    expect(level(R1, PRODUCT, null)).toBe(12);
    expect(payloadOf(0).movement.location_id).toBeNull();
    expect(payloadOf(0).__localRoomId).toBe(R1);
    await restart({ product: 10 });
    expect([
      row("products", PRODUCT)?.quantity,
      level(R1, PRODUCT, null),
    ]).toEqual([12, 12]);
  });

  it("the queue entry and the local changes are ONE transaction: a failing enqueue leaves everything untouched", async () => {
    setup();
    const spy = vi
      .spyOn(db.sync_queue, "put")
      .mockRejectedValueOnce(new Error("disk full"));
    const res = await move({ movement_type: "RESTOCK", quantity: 5 });
    spy.mockRestore();
    expect(res.status).toBe("error");
    expect([
      row("products", PRODUCT)?.quantity,
      level(R1, PRODUCT, null),
      queue().length,
      db.rows("inventory_movements").length,
    ]).toEqual([10, 10, 0, 0]);
  });

  it("keeps ONE idempotency key per request: repeating the same input queues it ONCE and applies it ONCE", async () => {
    setup();
    await move({
      movement_type: "RESTOCK",
      quantity: 1,
      idempotency_key: "adj_fixed",
    });
    const again = await move({
      movement_type: "RESTOCK",
      quantity: 1,
      idempotency_key: "adj_fixed",
    });
    expect(again.status).toBe("offline");
    expect(
      queue().map(
        (e) => (e.payload as Record<string, any>).movement.idempotency_key,
      ),
    ).toEqual(["adj_fixed"]);
    expect([
      row("products", PRODUCT)?.quantity,
      level(R1, PRODUCT, null),
    ]).toEqual([11, 11]);
  });

  it("two DIFFERENT requests (no key given) get two different keys and both apply", async () => {
    setup();
    await move({
      movement_type: "RESTOCK",
      quantity: 1,
      idempotency_key: undefined,
    });
    await move({
      movement_type: "RESTOCK",
      quantity: 1,
      idempotency_key: undefined,
    });
    const keys = queue().map(
      (e) =>
        (e.payload as Record<string, any>).movement.idempotency_key as string,
    );
    expect(keys.length).toBe(2);
    expect(new Set(keys).size).toBe(2);
    expect(row("products", PRODUCT)?.quantity).toBe(12);
  });
});

describe("a refusal from the server is a business error: reported, NOT queued, NOT applied", () => {
  it.each([
    "Choose which size to adjust: this product has sizes, so stock is changed on a size, not on the product",
    "Choose a location for this movement: this item has stock in more than one location",
    "Insufficient stock in chosen location (available: 2, requested: 5)",
  ])("%s", async (message) => {
    setup();
    // ONLINE: the server answers, and refuses (not a network failure)
    Object.defineProperty(navigator, "onLine", {
      value: true,
      configurable: true,
    });
    rpcMock.mockResolvedValue({
      data: null,
      error: { message, code: "P0001" },
    });
    expect(
      (await move({ movement_type: "ADJUSTMENT_OUT", quantity: 5 })).status,
    ).toBe("error");
    expect([
      queue().length,
      row("products", PRODUCT)?.quantity,
      level(R1, PRODUCT, null),
    ]).toEqual([0, 10, 10]);
  });
});

describe("pending deductions: counted once, on the right total", () => {
  it("a product-level movement affects the PRODUCT total only; a size movement the SIZE total only", async () => {
    setup();
    await move({ movement_type: "RESTOCK", quantity: 5 });
    await move({
      product_id: SIZED,
      variant_id: SIZE,
      movement_type: "LOSS",
      quantity: 2,
    });
    const prod = await getPendingDeductions(SHOP, "product");
    const vari = await getPendingDeductions(SHOP, "variant");
    expect(prod.get(PRODUCT)).toBe(-5); // stock IN: the server figure is 5 short
    expect(prod.get(SIZED)).toBeUndefined(); // a size movement never touches the parent
    expect(vari.get(SIZE)).toBe(2); // stock OUT: 2 still to be deducted
    expect(vari.get(PRODUCT)).toBeUndefined();
  });

  it("is idempotent: reseeding repeatedly never counts a movement twice", async () => {
    setup();
    await move({ movement_type: "RESTOCK", quantity: 5 });
    for (let i = 0; i < 3; i++) await restart({ product: 10 });
    expect([
      row("products", PRODUCT)?.quantity,
      level(R1, PRODUCT, null),
    ]).toEqual([15, 15]);
    expect((await getPendingDeductions(SHOP, "product")).get(PRODUCT)).toBe(-5);
  });

  it("a SYNCED entry no longer adjusts anything (the server figure already includes it)", async () => {
    setup();
    await move({ movement_type: "RESTOCK", quantity: 5 });
    await db.sync_queue.update(queue()[0].id as string, { status: "synced" });
    await restart({ product: 15 });
    expect([
      row("products", PRODUCT)?.quantity,
      level(R1, PRODUCT, null),
    ]).toEqual([15, 15]);
  });

  it("existing sale, legacy movement and transfer deductions are unchanged", async () => {
    setup();
    await seedQueue(
      entry({
        id: "s1",
        command: "RECORD_SALE",
        payload: {
          items: [{ product_id: PRODUCT, variant_id: null, quantity: 3 }],
        },
      }),
      entry({
        id: "m1",
        command: "RECORD_STOCK_MOVEMENT",
        payload: { movement: { product_id: PRODUCT, type: "IN", delta: 4 } },
      }),
      entry({
        id: "t1",
        command: "TRANSFER_STOCK",
        payload: {
          transfer: {
            sourceProductId: PRODUCT,
            variantId: null,
            quantity: 2,
            destShopId: "other-shop",
          },
        },
      }),
    );
    // sale -3, IN +4, cross-shop transfer -2 => owed to the server figure: 3 - 4 + 2 = 1
    expect((await getPendingDeductions(SHOP, "product")).get(PRODUCT)).toBe(1);
  });
});

describe("multiple pending movements on the same product, size and room", () => {
  it("totals and levels agree after several movements AND after a restart", async () => {
    setup();
    await move({ movement_type: "RESTOCK", quantity: 5 });
    await move({ movement_type: "LOSS", quantity: 3 });
    await move({ movement_type: "RECEIVE", quantity: 2 });
    await move({
      product_id: SIZED,
      variant_id: SIZE,
      movement_type: "RESTOCK",
      quantity: 4,
    });
    await move({
      product_id: SIZED,
      variant_id: SIZE,
      movement_type: "ADJUSTMENT_OUT",
      quantity: 1,
    });
    const live = [
      row("products", PRODUCT)?.quantity,
      level(R1, PRODUCT, null),
      row("product_variants", SIZE)?.quantity,
      level(R1, SIZED, SIZE),
    ];
    expect(live).toEqual([14, 14, 11, 11]);
    await restart({});
    expect([
      row("products", PRODUCT)?.quantity,
      level(R1, PRODUCT, null),
      row("product_variants", SIZE)?.quantity,
      level(R1, SIZED, SIZE),
    ]).toEqual(live);
  });

  it("an OUT queued after a drained level replays clamped, and the reseed refreshes the recorded delta", async () => {
    setup();
    await move({ movement_type: "LOSS", quantity: 99 }); // really moves -10
    await restart({ product: 4, levelProduct: 4 }); // meanwhile the server figure fell to 4
    expect(level(R1, PRODUCT, null)).toBe(0);
    const applied = payloadOf(0).__appliedDeltas as Array<{
      kind: string;
      delta: number;
    }>;
    expect(applied.find((d) => d.kind === "level")?.delta).toBe(-4); // what it REALLY removes against this baseline
    expect(applied.find((d) => d.kind === "product")?.delta).toBe(-10); // the recorded product delta is kept
  });
});

describe("permanent rejection, discard", () => {
  async function rejected(i = 0) {
    const e = queue()[i];
    await db.sync_queue.update(e.id as string, {
      status: "failed",
      error: "Reason is too long (max 500 characters)",
      attempts: 1,
    }); // a proven refusal (depends only on the payload), so the discard needs no server answer
    return e.id as string;
  }

  it("a rejected entry stays in the failed list and its effect stays visible until the user discards it", async () => {
    setup();
    await move({ movement_type: "RESTOCK", quantity: 5 });
    const id = await rejected();
    expect(queueRow(id)).toMatchObject({ status: "failed" });
    await restart({ product: 10 });
    expect([
      row("products", PRODUCT)?.quantity,
      level(R1, PRODUCT, null),
      queueRow(id)?.status,
    ]).toEqual([15, 15, "failed"]);
  });

  it("discard reverses the total AND the level exactly once; a repeated discard changes nothing", async () => {
    setup();
    await move({ movement_type: "RESTOCK", quantity: 5 });
    const id = await rejected();
    expect(await discardFailedCommand(SHOP, id)).toEqual({ discarded: true });
    expect([
      row("products", PRODUCT)?.quantity,
      level(R1, PRODUCT, null),
      queueRow(id),
    ]).toEqual([10, 10, undefined]);
    expect(await discardFailedCommand(SHOP, id)).toEqual({ discarded: false });
    await clearFailed(SHOP);
    expect([
      row("products", PRODUCT)?.quantity,
      level(R1, PRODUCT, null),
    ]).toEqual([10, 10]);
  });

  it("discard works for a SIZE movement and leaves the parent alone", async () => {
    setup();
    await move({
      product_id: SIZED,
      variant_id: SIZE,
      movement_type: "RESTOCK",
      quantity: 5,
    });
    await discardFailedCommand(SHOP, await rejected());
    expect([
      row("product_variants", SIZE)?.quantity,
      level(R1, SIZED, SIZE),
      row("products", SIZED)?.quantity,
    ]).toEqual([8, 8, 0]);
  });

  it("discard after a CLAMPED OUT restores exactly what was removed (not the requested quantity)", async () => {
    setup();
    await move({ movement_type: "LOSS", quantity: 99 });
    await discardFailedCommand(SHOP, await rejected());
    expect([
      row("products", PRODUCT)?.quantity,
      level(R1, PRODUCT, null),
    ]).toEqual([10, 10]);
  });

  it("discarding one of several movements reverses only that one", async () => {
    setup();
    await move({ movement_type: "RESTOCK", quantity: 5 });
    await move({ movement_type: "RESTOCK", quantity: 7 });
    await discardFailedCommand(SHOP, await rejected(0));
    expect([
      row("products", PRODUCT)?.quantity,
      level(R1, PRODUCT, null),
      queue().length,
    ]).toEqual([17, 17, 1]);
  });

  it("discard AFTER a restart reverses exactly the pending effect (no double reversal, no leftover)", async () => {
    setup();
    await move({ movement_type: "RESTOCK", quantity: 5 });
    await restart({ product: 10 });
    expect([
      row("products", PRODUCT)?.quantity,
      level(R1, PRODUCT, null),
    ]).toEqual([15, 15]);
    await discardFailedCommand(SHOP, await rejected());
    expect([
      row("products", PRODUCT)?.quantity,
      level(R1, PRODUCT, null),
    ]).toEqual([10, 10]);
    await restart({ product: 10 }); // and a later reseed has nothing left to replay
    expect([
      row("products", PRODUCT)?.quantity,
      level(R1, PRODUCT, null),
    ]).toEqual([10, 10]);
  });

  it("clearFailed discards every failed movement once, sale/transfer/restock entries are handled by their own deltas", async () => {
    setup();
    await move({ movement_type: "RESTOCK", quantity: 5 });
    await move({
      product_id: SIZED,
      variant_id: SIZE,
      movement_type: "LOSS",
      quantity: 3,
    });
    // entries the server refused with a PROVEN refusal (an unknown outcome is resolved by asking the server, see unknownOutcomeMovements.test.tsx)
    for (const e of queue())
      await db.sync_queue.update(
        e.id as string,
        {
          status: "failed",
          error: "Reason is too long (max 500 characters)",
          attempts: 1,
          failure_kind: "refused",
          attempt_settled: true,
        } as never,
      );
    await clearFailed(SHOP);
    await clearFailed(SHOP);
    expect([
      row("products", PRODUCT)?.quantity,
      level(R1, PRODUCT, null),
      row("product_variants", SIZE)?.quantity,
      level(R1, SIZED, SIZE),
      queue().length,
    ]).toEqual([10, 10, 8, 8, 0]);
  });

  it("the legacy restock entry keeps the deltas IT recorded (the reseed does not rewrite them)", async () => {
    setup();
    const recorded = [
      { kind: "product", productId: PRODUCT, delta: 4 },
      {
        kind: "level",
        shopId: SHOP,
        roomId: R1,
        productId: PRODUCT,
        variantId: null,
        delta: 4,
      },
    ];
    await seedQueue(
      entry({
        id: "legacy",
        command: "RECORD_STOCK_MOVEMENT",
        payload: {
          movement: {
            product_id: PRODUCT,
            location_id: R1,
            type: "IN",
            delta: 4,
          },
          __localDeltaApplied: true,
          __appliedDeltas: recorded,
        },
      }),
    );
    await restart({ product: 10 });
    expect(
      (queueRow("legacy")?.payload as Record<string, unknown>).__appliedDeltas,
    ).toEqual(recorded);
    expect([
      row("products", PRODUCT)?.quantity,
      level(R1, PRODUCT, null),
    ]).toEqual([14, 14]);
  });
});
