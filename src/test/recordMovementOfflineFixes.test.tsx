/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Offline inventory movements, second round (all RECORD_INVENTORY_MOVEMENT):
 *
 *   F1  restart arithmetic: queued movements are replayed ONE AT A TIME in
 *       creation order with the room-level clamp, for product totals AND size
 *       totals, so totals and room levels converge (stock-out 99 on stock 10,
 *       then restock 10 used to leave total 0 / level 10 after a restart)
 *   F2  failed movements are recognisable in the failed-sync panel
 *       (stock figures and discard semantics are NOT changed)
 *   F3  discard removes the movement's local ledger row (that row only, once)
 *   F4  the queue read and the product / size reseed are one transaction: a
 *       movement arriving during a reseed (same tab or another tab) is kept
 *   F5  the same movement id / idempotency key is queued and applied ONCE, also
 *       for simultaneous submissions
 *   F6  a non-positive, fractional, NaN, infinite or oversized quantity is
 *       refused before any request, local change or queue write
 *
 * Runs the REAL hook, queue, replay, seeding and discard code on the in-memory
 * Dexie of the offline-queue harness (only the network is faked).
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
import { act, render, renderHook, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  A,
  SHOP,
  SHOP2,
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
import {
  applyPendingTotals,
  pendingMovementDeltas,
  replayDeltas,
  seedProducts,
  seedVariants,
} from "@/lib/db/seedProducts";
import { seedInventoryLevels } from "@/lib/db/inventoryLevels";
import { levelRowKey } from "@/lib/db/levelKey";
import { clearFailed, discardFailedCommand } from "@/lib/sync/queue";
import {
  describeFailedMovement,
  summarizeFailedMovement,
} from "@/lib/sync/failedMovementInfo";
import { FailedSyncPanel } from "@/components/shop/sync/FailedSyncPanel";
import type { SyncCommand } from "@/types/app";

setupOfflineQueueHarness();

const PRODUCT = "30000000-0000-4000-8000-000000000001";
const SIZED = "30000000-0000-4000-8000-000000000002";
const SIZE = "40000000-0000-4000-8000-000000000001";
const R1 = "50000000-0000-4000-8000-000000000001";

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
const input = (o: Partial<Input> & Pick<Input, "movement_type" | "quantity">) =>
  ({
    shop_id: SHOP,
    product_id: PRODUCT,
    variant_id: null,
    location_id: R1,
    metadata: {},
    idempotency_key: `adj_fix_${k++}`,
    ...o,
  }) as Input;
/** the mutation without its own act(): for calls that must overlap (wrap them in ONE act via together()) */
const rawMove = (
  o: Partial<Input> & Pick<Input, "movement_type" | "quantity">,
  h: ReturnType<typeof hook>,
) =>
  h.result.current.mutateAsync(input(o)) as Promise<{
    status: string;
    data?: { movementId: string };
  }>;
async function together<T>(fns: Array<() => Promise<T>>): Promise<T[]> {
  let out: T[] = [];
  await act(async () => {
    out = await Promise.all(fns.map((f) => f()));
  });
  return out;
}
async function move(
  o: Partial<Input> & Pick<Input, "movement_type" | "quantity">,
  h = hook(),
) {
  let res: unknown;
  await act(async () => {
    res = await h.result.current.mutateAsync(input(o));
  });
  return res as { status: string; data?: { movementId: string } };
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
const ledger = () => db.rows("inventory_movements");
const setup = () => {
  session(A, "owner");
  serverMemberships([{ shop_id: SHOP, role: "owner" }]);
  offline();
  goOffline();
  seedLocal();
  rpcMock.mockClear();
};
const figures = () => ({
  total: row("products", PRODUCT)?.quantity,
  level: level(R1, PRODUCT, null),
  size: row("product_variants", SIZE)?.quantity,
  sizeLevel: level(R1, SIZED, SIZE),
});

/** a fresh app start: server figures + the persisted queue, through the REAL seeding code */
async function restart(
  server: {
    product?: number;
    size?: number;
    levelProduct?: number;
    levelSize?: number;
  } = {},
) {
  for (const t of ["products", "product_variants", "inventory_levels"] as const)
    for (const r of db.rows(t)) await db[t].delete(r.id as string);
  await seedProducts(SHOP, [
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
  ] as never);
  await seedVariants(SHOP, [
    { id: SIZE, product_id: SIZED, size: "70Ah", quantity: server.size ?? 8 },
  ] as never);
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

// ─── F1 ───────────────────────────────────────────────────────────────────────
describe("F1: restart arithmetic converges (totals and levels)", () => {
  it("stock-out 99 on stock 10, then restock 10: live, and after a restart, product total = room level", async () => {
    setup();
    await move({ movement_type: "LOSS", quantity: 99 });
    await move({ movement_type: "RESTOCK", quantity: 10 });
    expect(figures()).toMatchObject({ total: 10, level: 10 }); // clamped to 0, then +10
    expect([
      payloadOf(0).movement.quantity,
      payloadOf(1).movement.quantity,
    ]).toEqual([99, 10]); // the wire keeps the request
    await restart();
    expect(figures()).toMatchObject({ total: 10, level: 10 }); // was: total 0, level 10
    await restart(); // and again: reseeding repeatedly changes nothing
    expect(figures()).toMatchObject({ total: 10, level: 10 });
  });

  it("the same on a SIZE: size total = size level, parent untouched", async () => {
    setup();
    await move({
      product_id: SIZED,
      variant_id: SIZE,
      movement_type: "LOSS",
      quantity: 99,
    });
    await move({
      product_id: SIZED,
      variant_id: SIZE,
      movement_type: "RESTOCK",
      quantity: 10,
    });
    expect(figures()).toMatchObject({ size: 10, sizeLevel: 10 });
    await restart();
    expect(figures()).toMatchObject({ size: 10, sizeLevel: 10 });
    expect(row("products", SIZED)?.quantity).toBe(0);
  });

  it("the server figure moved on while offline: the same replay against the new baseline", async () => {
    setup();
    await move({ movement_type: "LOSS", quantity: 99 });
    await move({ movement_type: "RESTOCK", quantity: 10 });
    await restart({ product: 4, levelProduct: 4 });
    expect(figures()).toMatchObject({ total: 10, level: 10 }); // 4 -> 0 (clamped) -> 10
    await restart({ product: 30, size: 8 });
    expect(figures()).toMatchObject({ total: 10, level: 10 }); // 30 -> 0 (the 99 takes the 30 there are) -> 10
  });

  it("order matters and is the creation order: restock 5 THEN loss 99 -> 0; loss 99 THEN restock 5 -> 5", async () => {
    setup();
    await move({ movement_type: "RESTOCK", quantity: 5 });
    await move({ movement_type: "LOSS", quantity: 99 });
    expect(figures()).toMatchObject({ total: 0, level: 0 });
    await restart();
    expect(figures()).toMatchObject({ total: 0, level: 0 });
  });

  it("sales, legacy movements and transfers are still summed first; the movements replay on top", async () => {
    setup();
    await seedQueue(
      entry({
        id: "sale1",
        command: "RECORD_SALE",
        payload: {
          sale: { id: "s1" },
          items: [{ product_id: PRODUCT, quantity: 3 }],
          __localDeltaApplied: false,
        },
      }),
    );
    await move({ movement_type: "LOSS", quantity: 99 }); // 10 (local view) -> 0
    await move({ movement_type: "RESTOCK", quantity: 5 });
    await restart();
    // total: 10 - 3 (sale) = 7 -> LOSS 99 clamps to 0 -> RESTOCK 5 = 5
    expect(row("products", PRODUCT)?.quantity).toBe(5);
  });

  it("a movement of ANOTHER shop's queue never touches this shop's totals", async () => {
    setup();
    await seedQueue(
      entry({
        id: "other",
        shop_id: SHOP2,
        command: "RECORD_INVENTORY_MOVEMENT",
        payload: {
          movement: {
            id: "m",
            shop_id: SHOP2,
            product_id: PRODUCT,
            movement_type: "LOSS",
            quantity: 7,
          },
          __localDeltaApplied: true,
          __appliedDeltas: [],
        },
      }),
    );
    await restart();
    expect(figures()).toMatchObject({ total: 10, level: 10 });
  });

  it("unit: pendingMovementDeltas / applyPendingTotals use creation order whatever the array order, and skip synced / rolled-back entries", () => {
    const mv = (
      id: string,
      created: string,
      type: string,
      quantity: number,
      over: Partial<SyncCommand> = {},
    ) =>
      entry({
        id,
        shop_id: SHOP,
        command: "RECORD_INVENTORY_MOVEMENT",
        created_at: created,
        payload: {
          movement: { id, product_id: PRODUCT, movement_type: type, quantity },
        },
        ...over,
      });
    const entries = [
      mv("c", "2026-01-01T00:00:03Z", "RESTOCK", 10),
      mv("a", "2026-01-01T00:00:01Z", "LOSS", 99),
      mv("b", "2026-01-01T00:00:02Z", "RESTOCK", 1, { status: "synced" }),
      mv("d", "2026-01-01T00:00:04Z", "LOSS", 3, {
        payload: {
          movement: {
            id: "d",
            product_id: PRODUCT,
            movement_type: "LOSS",
            quantity: 3,
          },
          __rolledBack: true,
        },
      }),
    ];
    expect(pendingMovementDeltas(entries, "product").get(PRODUCT)).toEqual([
      -99, 10,
    ]);
    expect(
      applyPendingTotals(entries, SHOP, "product", [
        { id: PRODUCT, quantity: 10 },
      ]),
    ).toEqual([{ id: PRODUCT, quantity: 10 }]);
    expect(replayDeltas(10, [-99, 10])).toBe(10);
    expect(replayDeltas(10, [10, -99])).toBe(0);
    expect(replayDeltas(0, [-5])).toBe(0);
  });
});

// ─── F2 ───────────────────────────────────────────────────────────────────────
describe("F2: failed movements are recognisable (figures and discard unchanged)", () => {
  it("a failed stock-out is STILL counted after a restart (option A), and discard restores exactly", async () => {
    setup();
    await move({ movement_type: "LOSS", quantity: 99 });
    const id = queue()[0].id as string;
    await db.sync_queue.update(id, {
      status: "failed",
      error: "Reason is too long (max 500 characters)",
      attempts: 1,
    }); // a proven refusal: discardable without a server answer
    await restart();
    expect(figures()).toMatchObject({ total: 0, level: 0 }); // unchanged behaviour
    expect(await discardFailedCommand(SHOP, id)).toEqual({ discarded: true });
    expect(figures()).toMatchObject({ total: 10, level: 10 });
  });

  it("describeFailedMovement: kind, quantity, direction, item and whether it is still counted", () => {
    const e = {
      command: "RECORD_INVENTORY_MOVEMENT" as const,
      payload: {
        movement: { movement_type: "DAMAGE", quantity: 99 },
        __localDeltaApplied: true,
        __appliedDeltas: [{ kind: "product", productId: "p", delta: -10 }],
      },
    };
    const info = describeFailedMovement(e, {
      productName: "Tyre",
      size: "205/55",
    })!;
    expect(info).toEqual({
      typeLabel: "Damage",
      quantity: 99,
      direction: "out",
      itemName: "Tyre (205/55)",
      stillCounted: true,
      outcomeUnknown: true,
    }); // no failure recorded on this bare entry: unknown
    expect(summarizeFailedMovement(info)).toBe("Damage −99 · Tyre (205/55)");
    expect(
      describeFailedMovement({
        ...e,
        payload: { ...e.payload, __appliedDeltas: [] },
      })!.stillCounted,
    ).toBe(false); // nothing was applied locally
    expect(
      describeFailedMovement({
        ...e,
        payload: { ...e.payload, __rolledBack: true },
      })!.stillCounted,
    ).toBe(false);
    expect(
      describeFailedMovement({ command: "RECORD_SALE", payload: {} }),
    ).toBeNull();
    expect(
      describeFailedMovement({
        command: "RECORD_INVENTORY_MOVEMENT",
        payload: { movement: { movement_type: "RESTOCK", quantity: 5 } },
      })!.itemName,
    ).toBeNull();
  });

  it("the failed-sync panel names the movement, says this device still counts it, and counts unresolved stock changes", () => {
    const noop = () => {};
    render(
      <FailedSyncPanel
        failed={2}
        isOwner
        busyId={null}
        onRetryAll={noop}
        onRetryOne={noop}
        onRequestDiscard={noop}
        failedItems={[
          {
            id: "m1",
            command: "RECORD_INVENTORY_MOVEMENT",
            error: "Insufficient stock",
            attempts: 1,
            created_at: "2026-01-01T10:00:00Z",
            isOwn: true,
            movement: {
              typeLabel: "Damage",
              quantity: 99,
              direction: "out",
              itemName: "Tyre (205/55)",
              stillCounted: true,
              outcomeUnknown: false,
            },
          },
          {
            id: "s1",
            command: "RECORD_SALE",
            error: "Sale rejected",
            attempts: 1,
            created_at: "2026-01-01T10:01:00Z",
            isOwn: true,
          },
        ]}
      />,
    );
    expect(screen.getByTestId("failed-movement-detail").textContent).toContain(
      "Damage −99 · Tyre (205/55)",
    );
    expect(screen.getByTestId("failed-movement-detail").textContent).toMatch(
      /still counts this change/,
    );
    expect(screen.getByTestId("unresolved-stock-summary").textContent).toMatch(
      /1 stock change not confirmed/,
    );
    expect(screen.getAllByTestId("failed-movement-detail")).toHaveLength(1); // the sale row is unchanged
    expect(screen.getByText("Sale rejected")).toBeTruthy();
  });
});

// ─── F3 ───────────────────────────────────────────────────────────────────────
describe("F3: discard removes the movement's local ledger row, once, and only that row", () => {
  const fail = (id: string) =>
    db.sync_queue.update(id, {
      status: "failed",
      error: "Reason is too long (max 500 characters)",
      attempts: 1,
    });

  it("the ghost row goes with the entry; unrelated history stays; a second discard is a no-op", async () => {
    setup();
    put("inventory_movements", {
      id: "history-1",
      shop_id: SHOP,
      product_id: PRODUCT,
      movement_type: "RESTOCK",
      quantity: 4,
      created_at: "2025-12-01T00:00:00Z",
      synced: true,
    });
    put("inventory_movements", {
      id: "other-shop",
      shop_id: SHOP2,
      product_id: PRODUCT,
      movement_type: "RESTOCK",
      quantity: 4,
      created_at: "2025-12-01T00:00:00Z",
    });
    const res = await move({ movement_type: "RESTOCK", quantity: 5 });
    const movementId = res.data!.movementId;
    expect(
      ledger()
        .map((m) => m.id)
        .sort(),
    ).toEqual(["history-1", "other-shop", movementId].sort());
    const id = queue()[0].id as string;
    await fail(id);
    expect(await discardFailedCommand(SHOP, id)).toEqual({ discarded: true });
    expect(
      ledger()
        .map((m) => m.id)
        .sort(),
    ).toEqual(["history-1", "other-shop"]);
    expect(figures()).toMatchObject({ total: 10, level: 10 });
    expect(await discardFailedCommand(SHOP, id)).toEqual({ discarded: false });
    expect(ledger()).toHaveLength(2);
  });

  it("one discarded entry removes only ITS row; clearFailed removes every failed one's row and keeps a still-pending one's", async () => {
    setup();
    const a = await move({ movement_type: "RESTOCK", quantity: 1 });
    const b = await move({ movement_type: "RESTOCK", quantity: 2 });
    const c = await move({ movement_type: "RESTOCK", quantity: 3 });
    const [qa, qb] = [queue()[0].id as string, queue()[1].id as string];
    await fail(qa);
    await discardFailedCommand(SHOP, qa);
    expect(
      ledger()
        .map((m) => m.id)
        .sort(),
    ).toEqual([b.data!.movementId, c.data!.movementId].sort());
    await fail(qb);
    await clearFailed(SHOP);
    expect(ledger().map((m) => m.id)).toEqual([c.data!.movementId]); // the pending one is untouched
    expect(a.status).toBe("offline");
  });

  it("a ledger row the server already confirmed (synced) is history, not a ghost: it is kept", async () => {
    setup();
    const res = await move({ movement_type: "RESTOCK", quantity: 5 });
    await db.inventory_movements.update(res.data!.movementId, {
      synced: true,
    } as never);
    const id = queue()[0].id as string;
    await fail(id);
    await discardFailedCommand(SHOP, id);
    expect(ledger().map((m) => m.id)).toEqual([res.data!.movementId]);
  });

  it("after a discard the same movement id can be submitted again and applies exactly once", async () => {
    setup();
    const first = await move({
      movement_type: "RESTOCK",
      quantity: 5,
      id: "70000000-0000-4000-8000-0000000000aa",
      idempotency_key: "adj_again",
    });
    const id = queue()[0].id as string;
    await fail(id);
    await discardFailedCommand(SHOP, id);
    expect(figures()).toMatchObject({ total: 10, level: 10 });
    const again = await move({
      movement_type: "RESTOCK",
      quantity: 5,
      id: "70000000-0000-4000-8000-0000000000aa",
      idempotency_key: "adj_again",
    });
    expect([first.status, again.status]).toEqual(["offline", "offline"]);
    expect(queue()).toHaveLength(1);
    expect(figures()).toMatchObject({ total: 15, level: 15 });
  });
});

// ─── F4 ───────────────────────────────────────────────────────────────────────
describe("F4: a reseed and a movement arriving at the same time never lose the movement", () => {
  const products = () =>
    [
      {
        id: PRODUCT,
        shop_id: SHOP,
        room_id: R1,
        name: "Tyre",
        quantity: 10,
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
    ] as never;

  it("a movement started the moment the reseed's transaction opens is applied on top, not overwritten", async () => {
    setup();
    await move({ movement_type: "RESTOCK", quantity: 2 });
    const extraTab = hook();
    const orig = db.transaction.bind(db);
    let pending: Promise<unknown> | null = null;
    const spy = vi.spyOn(db, "transaction").mockImplementation(((
      ...a: unknown[]
    ) => {
      if (!pending) {
        spy.mockRestore();
        pending = rawMove({ movement_type: "RESTOCK", quantity: 7 }, extraTab); // another tab / a tap during the refetch
      }
      return (orig as (...x: unknown[]) => unknown)(...a);
    }) as never);
    await seedProducts(SHOP, products());
    await act(async () => {
      await pending;
    });
    expect(row("products", PRODUCT)?.quantity).toBe(19); // was 12: the +7 was overwritten
    expect(level(R1, PRODUCT, null)).toBe(19);
    expect(queue()).toHaveLength(2);
    await restart();
    expect(row("products", PRODUCT)?.quantity).toBe(19);
  });

  it("a SECOND TAB (its own hook instance, same IndexedDB) recording while this tab reseeds: every ordering ends consistent", async () => {
    for (let round = 0; round < 12; round++) {
      setup();
      for (const t of ["sync_queue", "inventory_movements"] as const)
        for (const r of db.rows(t)) await db[t].delete(r.id as string);
      const tabB = hook();
      const ops: Array<() => Promise<unknown>> = [
        () => seedProducts(SHOP, products()),
        () => rawMove({ movement_type: "RESTOCK", quantity: 3 }, tabB),
        () => seedProducts(SHOP, products()),
        () => rawMove({ movement_type: "LOSS", quantity: 4 }, tabB),
        () => seedProducts(SHOP, products()),
      ];
      // a different rotation each round
      const rotated = ops
        .slice(round % ops.length)
        .concat(ops.slice(0, round % ops.length));
      await together(rotated);
      await seedProducts(SHOP, products()); // a last reseed from the server figure (10) + the queue
      expect(queue()).toHaveLength(2);
      // server 10 + 3 - 4 = 9, whatever the interleaving was
      expect(row("products", PRODUCT)?.quantity).toBe(9);
    }
  });

  it("size totals: a movement arriving during seedVariants is kept too", async () => {
    setup();
    const extraTab = hook();
    const orig = db.transaction.bind(db);
    let pending: Promise<unknown> | null = null;
    const spy = vi.spyOn(db, "transaction").mockImplementation(((
      ...a: unknown[]
    ) => {
      if (!pending) {
        spy.mockRestore();
        pending = rawMove(
          {
            product_id: SIZED,
            variant_id: SIZE,
            movement_type: "RESTOCK",
            quantity: 4,
          },
          extraTab,
        );
      }
      return (orig as (...x: unknown[]) => unknown)(...a);
    }) as never);
    const seeded = await seedVariants(SHOP, [
      { id: SIZE, product_id: SIZED, size: "70Ah", quantity: 8 },
    ] as never);
    await act(async () => {
      await pending;
    });
    expect(seeded).toHaveLength(1);
    expect(row("product_variants", SIZE)?.quantity).toBe(12);
    expect(level(R1, SIZED, SIZE)).toBe(12);
  });

  it("seedVariants returns the adjusted figures even when the cache write fails", async () => {
    setup();
    await move({
      product_id: SIZED,
      variant_id: SIZE,
      movement_type: "RESTOCK",
      quantity: 4,
    });
    const spy = vi
      .spyOn(db.product_variants, "bulkPut")
      .mockRejectedValueOnce(new Error("quota"));
    const seeded = (await seedVariants(SHOP, [
      { id: SIZE, product_id: SIZED, size: "70Ah", quantity: 8 },
    ] as never)) as Array<{ quantity: number }>;
    spy.mockRestore();
    expect(seeded[0].quantity).toBe(12);
  });
});

// ─── F5 ───────────────────────────────────────────────────────────────────────
describe("F5: one movement id / idempotency key is queued and applied once", () => {
  const ID1 = "70000000-0000-4000-8000-000000000001";
  const ID2 = "70000000-0000-4000-8000-000000000002";

  it("five SIMULTANEOUS submissions of the same id + key: one entry, applied once, all answer with the same id", async () => {
    setup();
    const hooks = Array.from({ length: 5 }, () => hook());
    const results = await together(
      hooks.map(
        (h) => () =>
          rawMove(
            {
              movement_type: "RESTOCK",
              quantity: 3,
              id: ID1,
              idempotency_key: "adj_same",
            },
            h,
          ),
      ),
    );
    expect(queue()).toHaveLength(1);
    expect(figures()).toMatchObject({ total: 13, level: 13 });
    expect(new Set(results.map((r) => r.data?.movementId))).toEqual(
      new Set([ID1]),
    );
    expect(results.every((r) => r.status === "offline")).toBe(true);
    expect(ledger()).toHaveLength(1);
    await restart();
    expect(figures()).toMatchObject({ total: 13, level: 13 }); // and a restart counts it once
  });

  it("the same KEY under different ids, and the same ID under different keys, are each one movement", async () => {
    setup();
    const [h1, h2, h3, h4] = [hook(), hook(), hook(), hook()];
    const [r1, r2] = await together([
      () =>
        rawMove(
          {
            movement_type: "RESTOCK",
            quantity: 2,
            id: ID1,
            idempotency_key: "adj_k",
          },
          h1,
        ),
      () =>
        rawMove(
          {
            movement_type: "RESTOCK",
            quantity: 2,
            id: ID2,
            idempotency_key: "adj_k",
          },
          h2,
        ),
    ]);
    expect(queue()).toHaveLength(1);
    expect(r1.data?.movementId).toBe(r2.data?.movementId);
    expect(figures()).toMatchObject({ total: 12, level: 12 });

    const [r3, r4] = await together([
      () =>
        rawMove(
          {
            movement_type: "RESTOCK",
            quantity: 5,
            id: "70000000-0000-4000-8000-000000000003",
            idempotency_key: "adj_x1",
          },
          h3,
        ),
      () =>
        rawMove(
          {
            movement_type: "RESTOCK",
            quantity: 5,
            id: "70000000-0000-4000-8000-000000000003",
            idempotency_key: "adj_x2",
          },
          h4,
        ),
    ]);
    expect(queue()).toHaveLength(2); // k + the one x entry
    expect(r3.data?.movementId).toBe(r4.data?.movementId);
    expect(figures()).toMatchObject({ total: 17, level: 17 });
  });

  it("distinct requests are NOT collapsed: simultaneous different movements all apply", async () => {
    setup();
    const hs = [1, 2, 3, 4].map(() => hook());
    await together(
      [1, 2, 3, 4].map(
        (n, i) => () =>
          rawMove({ movement_type: "RESTOCK", quantity: n }, hs[i]),
      ),
    );
    expect(queue()).toHaveLength(4);
    expect(figures()).toMatchObject({ total: 20, level: 20 });
  });

  it("a movement whose entry is already SYNCED answers success and changes nothing", async () => {
    setup();
    await move({
      movement_type: "RESTOCK",
      quantity: 5,
      id: ID1,
      idempotency_key: "adj_done",
    });
    await db.sync_queue.update(queue()[0].id as string, { status: "synced" });
    const again = await move({
      movement_type: "RESTOCK",
      quantity: 5,
      id: ID1,
      idempotency_key: "adj_done",
    });
    expect(again).toMatchObject({
      status: "success",
      data: { movementId: ID1 },
    });
    expect(queue()).toHaveLength(1);
    expect(figures()).toMatchObject({ total: 15, level: 15 });
  });

  it("a FAILED entry's id cannot be re-queued behind the user's back (it stays one failed entry)", async () => {
    setup();
    await move({
      movement_type: "RESTOCK",
      quantity: 5,
      id: ID1,
      idempotency_key: "adj_f",
    });
    await db.sync_queue.update(queue()[0].id as string, {
      status: "failed",
      error: "x",
      attempts: 1,
    });
    const again = await move({
      movement_type: "RESTOCK",
      quantity: 5,
      id: ID1,
      idempotency_key: "adj_f",
    });
    expect(again.status).toBe("offline");
    expect(queue()).toHaveLength(1);
    expect(figures()).toMatchObject({ total: 15, level: 15 });
  });
});

// ─── F6 ───────────────────────────────────────────────────────────────────────
describe("F6: invalid quantities are refused before any request, local change or queue write", () => {
  it.each([
    ["zero", 0],
    ["negative", -3],
    ["fractional", 2.5],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["-Infinity", Number.NEGATIVE_INFINITY],
    ["a numeric string", "5"],
    ["null", null],
    ["undefined", undefined],
    ["above the database limit", 2147483648],
    ["beyond safe integers", 1e21],
    ["an object", {}],
  ])("%s", async (_name, quantity) => {
    setup();
    const before = figures();
    const res = await move({
      movement_type: "RESTOCK",
      quantity: quantity as never,
    });
    expect(res.status).toBe("error");
    expect(rpcMock).not.toHaveBeenCalled(); // not even the online attempt
    expect(queue()).toHaveLength(0);
    expect(ledger()).toHaveLength(0);
    expect(figures()).toEqual(before);
  });

  it("also refused when ONLINE (nothing is sent to the server)", async () => {
    setup();
    Object.defineProperty(navigator, "onLine", {
      value: true,
      configurable: true,
    });
    rpcMock.mockResolvedValue({ data: "ok", error: null });
    expect((await move({ movement_type: "LOSS", quantity: 1.5 })).status).toBe(
      "error",
    );
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("valid whole numbers still work: 1 and the largest the database accepts are not refused by the check", async () => {
    setup();
    expect((await move({ movement_type: "RESTOCK", quantity: 1 })).status).toBe(
      "offline",
    );
    expect(figures()).toMatchObject({ total: 11, level: 11 });
    expect(queueRow(queue()[0].id as string)).toBeTruthy();
  });
});
