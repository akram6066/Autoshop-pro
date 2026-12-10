/**
 * Uncertain outcomes of offline inventory movements.
 *
 * "failed" does not always mean "the server refused it": when the retries ran out
 * on lost replies the server may have COMMITTED the movement, and an earlier
 * request may even still be committing. A discard reverses local stock, so for an
 * unknown outcome it is decided ONLY by the server's own answer to a replay of the
 * exact original command (same movement id + idempotency key) - never by a clock
 * or by an empty ledger read. These tests run the REAL hook, flush, retry,
 * discard, replay, ledger lookup and reseed code against a small fake server that
 *   - applies a movement at most once per id / idempotency key (like
 *     record_inventory_movement) and answers a replay with success,
 *   - can apply and then lose the reply, refuse, or answer with opaque errors,
 *   - serves a ledger that can be made to fail, be empty, or disagree.
 *
 * Rules under test: definite refusal keeps the old discard; replay success ->
 * marked synced, nothing reversed; replay definite content refusal -> discarded;
 * replay uncertain -> stays failed, stock untouched; the ledger can only confirm.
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
  B,
  SHOP,
  SHOP2,
  db,
  entry,
  queueRow,
  seedQueue,
  sentCommands,
  serverMemberships,
  session,
  setupOfflineQueueHarness,
  put,
} from "@/test/helpers/offlineQueueHarness";
import { mockFrom } from "@/test/helpers/offlineQueueMocks";
import { useRecordInventoryMovement } from "@/hooks/useInventoryMovements";
import { seedProducts, seedVariants } from "@/lib/db/seedProducts";
import { seedInventoryLevels } from "@/lib/db/inventoryLevels";
import { levelRowKey } from "@/lib/db/levelKey";
import { flushQueue } from "@/lib/sync/flush";
import {
  clearFailed,
  discardFailedCommand,
  retryFailedCommand,
  MovementDiscardBlockedError,
  SyncNotAuthorizedError,
} from "@/lib/sync/queue";
import { withFlushLockResult } from "@/lib/sync/flushLock";
import {
  applyFailedResult,
  countFailedAttempt,
  failEntries,
  holdEntries,
  markSynced,
} from "@/lib/sync/flushResults";
import {
  PROVEN_NOT_RECORDED_REFUSALS,
  classifyMovementResult,
  failureKindOf,
  isProvenNotRecordedRefusal,
  isUnknownOutcomeMovement,
  judgeLedgerRows,
  type LedgerRow,
} from "@/lib/sync/movementOutcome";
import {
  DiscardConfirmModal,
  FailedSyncPanel,
} from "@/components/shop/sync/FailedSyncPanel";
import type { SyncCommand } from "@/types/app";

setupOfflineQueueHarness();

const PRODUCT = "30000000-0000-4000-8000-000000000001";
const SIZED = "30000000-0000-4000-8000-000000000002";
const SIZE = "40000000-0000-4000-8000-000000000001";
const R1 = "50000000-0000-4000-8000-000000000001";
const OLD = "2020-01-01T00:00:00.000Z"; // long ago: no attempt can still be running

// ─── the fake server ──────────────────────────────────────────────────────────
interface World {
  ledger: LedgerRow[];
  stock: Map<string, number>;
  applications: number;
  lookups: string[];
  ledgerMode: "ok" | "error" | "throw" | "second-fails" | "empty";
  onLookup?: () => Promise<void>;
  /** runs when a /api/sync request arrives, before the server decides */
  onRequest?: () => Promise<void>;
}
let world: World;

type Command = {
  id: string;
  owner_user_id: string;
  command: string;
  payload: { movement: Record<string, unknown> };
};
function applyCommand(cmd: Command) {
  const m = cmd.payload.movement;
  const key = m.idempotency_key as string;
  const existing = world.ledger.find(
    (r) =>
      r.id === m.id || (r.shop_id === m.shop_id && r.idempotency_key === key),
  );
  if (existing) {
    return existing.performed_by === cmd.owner_user_id
      ? { id: cmd.id, success: true } // replay: idempotent success, nothing applied again
      : {
          id: cmd.id,
          success: false,
          error:
            "Sync conflict: this stock movement id is already used by another shop or user. The movement was not recorded.",
        };
  }
  const type = String(m.movement_type).toUpperCase();
  const q = Number(m.quantity);
  const out = ["LOSS", "DAMAGE", "ADJUSTMENT_OUT"].includes(type);
  const itemKey = (m.variant_id as string) || (m.product_id as string);
  const have = world.stock.get(itemKey) ?? 0;
  if (out && have < q)
    return {
      id: cmd.id,
      success: false,
      error: `Insufficient stock (available: ${have}, requested: ${q})`,
    };
  world.stock.set(itemKey, have + (out ? -q : q));
  world.applications++;
  world.ledger.push({
    id: m.id as string,
    shop_id: m.shop_id as string,
    product_id: m.product_id as string,
    variant_id: (m.variant_id as string) || null,
    movement_type: type,
    quantity: out ? -q : q,
    idempotency_key: key,
    performed_by: cmd.owner_user_id,
  });
  return { id: cmd.id, success: true };
}

const PROVEN_REFUSAL = "Reason is too long (max 500 characters)";
const STOCK_REFUSAL = "Insufficient stock (available: 3, requested: 5)";
type Mode =
  | "ok"
  | "apply-lose"
  | "lose"
  | "apply-network"
  | "refuse" // a PROVEN refusal (depends only on the payload)
  | "refuse-stock" // "Insufficient stock": true only as of now
  | "http500"
  | "unauth"
  | "transient"
  | "opaque";
/** the Nth /api/sync request behaves like plan[N] (the last entry repeats) */
function serverFetch(plan: Mode[]) {
  let n = 0;
  vi.mocked(global.fetch).mockImplementation((async (
    _url: unknown,
    init: RequestInit,
  ) => {
    const mode = plan[Math.min(n++, plan.length - 1)];
    if (world.onRequest) await world.onRequest();
    const commands = JSON.parse(String(init.body)).commands as Command[];
    const answer = (r: Record<string, unknown>) =>
      ({
        ok: true,
        status: 200,
        json: async () => ({
          results: commands.map((c) => ({ id: c.id, success: false, ...r })),
        }),
      }) as Response;
    if (mode === "http500")
      return {
        ok: false,
        status: 500,
        json: async () => ({}),
      } as unknown as Response;
    if (mode === "unauth")
      return answer({ code: "not_authorized", error: "Not authorized" });
    if (mode === "transient")
      return answer({ transient: true, error: "RPC timeout" });
    if (mode === "opaque")
      return answer({ error: "Inventory movement could not be recorded" });
    const unreadable = {
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError("Unexpected token < in JSON");
      },
    } as unknown as Response;
    if (mode === "lose") return unreadable;
    if (mode === "refuse") return answer({ error: PROVEN_REFUSAL });
    if (mode === "refuse-stock") return answer({ error: STOCK_REFUSAL });
    const results = commands.map(applyCommand);
    if (mode === "apply-lose") return unreadable;
    if (mode === "apply-network") throw new TypeError("Failed to fetch");
    return {
      ok: true,
      status: 200,
      json: async () => ({ results }),
    } as Response;
  }) as never);
}

function ledgerBuilder() {
  const filters: Record<string, unknown> = {};
  const call = world.lookups.length;
  world.lookups.push("");
  const b = {
    select: () => b,
    eq: (col: string, val: unknown) => {
      filters[col] = val;
      return b;
    },
    then: (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) =>
      (async () => {
        world.lookups[call] = JSON.stringify(filters);
        if (world.onLookup) await world.onLookup();
        if (world.ledgerMode === "throw")
          throw new TypeError("Failed to fetch");
        if (world.ledgerMode === "empty") return { data: [], error: null }; // e.g. rows the account cannot see
        if (
          world.ledgerMode === "error" ||
          (world.ledgerMode === "second-fails" &&
            Object.keys(filters).length > 1)
        ) {
          return {
            data: null,
            error: {
              message: "permission denied for table inventory_movements",
            },
          };
        }
        return {
          data: world.ledger
            .filter((r) =>
              Object.entries(filters).every(
                ([k, v]) => (r as unknown as Record<string, unknown>)[k] === v,
              ),
            )
            .map((r) => ({ ...r })),
          error: null,
        };
      })().then(ok, ko),
  };
  return b;
}

// ─── the app side ─────────────────────────────────────────────────────────────
const offline = () =>
  Object.defineProperty(navigator, "onLine", {
    value: false,
    configurable: true,
  });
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
) {
  const h = hook();
  let res: unknown;
  await act(async () => {
    res = await h.result.current.mutateAsync({
      shop_id: SHOP,
      product_id: PRODUCT,
      variant_id: null,
      location_id: R1,
      metadata: {},
      idempotency_key: `adj_unk_${k++}`,
      ...o,
    } as Input);
  });
  return res as { status: string; data?: { movementId: string } };
}
const row = (
  t: "products" | "product_variants" | "inventory_levels",
  id: string,
) => db.rows(t).find((r) => r.id === id) as { quantity: number } | undefined;
const level = (room: string, p: string, v: string | null) =>
  row("inventory_levels", levelRowKey(room, p, v))?.quantity;
const local = () => ({
  total: row("products", PRODUCT)?.quantity,
  level: level(R1, PRODUCT, null),
});
const queue = () =>
  db
    .rows("sync_queue")
    .filter(
      (e) => e.command === "RECORD_INVENTORY_MOVEMENT",
    ) as unknown as SyncCommand[];
const ledgerGhosts = () => db.rows("inventory_movements");

/** the world: an owner, offline-recorded entries, a fake server holding `serverStock` */
function setup(serverStock = 10) {
  session(A, "owner");
  serverMemberships([{ shop_id: SHOP, role: "owner" }]);
  const memberships = mockFrom.getMockImplementation()!;
  world = {
    ledger: [],
    stock: new Map([
      [PRODUCT, serverStock],
      [SIZE, 8],
    ]),
    applications: 0,
    lookups: [],
    ledgerMode: "ok",
  };
  mockFrom.mockImplementation(((table: string) =>
    table === "inventory_movements"
      ? ledgerBuilder()
      : memberships(table)) as never);
  offline();
  rpcMock.mockRejectedValue(new Error("Failed to fetch"));
  seedLocal();
  serverFetch(["ok"]);
}
/** RESTOCK 5 recorded offline: local 10 -> 15 */
async function restock(quantity = 5, o: Partial<Input> = {}) {
  const res = await move({ movement_type: "RESTOCK", quantity, ...o });
  return { movementId: res.data!.movementId, qid: queue().at(-1)!.id };
}
const flush = () => flushQueue(SHOP);
const online = () =>
  Object.defineProperty(navigator, "onLine", {
    value: true,
    configurable: true,
  });
/** the entry as a flush that ran out of retries on lost replies leaves it, `attempt` ms ago */
const exhausted = (qid: string, over: Record<string, unknown> = {}) =>
  db.sync_queue.update(qid, {
    status: "failed",
    attempts: 5,
    error: "Unexpected token < in JSON",
    failure_kind: "unknown",
    last_attempt_at: OLD,
    attempt_settled: false,
    ...over,
  } as never);

async function restart(
  server: { product?: number; levelProduct?: number } = {},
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
    { id: SIZE, product_id: SIZED, size: "70Ah", quantity: 8 },
  ] as never);
  await seedInventoryLevels(SHOP, [
    {
      product_id: PRODUCT,
      variant_id: null,
      room_id: R1,
      quantity: server.levelProduct ?? server.product ?? 10,
    },
    { product_id: SIZED, variant_id: SIZE, room_id: R1, quantity: 8 },
  ]);
}
function events() {
  const seen: Array<{ type: string; shopId?: string }> = [];
  const on = (type: string) => (e: Event) =>
    seen.push({ type, shopId: (e as CustomEvent).detail?.shopId });
  const cleared = on("cleared"),
    reconciled = on("reconciled");
  window.addEventListener("autoshop_sync_cleared", cleared);
  window.addEventListener("autoshop_sync_reconciled", reconciled);
  return {
    seen,
    stop: () => {
      window.removeEventListener("autoshop_sync_cleared", cleared);
      window.removeEventListener("autoshop_sync_reconciled", reconciled);
    },
  };
}
const blockedWith = async (p: Promise<unknown>, reason: string) => {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(MovementDiscardBlockedError);
  expect((err as MovementDiscardBlockedError).reason).toBe(reason);
  return (err as MovementDiscardBlockedError).message;
};

// ─── 1. classification ────────────────────────────────────────────────────────
describe("1. a PROVEN refusal vs an unknown outcome is recorded when an entry fails", () => {
  const mv = (over: Partial<SyncCommand> = {}) =>
    entry({
      id: "m1",
      command: "RECORD_INVENTORY_MOVEMENT",
      user_id: A,
      payload: {
        movement: {
          id: "x",
          product_id: PRODUCT,
          movement_type: "LOSS",
          quantity: 5,
        },
      },
      ...over,
    });

  // The allow-list: refusals that depend on NOTHING but the movement's payload.
  const SAFE = [
    "Invalid movement_type: SALE is recorded by the system and cannot be created here",
    "Invalid movement_type: BOGUS",
    "Reason is too long (max 500 characters)",
    "Invalid reference_type: too long (max 50 characters)",
    "Invalid reference_type: invoice",
    "Invalid reference: a reference id needs a reference_type",
    "Invalid movement: quantity must be a whole number greater than 0",
  ];
  // Everything else is UNRESOLVED. [message, code]
  const UNSAFE: Array<[string, string?]> = [
    // depend on current stock / data: an earlier request may still commit after they change
    ["Insufficient stock (available: 10, requested: 99)"],
    ["Insufficient stock in chosen location (available: 0, requested: 5)"],
    ["Insufficient stock"],
    ["Not enough stock for this sale"], // what the route's friendlyError really sends for "Insufficient stock"
    ["Product not found"],
    ["Variant not found"],
    ["Reference not found"],
    [
      "Choose which size to adjust: this product has sizes, so stock is changed on a size, not on the product",
    ],
    [
      "Choose a location for this movement: this item has no default location and no stock location yet",
    ],
    [
      "Choose a location for this movement: this item has stock in more than one location",
    ],
    ["Location does not belong to this shop", "not_authorized"],
    ["Location does not belong to this shop"],
    ["Invalid movement: the resulting stock would be too large"],
    // depend on another ledger row, which a product / shop hard-delete removes
    [
      "Sync conflict: this stock movement id is already used by another shop or user. The movement was not recorded.",
    ],
    [
      "Sync conflict: this stock movement idempotency key is already used by another user. The movement was not recorded.",
    ],
    [
      "Sync conflict: this stock movement id or key is already used by another movement. The movement was not recorded.",
    ],
    // authorization / membership / session
    ["Not authorized", "not_authorized"],
    ["Not authorized"],
    ["You are not allowed to do this in this shop.", "not_authorized"],
    ["Unauthenticated"],
    ["You are no longer a member of this shop."],
    // payload checks raised BEFORE the function's replay check: not part of the list
    ["Invalid movement: expected a JSON object"],
    ["Movement quantity must be greater than zero"],
    ["Invalid movement: quantity is too large"],
    [
      "Invalid idempotency_key: this form is reserved for system-generated ledger entries.",
    ],
    ["Invalid idempotency_key: too long (max 200 characters)."],
    // opaque / transport
    ["Inventory movement could not be recorded"],
    ["RPC timeout"],
    ["Unexpected token < in JSON"],
    [""],
    // the match is anchored and case-sensitive
    ["xInvalid movement_type: BOGUS"],
    [
      "Invalid movement_type: BOGUS\nInsufficient stock (available: 0, requested: 5)",
    ],
    ["Invalid movement_type:"],
    ["Reason is too long (max 500 characters) and more"],
    ["reason is too long (max 500 characters)"],
    ["Invalid reference_type: " + "x".repeat(101)],
  ];

  it("the allow-list is exactly these five message shapes (a change here needs a review of the proof in movementOutcome.ts)", () => {
    // Fifth shape added with migration 20261204110000: the quantity rule depends on the payload alone
    // and is raised AFTER the replay check (a movement applied earlier still replays as a success).
    expect(PROVEN_NOT_RECORDED_REFUSALS).toHaveLength(5);
  });

  it.each(SAFE)(
    "SAFE %j: classified refused, recorded refused on the first attempt, discardable",
    async (error) => {
      expect(classifyMovementResult({ error })).toBe("refused");
      expect(isProvenNotRecordedRefusal(error)).toBe(true);
      await seedQueue(mv({ status: "pending" }));
      await applyFailedResult(queueRow("m1")!, {
        id: "m1",
        success: false,
        error,
      });
      expect(queueRow("m1")).toMatchObject({
        status: "failed",
        attempts: 1,
        failure_kind: "refused",
        attempt_settled: true,
      });
      expect(failureKindOf(queueRow("m1")!)).toBe("refused");
      expect(isUnknownOutcomeMovement(queueRow("m1")!)).toBe(false);
    },
  );

  it.each(UNSAFE)(
    "UNSAFE %j (code %s): never refused, never discardable without the server proving it",
    async (error, code) => {
      expect(classifyMovementResult({ error, code })).toBe("unknown");
      expect(isProvenNotRecordedRefusal(error)).toBe(false);
      // an entry with no recorded kind, or an old build's wrong "refused", is demoted
      expect(failureKindOf({ attempts: 1, error })).toBe("unknown");
      expect(failureKindOf({ attempts: 5, error })).toBe("unknown");
      expect(
        failureKindOf({ attempts: 1, error, failure_kind: "refused" }),
      ).toBe("unknown");
      await seedQueue(mv({ status: "pending" }));
      await applyFailedResult(queueRow("m1")!, {
        id: "m1",
        success: false,
        error,
        ...(code ? { code } : {}),
      });
      const row = queueRow("m1")!;
      expect(row.failure_kind).not.toBe("refused");
      if (row.status === "failed") {
        expect(row.failure_kind).toBe("unknown");
        expect(isUnknownOutcomeMovement(row)).toBe(true);
      } else {
        expect(row.status).toBe("pending"); // a transient / opaque error is retried, never failed as refused
      }
    },
  );

  it.each([
    ["a code (not_authorized)", { code: "not_authorized" }],
    ["a code (owner_mismatch)", { code: "owner_mismatch" }],
    ["a code (duplicate_key)", { code: "duplicate_key" }],
    ["a transient flag", { transient: true }],
  ])("a SAFE message that comes with %s is still unknown", (_n, extra) => {
    expect(classifyMovementResult({ error: SAFE[2], ...extra })).toBe(
      "unknown",
    );
  });

  it("exhausted retries are unknown even when the last message is on the list", () => {
    expect(
      classifyMovementResult({ error: SAFE[2] }, { exhausted: true }),
    ).toBe("unknown");
  });

  it("failureKindOf: a recorded 'unknown' stays unknown; a recorded 'refused' needs a proven message; no recorded kind uses the message alone", () => {
    expect(
      failureKindOf({ attempts: 1, error: SAFE[2], failure_kind: "unknown" }),
    ).toBe("unknown");
    expect(
      failureKindOf({ attempts: 1, error: SAFE[2], failure_kind: "refused" }),
    ).toBe("refused");
    expect(failureKindOf({ attempts: 5, error: SAFE[2] })).toBe("refused");
    expect(
      failureKindOf({
        attempts: 1,
        error: "Insufficient stock (available: 1, requested: 9)",
        failure_kind: "refused",
      }),
    ).toBe("unknown");
    expect(failureKindOf({ attempts: 1, error: null })).toBe("unknown");
  });

  it("retries that run out on an opaque error are UNKNOWN, and that attempt stays unsettled", async () => {
    await seedQueue(
      mv({
        status: "pending",
        attempts: 4,
        attempt_settled: false,
        last_attempt_at: OLD,
      }),
    );
    await applyFailedResult(queueRow("m1")!, {
      id: "m1",
      success: false,
      error: "Inventory movement could not be recorded",
    });
    expect(queueRow("m1")).toMatchObject({
      status: "failed",
      attempts: 5,
      failure_kind: "unknown",
      attempt_settled: false,
    });
  });

  it("five unreadable replies (chunk errors) end UNKNOWN; a whole-batch 'no longer a member' refusal is UNKNOWN", async () => {
    await seedQueue(
      mv({ status: "pending" }),
      mv({ id: "m2", status: "pending" }),
    );
    for (let i = 0; i < 5; i++)
      await countFailedAttempt([queueRow("m1")!], "Unexpected token < in JSON");
    expect(queueRow("m1")).toMatchObject({
      status: "failed",
      attempts: 5,
      failure_kind: "unknown",
    });
    await failEntries(
      [queueRow("m2")!],
      "You are no longer a member of this shop.",
    );
    expect(queueRow("m2")).toMatchObject({
      status: "failed",
      failure_kind: "unknown",
    });
  });

  it("ONLY inventory movements get the new fields: a failing sale is recorded exactly as before", async () => {
    await seedQueue(
      entry({
        id: "s1",
        command: "RECORD_SALE",
        user_id: A,
        payload: { sale: { id: "s" }, items: [] },
      }),
    );
    await applyFailedResult(queueRow("s1")!, {
      id: "s1",
      success: false,
      error: "Insufficient stock",
    });
    expect(queueRow("s1")).toMatchObject({ status: "failed" });
    expect(queueRow("s1")).not.toHaveProperty("failure_kind");
    expect(queueRow("s1")).not.toHaveProperty("attempt_settled");
  });

  it("the flush records the send BEFORE the request, and a processed answer settles it", async () => {
    setup();
    const { qid } = await restock();
    let seenDuringRequest: Partial<SyncCommand> = {};
    vi.mocked(global.fetch).mockImplementation((async (
      _u: unknown,
      init: RequestInit,
    ) => {
      seenDuringRequest = { ...queueRow(qid)! };
      const results = (JSON.parse(String(init.body)).commands as Command[]).map(
        applyCommand,
      );
      return {
        ok: true,
        status: 200,
        json: async () => ({ results }),
      } as Response;
    }) as never);
    await flush();
    expect(seenDuringRequest).toMatchObject({ attempt_settled: false });
    expect(Date.parse(seenDuringRequest.last_attempt_at!)).toBeGreaterThan(
      Date.now() - 5000,
    );
    expect(queueRow(qid)?.status).toBe("synced");
  });
});

// ─── 2. unchanged behaviour for a definite refusal ────────────────────────────
describe("2. a proven refusal keeps the existing discard", () => {
  it("refused by the server in a real flush: failed + refused; discard reverses stock WITHOUT reading the ledger", async () => {
    // an OUT larger than the stock: refused by the server
    setup();
    const out = await move({ movement_type: "LOSS", quantity: 99 });
    Object.defineProperty(navigator, "onLine", {
      value: true,
      configurable: true,
    });
    const qid2 = queue().at(-1)!.id;
    serverFetch(["refuse"]);
    await flush();
    expect(queueRow(qid2)).toMatchObject({
      status: "failed",
      attempts: 1,
      failure_kind: "refused",
      attempt_settled: true,
    });
    expect(local()).toEqual({ total: 0, level: 0 }); // option A: still counted
    const ev = events();
    expect(await discardFailedCommand(SHOP, qid2)).toEqual({ discarded: true });
    ev.stop();
    expect(local()).toEqual({ total: 10, level: 10 });
    expect(world.lookups).toHaveLength(0); // no ledger read for a definite refusal
    expect(ev.seen).toEqual([{ type: "cleared", shopId: SHOP }]);
    expect(out.status).toBe("offline");
  });

  it("clearFailed: definite refusals are discarded as before (summary reports them)", async () => {
    setup();
    await move({ movement_type: "LOSS", quantity: 99 });
    Object.defineProperty(navigator, "onLine", {
      value: true,
      configurable: true,
    });
    serverFetch(["refuse"]);
    await flush();
    const summary = await clearFailed(SHOP);
    expect(summary).toEqual({ cleared: 1, reconciled: 0, blocked: [] });
    expect(local()).toEqual({ total: 10, level: 10 });
    expect(world.lookups).toHaveLength(0);
  });
});

describe("2b. a refusal that depends on current data is not proof, in a real flush", () => {
  it("'Insufficient stock' on the first attempt: failed + UNKNOWN; discard asks the server, gets the same refusal, and keeps local stock", async () => {
    setup();
    await move({ movement_type: "LOSS", quantity: 99 });
    online();
    const qid = queue().at(-1)!.id;
    serverFetch(["refuse-stock"]);
    await flush();
    expect(queueRow(qid)).toMatchObject({
      status: "failed",
      attempts: 1,
      failure_kind: "unknown",
    });
    expect(local()).toEqual({ total: 0, level: 0 });
    const msg = await blockedWith(discard(qid), "uncertain");
    expect(msg).toMatch(/Insufficient stock/);
    expect(msg).toMatch(
      /does not prove an earlier request will never be recorded/,
    );
    expect(queueRow(qid)?.status).toBe("failed");
    expect(local()).toEqual({ total: 0, level: 0 });
    expect(await clearFailed(SHOP)).toMatchObject({
      cleared: 0,
      reconciled: 0,
    });
    expect(queueRow(qid)?.status).toBe("failed");
  });

  it("what production really sends for it, 'Not enough stock for this sale', is retried five times and ends UNKNOWN", async () => {
    setup();
    await move({ movement_type: "LOSS", quantity: 99 });
    online();
    const qid = queue().at(-1)!.id;
    vi.mocked(global.fetch).mockImplementation((async (
      _u: unknown,
      init: RequestInit,
    ) => {
      const cmds = JSON.parse(String(init.body)).commands as Command[];
      return {
        ok: true,
        status: 200,
        json: async () => ({
          results: cmds.map((c) => ({
            id: c.id,
            success: false,
            error: "Not enough stock for this sale",
          })),
        }),
      } as Response;
    }) as never);
    for (let i = 0; i < 5; i++) await flush();
    expect(queueRow(qid)).toMatchObject({
      status: "failed",
      attempts: 5,
      failure_kind: "unknown",
    });
    expect(local()).toEqual({ total: 0, level: 0 });
  });

  it("the retry still works once the data allows it: the same movement applies once", async () => {
    setup();
    await move({ movement_type: "LOSS", quantity: 4 });
    online();
    const qid = queue().at(-1)!.id;
    serverFetch(["refuse-stock"]);
    await flush();
    expect(queueRow(qid)).toMatchObject({
      status: "failed",
      failure_kind: "unknown",
    });
    serverFetch(["ok"]);
    await retryFailedCommand(SHOP, qid);
    expect(queueRow(qid)?.status).toBe("synced");
    expect(world.applications).toBe(1);
  });
});

// ─── 3-6. commit + lost response, retry, discard ──────────────────────────────
describe("3. server commit followed by a lost response", () => {
  it("a dropped connection after the commit: the entry stays pending, the retry replays and the server holds it ONCE", async () => {
    setup();
    const { qid, movementId } = await restock(5);
    serverFetch(["apply-network", "ok"]);
    await flush(); // applied, reply lost
    expect(world.stock.get(PRODUCT)).toBe(15);
    expect(queueRow(qid)).toMatchObject({
      status: "pending",
      attempts: 0,
      attempt_settled: false,
    });
    await flush(); // the replay
    expect(queueRow(qid)?.status).toBe("synced");
    expect(world.stock.get(PRODUCT)).toBe(15); // not 20
    expect(world.applications).toBe(1);
    const [first, second] = [
      sentCommands(0)[0],
      sentCommands(1)[0],
    ] as unknown as Command[];
    expect(first.payload.movement.id).toBe(movementId);
    expect([
      second.payload.movement.id,
      second.payload.movement.idempotency_key,
    ]).toEqual([
      first.payload.movement.id,
      first.payload.movement.idempotency_key,
    ]);
    await restart({ product: 15 });
    expect(local()).toEqual({ total: 15, level: 15 }); // synced: the server figure, no double count
  });
});

describe("4. five lost responses, then retry", () => {
  it("fails UNKNOWN after five unreadable replies; Retry keeps the id and key; the server still holds it once", async () => {
    setup();
    const { qid, movementId } = await restock(5);
    serverFetch(["apply-lose"]);
    for (let i = 0; i < 5; i++) await flush();
    expect(queueRow(qid)).toMatchObject({
      status: "failed",
      attempts: 5,
      failure_kind: "unknown",
      attempt_settled: false,
    });
    expect(world.stock.get(PRODUCT)).toBe(15);
    expect(world.applications).toBe(1); // five deliveries, one application
    const keyBefore = (
      queueRow(qid)!.payload.movement as Record<string, unknown>
    ).idempotency_key;

    serverFetch(["ok"]);
    online();
    await retryFailedCommand(SHOP, qid);
    expect(queueRow(qid)).toMatchObject({ status: "synced" });
    expect(world.stock.get(PRODUCT)).toBe(15);
    expect(world.applications).toBe(1);
    expect(
      (queueRow(qid)!.payload.movement as Record<string, unknown>).id,
    ).toBe(movementId);
    expect(
      (queueRow(qid)!.payload.movement as Record<string, unknown>)
        .idempotency_key,
    ).toBe(keyBefore);
    // every one of the six requests carried the same identity
    const ids = Array.from(
      { length: 6 },
      (_, i) => sentCommands(i)[0] as unknown as Command,
    ).map(
      (c) => `${c.payload.movement.id}|${c.payload.movement.idempotency_key}`,
    );
    expect(new Set(ids).size).toBe(1);
  });

  it("Retry is only offered for the user's own entries and does not need the ledger", async () => {
    setup();
    const { qid } = await restock(5);
    await exhausted(qid);
    serverFetch(["ok"]);
    online();
    await retryFailedCommand(SHOP, qid);
    expect(world.lookups).toHaveLength(0);
    expect(queueRow(qid)?.status).toBe("synced");
  });
});

const fetchCalls = () => vi.mocked(global.fetch).mock.calls.length;
const sentIdentity = (i: number) => sentCommands(i)[0] as unknown as Command;
/** the owner discards; the ledger is whatever world.ledgerMode says */
const discard = (qid: string) => discardFailedCommand(SHOP, qid);

// ─── 5. unknown outcome, then discard: the SERVER decides by a replay ─────────
describe("5. five lost responses, then discard", () => {
  /** retries ran out on lost replies; the ledger answers EMPTY (what a member with no read access, or a lagging read, sees) */
  async function lostFive(serverApplied: boolean) {
    setup();
    const { qid, movementId } = await restock(5);
    serverFetch([serverApplied ? "apply-lose" : "lose"]);
    for (let i = 0; i < 5; i++) await flush();
    expect(queueRow(qid)).toMatchObject({
      status: "failed",
      failure_kind: "unknown",
    });
    world.ledgerMode = "empty";
    return { qid, movementId };
  }

  it("the server HOLDS it: the replay answers success -> marked synced, NOTHING reversed, even right after the last lost reply", async () => {
    const { qid } = await lostFive(true);
    expect(
      Date.now() - Date.parse(queueRow(qid)!.last_attempt_at!),
    ).toBeLessThan(5000); // no waiting period applies
    serverFetch(["ok"]);
    const ev = events();
    expect(await discard(qid)).toEqual({ discarded: false, reconciled: true });
    ev.stop();
    expect(queueRow(qid)).toMatchObject({ status: "synced", error: null });
    expect(local()).toEqual({ total: 15, level: 15 }); // not reversed
    expect(ev.seen).toEqual([{ type: "reconciled", shopId: SHOP }]);
    expect(world.applications).toBe(1); // six deliveries, one application
    expect(await discard(qid)).toEqual({ discarded: false }); // synced now: nothing left to discard
    await restart({ product: 15 });
    expect(local()).toEqual({ total: 15, level: 15 });
  });

  it("the replay carries the EXACT original command: same operation id, movement id, idempotency key and payload", async () => {
    const { qid } = await lostFive(true);
    serverFetch(["ok"]);
    await discard(qid);
    expect(fetchCalls()).toBe(6);
    expect(sentIdentity(5)).toEqual(sentIdentity(0));
    expect(sentIdentity(5).payload.movement.idempotency_key).toBeTruthy();
  });

  it("the server never got it: the replay APPLIES it (once) and the entry is marked synced, not discarded", async () => {
    const { qid } = await lostFive(false);
    expect(world.stock.get(PRODUCT)).toBe(10);
    serverFetch(["ok"]);
    expect(await discard(qid)).toEqual({ discarded: false, reconciled: true });
    expect(world.stock.get(PRODUCT)).toBe(15);
    expect(world.applications).toBe(1);
    expect(local()).toEqual({ total: 15, level: 15 });
  });

  it("the server gives a definite CONTENT refusal: discarded, local stock and the ghost ledger row reversed once", async () => {
    const { qid } = await lostFive(false);
    expect(local()).toEqual({ total: 15, level: 15 });
    serverFetch(["refuse"]);
    const ev = events();
    expect(await discard(qid)).toEqual({ discarded: true });
    ev.stop();
    expect(local()).toEqual({ total: 10, level: 10 });
    expect(queueRow(qid)).toBeUndefined();
    expect(ledgerGhosts()).toHaveLength(0);
    expect(world.applications).toBe(0);
    expect(ev.seen).toEqual([{ type: "cleared", shopId: SHOP }]);
    expect(await discard(qid)).toEqual({ discarded: false });
    await restart({ product: 10 });
    expect(local()).toEqual({ total: 10, level: 10 });
  });

  it("repeated lost / unreadable / non-definite answers: never discarded, stock untouched every time; a later answer still resolves it", async () => {
    const { qid } = await lostFive(true);
    for (const mode of [
      "lose",
      "apply-network",
      "http500",
      "unauth",
      "transient",
      "opaque",
      "lose",
    ] as const) {
      serverFetch([mode]);
      const msg = await blockedWith(discard(qid), "uncertain");
      expect(msg).toMatch(/cannot be proven/i);
      expect(queueRow(qid)?.status).toBe("failed");
      expect(local()).toEqual({ total: 15, level: 15 });
    }
    expect(world.applications).toBe(1);
    serverFetch(["ok"]);
    expect(await discard(qid)).toEqual({ discarded: false, reconciled: true });
    expect(world.applications).toBe(1);
    expect(local()).toEqual({ total: 15, level: 15 });
  });

  it("a request that commits AFTER an uncertain discard attempt: the next attempt reconciles, local and server agree (the old 'late commit' hole)", async () => {
    const { qid } = await lostFive(false);
    await db.sync_queue.update(qid, {
      last_attempt_at: OLD,
      attempt_settled: false,
    }); // "a long time ago" proves nothing
    serverFetch(["lose"]);
    await blockedWith(discard(qid), "uncertain"); // empty ledger + silent server: NOT discarded
    expect(local()).toEqual({ total: 15, level: 15 });
    applyCommand(sentIdentity(0)); // the earlier request finally commits on the server
    expect(world.stock.get(PRODUCT)).toBe(15);
    serverFetch(["ok"]);
    expect(await discard(qid)).toEqual({ discarded: false, reconciled: true });
    expect(local()).toEqual({ total: 15, level: 15 });
    expect(world.applications).toBe(1);
  });

  it("the replay is refused with 'Insufficient stock', then the original commits late: local stock was PRESERVED, so local and server agree (scenario B)", async () => {
    const { qid } = await lostFive(false);
    serverFetch(["refuse-stock"]);
    const msg = await blockedWith(discard(qid), "uncertain");
    expect(msg).toMatch(/depends on current data/);
    expect(queueRow(qid)?.status).toBe("failed");
    expect(local()).toEqual({ total: 15, level: 15 }); // not reversed
    world.stock.set(PRODUCT, 13); // someone restocks; the data now allows the movement
    applyCommand(sentIdentity(0)); // the earlier request commits
    expect(world.applications).toBe(1);
    serverFetch(["ok"]);
    expect(await discard(qid)).toEqual({ discarded: false, reconciled: true });
    expect(world.applications).toBe(1);
    expect(local()).toEqual({ total: 15, level: 15 });
  });

  it("neither the age of the last attempt nor an empty ledger is ever enough: unreachable server -> blocked", async () => {
    const { qid } = await lostFive(false);
    await db.sync_queue.update(qid, {
      last_attempt_at: OLD,
      attempt_settled: true,
    });
    serverFetch(["lose"]);
    await blockedWith(discard(qid), "uncertain");
    expect(queueRow(qid)?.status).toBe("failed");
    expect(local()).toEqual({ total: 15, level: 15 });
  });
});

// ─── 7. a sync in flight / the entry changing during the check ────────────────
describe("7. a sync in flight, or the entry changing while the server is asked", () => {
  it("a flush holds the lock: blocked, the server is not asked, entry untouched; works once the flush ends", async () => {
    setup();
    const { qid } = await restock(5);
    await exhausted(qid);
    serverFetch(["refuse"]);
    let release!: () => void;
    const hold = new Promise<void>((r) => {
      release = r;
    });
    const lock = withFlushLockResult(SHOP, () => hold);
    await Promise.resolve();
    const msg = await blockedWith(discard(qid), "in_flight");
    expect(msg).toMatch(/sync is running/i);
    expect(fetchCalls()).toBe(0);
    expect(world.lookups).toHaveLength(0);
    expect(queueRow(qid)?.status).toBe("failed");
    expect(local()).toEqual({ total: 15, level: 15 });
    release();
    await lock;
    expect(await discard(qid)).toEqual({ discarded: true });
    expect(local()).toEqual({ total: 10, level: 10 });
  });

  it("the entry is retried (pending again) or re-sent WHILE the server is being asked: even a refusal does not discard it", async () => {
    setup();
    const { qid } = await restock(5);
    await exhausted(qid);
    serverFetch(["refuse"]);
    world.onRequest = async () => {
      await db.sync_queue.update(qid, { status: "pending", attempts: 0 });
    };
    await blockedWith(discard(qid), "changed");
    expect(queueRow(qid)?.status).toBe("pending");
    expect(local()).toEqual({ total: 15, level: 15 });
    // and one that is still failed but was sent again by another tab
    await exhausted(qid);
    world.onRequest = async () => {
      await db.sync_queue.update(qid, {
        last_attempt_at: new Date(Date.now() + 5000).toISOString(),
        attempt_settled: false,
      });
    };
    await blockedWith(discard(qid), "changed");
    expect(queueRow(qid)?.status).toBe("failed");
    expect(local()).toEqual({ total: 15, level: 15 });
  });

  it("retry and discard started at the same time: the stock is reversed if and only if the entry is gone", async () => {
    setup();
    const { qid } = await restock(5);
    await exhausted(qid);
    serverFetch(["refuse"]);
    online();
    const results = await Promise.allSettled([
      discard(qid),
      retryFailedCommand(SHOP, qid),
    ]);
    for (const r of results) {
      if (r.status === "rejected")
        expect(r.reason).toBeInstanceOf(MovementDiscardBlockedError);
    }
    const gone = queueRow(qid) === undefined;
    expect(local()).toEqual(
      gone ? { total: 10, level: 10 } : { total: 15, level: 15 },
    );
    expect(world.applications).toBe(0);
  });
});

// ─── 8. the ledger can only CONFIRM ───────────────────────────────────────────
describe("8. the server ledger is positive evidence only", () => {
  async function failedWithRow(rowOver: Partial<LedgerRow> | null) {
    setup();
    const { qid, movementId } = await restock(5);
    await exhausted(qid);
    const key = (queueRow(qid)!.payload.movement as Record<string, unknown>)
      .idempotency_key as string;
    const row: LedgerRow = {
      id: movementId,
      shop_id: SHOP,
      product_id: PRODUCT,
      variant_id: null,
      movement_type: "RESTOCK",
      quantity: 5,
      idempotency_key: key,
      performed_by: A,
      ...rowOver,
    };
    if (rowOver) world.ledger.push(row);
    return { qid, movementId, key, row };
  }

  it("an exact record: marked synced, NOTHING reversed, the server is not even asked", async () => {
    const { qid } = await failedWithRow({});
    const ev = events();
    expect(await discard(qid)).toEqual({ discarded: false, reconciled: true });
    ev.stop();
    expect(fetchCalls()).toBe(0);
    expect(local()).toEqual({ total: 15, level: 15 });
    expect(ev.seen).toEqual([{ type: "reconciled", shopId: SHOP }]);
  });

  it("the exact record among noise (other ids, other keys) IS confirmation", async () => {
    const { qid } = await failedWithRow({});
    world.ledger.push({
      id: "88888888-8888-4888-8888-888888888888",
      shop_id: SHOP,
      product_id: PRODUCT,
      variant_id: null,
      movement_type: "RESTOCK",
      quantity: 5,
      idempotency_key: "adj_noise",
      performed_by: A,
    });
    expect(await discard(qid)).toEqual({ discarded: false, reconciled: true });
    expect(fetchCalls()).toBe(0);
  });

  it.each([
    [
      "another person recorded it",
      { performed_by: B },
      /the person who recorded it/,
    ],
    ["a different product", { product_id: SIZED }, /its product/],
    ["a size where the entry has none", { variant_id: SIZE }, /its size/],
    ["a different type", { movement_type: "RECEIVE" }, /its type/],
    ["a different quantity", { quantity: 6 }, /its quantity/],
    [
      "a negative of the right size (a stock-out)",
      { quantity: -5, movement_type: "LOSS" },
      /its type/,
    ],
    ["a different shop", { shop_id: SHOP2 }, /its shop/],
    [
      "a different idempotency key under the same id",
      { idempotency_key: "adj_other" },
      /idempotency key/,
    ],
    [
      "no recorded creator",
      { performed_by: null },
      /the person who recorded it/,
    ],
  ])(
    "unit: %s is NOT confirmation (inconclusive, with the reason)",
    async (_name, over, why) => {
      const { qid, row } = await failedWithRow(null);
      const verdict = judgeLedgerRows(
        [{ ...row, ...(over as Partial<LedgerRow>) }],
        queueRow(qid)!,
      );
      expect(verdict).toMatchObject({ kind: "inconclusive" });
      expect((verdict as { reason: string }).reason).toMatch(why);
    },
  );

  it("another person's record under this id: the server answers 'Sync conflict', which is NOT proof (a hard-delete of that row frees the id), so nothing is discarded", async () => {
    const other = await failedWithRow({ performed_by: B });
    const msg = await blockedWith(discard(other.qid), "uncertain");
    expect(msg).toMatch(/Sync conflict/);
    expect(fetchCalls()).toBe(1);
    expect(queueRow(other.qid)?.status).toBe("failed");
    expect(local()).toEqual({ total: 15, level: 15 });
  });

  it("the same KEY recorded under another id is not confirmation either: the server decides", async () => {
    const { qid, key } = await failedWithRow(null);
    world.ledger.push({
      id: "99999999-9999-4999-8999-999999999999",
      shop_id: SHOP,
      product_id: PRODUCT,
      variant_id: null,
      movement_type: "RESTOCK",
      quantity: 5,
      idempotency_key: key,
      performed_by: A,
    });
    expect(await discard(qid)).toEqual({ discarded: false, reconciled: true }); // server: same key, same creator = replay
    expect(fetchCalls()).toBe(1);
    expect(local()).toEqual({ total: 15, level: 15 });
  });

  it("unit: an entry that cannot say what it was is never confirmed", () => {
    const broken = entry({
      id: "b",
      command: "RECORD_INVENTORY_MOVEMENT",
      user_id: A,
      payload: {},
    });
    expect(judgeLedgerRows([], broken)).toMatchObject({ kind: "inconclusive" });
  });

  it("ownership ambiguous: an entry with no creator is never discarded at all", async () => {
    setup();
    const { qid } = await restock(5);
    await exhausted(qid, { user_id: null });
    expect(await discard(qid)).toEqual({ discarded: false });
    expect(fetchCalls()).toBe(0);
    expect(world.lookups).toHaveLength(0);
    expect(queueRow(qid)?.status).toBe("failed");
  });
});

// ─── 9. an unreadable / empty ledger decides nothing ──────────────────────────
describe("9. an empty, hidden or failing ledger is inconclusive, never 'absent'", () => {
  const modes = ["error", "throw", "second-fails", "empty"] as const;

  it.each(modes)(
    "ledger mode %s + server answers success: reconciled (the replay decided, not the ledger)",
    async (mode) => {
      setup();
      const { qid } = await restock(5);
      await exhausted(qid);
      world.ledgerMode = mode;
      expect(await discard(qid)).toEqual({
        discarded: false,
        reconciled: true,
      });
      expect(local()).toEqual({ total: 15, level: 15 });
      expect(world.applications).toBe(1);
    },
  );

  it.each(modes)(
    "ledger mode %s + server silent: blocked as uncertain, nothing discarded",
    async (mode) => {
      setup();
      const { qid } = await restock(5);
      await exhausted(qid);
      world.ledgerMode = mode;
      serverFetch(["lose"]);
      await blockedWith(discard(qid), "uncertain");
      expect(queueRow(qid)?.status).toBe("failed");
      expect(local()).toEqual({ total: 15, level: 15 });
    },
  );

  it.each(modes)(
    "ledger mode %s + server refuses: discarded BECAUSE the server refused",
    async (mode) => {
      setup();
      const { qid } = await restock(5);
      await exhausted(qid);
      world.ledgerMode = mode;
      serverFetch(["refuse"]);
      expect(await discard(qid)).toEqual({ discarded: true });
      expect(local()).toEqual({ total: 10, level: 10 });
    },
  );

  it("a ledger that returns something unexpected is inconclusive, not 'not found'", async () => {
    setup();
    const { qid } = await restock(5);
    await exhausted(qid);
    mockFrom.mockImplementation(((table: string) => {
      if (table !== "inventory_movements")
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: { role: "owner" },
                  error: null,
                }),
              }),
            }),
          }),
        };
      const b = {
        select: () => b,
        eq: () => b,
        then: (ok: (v: unknown) => unknown) =>
          Promise.resolve({ data: null, error: null }).then(ok),
      };
      return b;
    }) as never);
    serverFetch(["lose"]);
    await blockedWith(discard(qid), "uncertain");
    expect(local()).toEqual({ total: 15, level: 15 });
  });

  it("not a verified owner: the existing refusal comes first and nothing is asked, read or changed", async () => {
    setup();
    const { qid } = await restock(5);
    await exhausted(qid);
    serverMemberships([{ shop_id: SHOP, role: "staff" }]);
    const err = await discard(qid).catch((e) => e);
    expect(err).toBeInstanceOf(SyncNotAuthorizedError);
    expect(fetchCalls()).toBe(0);
    expect(queueRow(qid)?.status).toBe("failed");
    expect(local()).toEqual({ total: 15, level: 15 });
  });

  it("only the person who recorded it can ask the server: an entry of another user gets 'uncertain'", async () => {
    setup();
    const { qid } = await restock(5);
    await exhausted(qid, { user_id: B });
    serverFetch(["refuse"]);
    await blockedWith(discard(qid), "uncertain");
    expect(fetchCalls()).toBe(0);
    expect(local()).toEqual({ total: 15, level: 15 });
  });
});

// ─── 10. duplicate delivery and replay ────────────────────────────────────────
describe("10. duplicate delivery and replay", () => {
  it("the same entry delivered twice at once (two tabs): the server applies it once; both answers mark it synced harmlessly", async () => {
    setup();
    const { qid } = await restock(5);
    const cmd = JSON.parse(
      JSON.stringify({
        id: qid,
        owner_user_id: A,
        command: "RECORD_INVENTORY_MOVEMENT",
        payload: queueRow(qid)!.payload,
      }),
    ) as Command;
    const [r1, r2] = [applyCommand(cmd), applyCommand(cmd)];
    expect([r1.success, r2.success]).toEqual([true, true]);
    expect(world.applications).toBe(1);
    expect(world.stock.get(PRODUCT)).toBe(15);
  });

  it("a replay of an already-applied movement is a success that applies nothing again (the server rule the discard relies on)", async () => {
    setup();
    const { qid } = await restock(5);
    serverFetch(["apply-lose"]);
    await flush(); // applied, reply lost
    expect(world.applications).toBe(1);
    world.ledgerMode = "empty";
    await exhausted(qid);
    serverFetch(["ok"]);
    expect(await discard(qid)).toEqual({ discarded: false, reconciled: true });
    expect(world.applications).toBe(1);
    expect(world.stock.get(PRODUCT)).toBe(15);
  });

  it("a late FAILURE from a losing duplicate never un-syncs an entry reconciled by the replay", async () => {
    setup();
    const { qid } = await restock(5);
    await exhausted(qid);
    world.ledgerMode = "empty";
    serverFetch(["ok"]);
    expect(await discard(qid)).toEqual({ discarded: false, reconciled: true });
    const stale = { ...queueRow(qid)!, status: "pending" as const };
    await applyFailedResult(stale, {
      id: qid,
      success: false,
      error: "Insufficient stock",
    });
    await countFailedAttempt([stale], "Unexpected token");
    await failEntries([stale], "You are no longer a member of this shop.");
    await holdEntries([stale], "Waiting for network connection");
    expect(queueRow(qid)).toMatchObject({ status: "synced", error: null });
    expect(local()).toEqual({ total: 15, level: 15 });
  });

  it("two discards of the same unknown entry at once, server refuses: the stock is reversed exactly once", async () => {
    setup();
    const { qid } = await restock(5);
    await exhausted(qid);
    serverFetch(["refuse"]);
    const results = await Promise.allSettled([discard(qid), discard(qid)]);
    const discarded = results.filter(
      (r) => r.status === "fulfilled" && r.value.discarded,
    ).length;
    expect(discarded).toBe(1);
    expect(local()).toEqual({ total: 10, level: 10 }); // not 5
    for (const r of results) {
      if (r.status === "rejected")
        expect(r.reason).toBeInstanceOf(MovementDiscardBlockedError);
    }
  });

  it("two discards at once, server holds it: reconciled once, applied once, stock not reversed", async () => {
    setup();
    const { qid } = await restock(5);
    await exhausted(qid);
    serverFetch(["ok"]);
    const results = await Promise.allSettled([discard(qid), discard(qid)]);
    const reconciled = results.filter(
      (r) => r.status === "fulfilled" && r.value.reconciled,
    ).length;
    expect(reconciled).toBe(1);
    expect(world.applications).toBe(1);
    expect(local()).toEqual({ total: 15, level: 15 });
  });

  it("recording the same id + key again from the app after a reconcile does not apply it again locally", async () => {
    setup();
    const { qid, movementId } = await restock(5);
    await exhausted(qid);
    const key = (queueRow(qid)!.payload.movement as Record<string, unknown>)
      .idempotency_key as string;
    await discard(qid); // replay: the server applies / holds it
    const again = await move({
      movement_type: "RESTOCK",
      quantity: 5,
      id: movementId,
      idempotency_key: key,
    });
    expect(again).toMatchObject({ status: "success", data: { movementId } });
    expect(queue()).toHaveLength(1);
    expect(local()).toEqual({ total: 15, level: 15 });
  });
});

// ─── 11. clearFailed with a mix ───────────────────────────────────────────────
describe("11. discard all: every kind resolved on its own terms", () => {
  it("refused discarded; ledger-confirmed kept; server-refused discarded; silent server left failed; the summary says which", async () => {
    setup();
    const refused = await restock(1);
    const found = await restock(2);
    const absent = await restock(4);
    const odd = await restock(8);
    await db.sync_queue.update(refused.qid, {
      status: "failed",
      attempts: 1,
      error: PROVEN_REFUSAL,
      failure_kind: "refused",
      attempt_settled: true,
    } as never);
    for (const e of [found, absent, odd]) await exhausted(e.qid);
    const keyOf = (qid: string) =>
      (queueRow(qid)!.payload.movement as Record<string, unknown>)
        .idempotency_key as string;
    world.ledger.push(
      {
        id: found.movementId,
        shop_id: SHOP,
        product_id: PRODUCT,
        variant_id: null,
        movement_type: "RESTOCK",
        quantity: 2,
        idempotency_key: keyOf(found.qid),
        performed_by: A,
      },
      {
        id: odd.movementId,
        shop_id: SHOP,
        product_id: PRODUCT,
        variant_id: null,
        movement_type: "RESTOCK",
        quantity: 3,
        idempotency_key: keyOf(odd.qid),
        performed_by: A,
      },
    );
    serverFetch(["refuse", "lose"]); // absent -> refused; odd -> no answer
    expect(local()).toEqual({ total: 25, level: 25 }); // 10 + 1 + 2 + 4 + 8
    const summary = await clearFailed(SHOP);
    expect(summary.cleared).toBe(2); // refused + server-refused
    expect(summary.reconciled).toBe(1); // ledger-confirmed
    expect(summary.blocked).toHaveLength(1);
    expect(summary.blocked[0].id).toBe(odd.qid);
    expect(summary.blocked[0].reason).toMatch(/cannot be proven/);
    expect(queueRow(refused.qid)).toBeUndefined();
    expect(queueRow(absent.qid)).toBeUndefined();
    expect(queueRow(found.qid)?.status).toBe("synced");
    expect(queueRow(odd.qid)?.status).toBe("failed");
    expect(local()).toEqual({ total: 25 - 1 - 4, level: 25 - 1 - 4 }); // only the discarded ones reversed
  });
});

// ─── 13. Race E: a late failure never overwrites a success ────────────────────
describe("13. a late failure never overwrites a synced entry (atomic read-check-write)", () => {
  const mv = () =>
    entry({
      id: "m1",
      command: "RECORD_INVENTORY_MOVEMENT",
      user_id: A,
      status: "pending",
      attempts: 4,
      payload: {
        movement: {
          id: "x",
          product_id: PRODUCT,
          movement_type: "LOSS",
          quantity: 5,
        },
      },
    });
  const writers: Array<[string, (e: SyncCommand) => Promise<void>, number]> = [
    [
      "applyFailedResult (business error)",
      (e) =>
        applyFailedResult(e, {
          id: "m1",
          success: false,
          error: "Insufficient stock",
        }),
      2,
    ],
    [
      "applyFailedResult (opaque error, last attempt)",
      (e) =>
        applyFailedResult(e, {
          id: "m1",
          success: false,
          error: "Inventory movement could not be recorded",
        }),
      2,
    ],
    [
      "applyFailedResult (not_authorized)",
      (e) =>
        applyFailedResult(e, {
          id: "m1",
          success: false,
          code: "not_authorized",
          error: "Not authorized",
        }),
      2,
    ],
    [
      "countFailedAttempt",
      (e) => countFailedAttempt([e], "Unexpected token"),
      2,
    ],
    [
      "failEntries",
      (e) => failEntries([e], "You are no longer a member of this shop."),
      2,
    ],
    [
      "holdEntries",
      (e) => holdEntries([e], "Waiting for network connection"),
      1,
    ],
  ];

  it.each(writers)(
    "%s after the success was recorded: the entry stays synced",
    async (_n, write) => {
      setup();
      await seedQueue(mv());
      const stale = queueRow("m1")!;
      await markSynced(stale);
      await write(stale);
      expect(queueRow("m1")).toMatchObject({ status: "synced", error: null });
    },
  );

  // the success lands BETWEEN the failure writer's read and its write
  const cases = writers.flatMap(
    ([n, w, gets]) =>
      [[n, 1, w], ...(gets > 1 ? [[n, 2, w]] : [])] as Array<
        [string, number, typeof w]
      >,
  );
  it.each(cases)(
    "%s with the success racing in at read #%i: the entry ends synced",
    async (_n, fireOn, write) => {
      setup();
      await seedQueue(mv());
      const stale = queueRow("m1")!;
      const table = db.sync_queue as unknown as {
        get: (id: string) => Promise<unknown>;
      };
      const realGet = table.get.bind(table);
      let reads = 0;
      let success: Promise<unknown> = Promise.resolve();
      table.get = async (id: string) => {
        const row = await realGet(id);
        if (++reads === fireOn) success = markSynced(stale);
        return row;
      };
      try {
        await write(stale);
        await success;
      } finally {
        table.get = realGet;
      }
      expect(reads).toBeGreaterThanOrEqual(fireOn);
      expect(queueRow("m1")).toMatchObject({ status: "synced" });
    },
  );

  it("a failure that arrives first is recorded normally, and a later success still wins", async () => {
    setup();
    await seedQueue(mv());
    await applyFailedResult(queueRow("m1")!, {
      id: "m1",
      success: false,
      error: PROVEN_REFUSAL,
    });
    expect(queueRow("m1")).toMatchObject({
      status: "failed",
      failure_kind: "refused",
    });
    await markSynced(queueRow("m1")!);
    expect(queueRow("m1")?.status).toBe("synced");
  });
});

// ─── 14. entries that failed before the new fields existed ────────────────────
describe("14. failed entries from before failure kinds / attempt fields were recorded", () => {
  async function legacy(over: Record<string, unknown>) {
    setup();
    const { qid } = await restock(5);
    const row = { ...queueRow(qid)!, status: "failed", ...over } as Record<
      string,
      unknown
    >;
    delete row.failure_kind;
    delete row.last_attempt_at;
    delete row.attempt_settled;
    db._store.sync_queue.set(qid, row as never);
    world.ledgerMode = "empty";
    return qid;
  }

  it.each([
    [
      "replay success -> reconciled",
      "ok",
      { discarded: false, reconciled: true },
      15,
    ],
    ["definite refusal -> discarded", "refuse", { discarded: true }, 10],
  ] as const)(
    "exhausted retries, no kind recorded: %s",
    async (_n, mode, expected, stock) => {
      const qid = await legacy({
        attempts: 5,
        error: "Unexpected token < in JSON",
      });
      expect(failureKindOf(queueRow(qid)!)).toBe("unknown");
      serverFetch([mode]);
      expect(await discard(qid)).toEqual(expected);
      expect(local()).toEqual({ total: stock, level: stock });
    },
  );

  it("exhausted retries, no kind recorded, silent server: stays failed, stock untouched", async () => {
    const qid = await legacy({
      attempts: 5,
      error: "Unexpected token < in JSON",
    });
    serverFetch(["lose"]);
    await blockedWith(discard(qid), "uncertain");
    expect(queueRow(qid)?.status).toBe("failed");
    expect(local()).toEqual({ total: 15, level: 15 });
  });

  it("a proven refusal with no kind recorded is still treated as definite (no server round trip)", async () => {
    const qid = await legacy({ attempts: 1, error: PROVEN_REFUSAL });
    expect(failureKindOf(queueRow(qid)!)).toBe("refused");
    expect(await discard(qid)).toEqual({ discarded: true });
    expect(fetchCalls()).toBe(0);
    expect(local()).toEqual({ total: 10, level: 10 });
  });

  it("a first-attempt 'Insufficient stock' with no kind recorded is NOT definite any more: the server is asked and the answer is not proof", async () => {
    const qid = await legacy({ attempts: 1, error: STOCK_REFUSAL });
    expect(failureKindOf(queueRow(qid)!)).toBe("unknown");
    serverFetch(["refuse-stock"]);
    const msg = await blockedWith(discard(qid), "uncertain");
    expect(msg).toMatch(/depends on current data/);
    expect(queueRow(qid)?.status).toBe("failed");
    expect(local()).toEqual({ total: 15, level: 15 });
  });

  it("an entry an earlier build recorded as 'refused' for a state-dependent error is demoted: the server is asked", async () => {
    const qid = await legacy({ attempts: 1, error: STOCK_REFUSAL });
    await db.sync_queue.update(qid, {
      failure_kind: "refused",
      attempt_settled: true,
    } as never);
    expect(failureKindOf(queueRow(qid)!)).toBe("unknown");
    serverFetch(["ok"]);
    expect(await discard(qid)).toEqual({ discarded: false, reconciled: true });
    expect(local()).toEqual({ total: 15, level: 15 });
  });
});

// ─── 15. other command types are unchanged ────────────────────────────────────
describe("15. other sync commands keep their retry and discard behaviour", () => {
  it("a failed sale is discarded as before: no replay, no ledger read, no movement fields", async () => {
    setup();
    await seedQueue(
      entry({
        id: "s1",
        command: "RECORD_SALE",
        user_id: A,
        status: "failed",
        attempts: 5,
        error: "Unexpected token",
        payload: { sale: { id: "s" }, items: [] },
      }),
    );
    expect(await discard("s1")).toEqual({ discarded: true });
    expect(fetchCalls()).toBe(0);
    expect(world.lookups).toHaveLength(0);
    expect(queueRow("s1")).toBeUndefined();
  });

  it("a sale that runs out of retries fails exactly as before (no failure_kind / attempt fields)", async () => {
    setup();
    await seedQueue(
      entry({
        id: "s2",
        command: "RECORD_SALE",
        user_id: A,
        status: "pending",
        attempts: 4,
        payload: { sale: { id: "s" }, items: [] },
      }),
    );
    await countFailedAttempt([queueRow("s2")!], "Unexpected token");
    expect(queueRow("s2")).toMatchObject({ status: "failed", attempts: 5 });
    expect(queueRow("s2")).not.toHaveProperty("failure_kind");
    expect(queueRow("s2")).not.toHaveProperty("attempt_settled");
  });

  it("clearFailed on a queue with only non-movement entries never touches the server", async () => {
    setup();
    await seedQueue(
      entry({
        id: "s3",
        command: "RECORD_SALE",
        user_id: A,
        status: "failed",
        attempts: 5,
        error: "x",
        payload: { sale: { id: "s" }, items: [] },
      }),
    );
    expect(await clearFailed(SHOP)).toEqual({
      cleared: 1,
      reconciled: 0,
      blocked: [],
    });
    expect(fetchCalls()).toBe(0);
  });
});

// ─── 12. UI ───────────────────────────────────────────────────────────────────
// jsdom has no <dialog> modal API
HTMLDialogElement.prototype.showModal ??= function showModal(
  this: HTMLDialogElement,
) {
  this.setAttribute("open", "");
};
HTMLDialogElement.prototype.close ??= function close(this: HTMLDialogElement) {
  this.removeAttribute("open");
};

describe("12. the panel says 'retry first' for an unknown outcome", () => {
  const noop = () => {};
  const base = {
    error: "Unexpected token < in JSON",
    attempts: 5,
    created_at: "2026-01-01T10:00:00Z",
    isOwn: true,
  } as const;
  const movement = (outcomeUnknown: boolean) => ({
    typeLabel: "Restock",
    quantity: 5,
    direction: "in" as const,
    itemName: "Tyre",
    stillCounted: true,
    outcomeUnknown,
  });

  it("unknown: warns, offers Retry, and the discard button says it checks the server", () => {
    render(
      <FailedSyncPanel
        failed={1}
        isOwner
        busyId={null}
        onRetryAll={noop}
        onRetryOne={noop}
        onRequestDiscard={noop}
        failedItems={[
          {
            ...base,
            id: "m1",
            command: "RECORD_INVENTORY_MOVEMENT",
            movement: movement(true),
          },
        ]}
      />,
    );
    expect(screen.getByTestId("outcome-unknown").textContent).toMatch(
      /Retry first/,
    );
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Check server & discard" }),
    ).toBeTruthy();
  });

  it("a definite refusal keeps the plain Discard and shows no warning", () => {
    render(
      <FailedSyncPanel
        failed={1}
        isOwner
        busyId={null}
        onRetryAll={noop}
        onRetryOne={noop}
        onRequestDiscard={noop}
        failedItems={[
          {
            ...base,
            attempts: 1,
            error: "Insufficient stock",
            id: "m1",
            command: "RECORD_INVENTORY_MOVEMENT",
            movement: movement(false),
          },
        ]}
      />,
    );
    expect(screen.queryByTestId("outcome-unknown")).toBeNull();
    expect(screen.getByRole("button", { name: "Discard" })).toBeTruthy();
  });

  it("the confirmation explains the server check only when it applies", () => {
    const { rerender } = render(
      <DiscardConfirmModal
        request={{ kind: "one", id: "m1" }}
        failed={1}
        busy={false}
        checksServer
        onCancel={noop}
        onConfirm={noop}
      />,
    );
    expect(screen.getByTestId("discard-checks-server").textContent).toMatch(
      /server is asked again first/,
    );
    rerender(
      <DiscardConfirmModal
        request={{ kind: "one", id: "m1" }}
        failed={1}
        busy={false}
        onCancel={noop}
        onConfirm={noop}
      />,
    );
    expect(screen.queryByTestId("discard-checks-server")).toBeNull();
  });
});
