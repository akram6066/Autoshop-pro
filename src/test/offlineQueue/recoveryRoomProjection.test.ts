/**
 * (1) Per-room inventory projection (seedInventoryLevels) ignores FAILED
 *     recovery entries, like getPendingDeductions / seedCustomers do.
 * (2) An exception from reconcileRecoveries is reported and does not stop
 *     ordinary eligible entries from flushing.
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
vi.mock("@/lib/sync/recoveryOutcomes", async (orig) => ({
  ...(await orig<typeof import("@/lib/sync/recoveryOutcomes")>()),
  reconcileRecoveries: vi.fn(),
}));

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  A,
  B,
  PRODUCT,
  SHOP,
  entry,
  fetchResults,
  id,
  queueRow,
  seedQueue,
  session,
  setupOfflineQueueHarness,
} from "@/test/helpers/offlineQueueHarness";
import { sentryModule } from "@/test/helpers/offlineQueueMocks";
import { held } from "@/test/helpers/recoveryFixtures";
import { seedInventoryLevels } from "@/lib/db/instance";
import { flushQueue } from "@/lib/sync/queue";
import { reconcileRecoveries } from "@/lib/sync/recoveryOutcomes";
import type { SyncCommand } from "@/types/app";

setupOfflineQueueHarness();

const ROOM = "55555555-5555-4555-8555-555555555555";
const SERVER = [
  { room_id: ROOM, product_id: PRODUCT, variant_id: null, quantity: 10 },
];

const salePayload = (applied = true) => {
  const saleId = id();
  return {
    sale: { id: saleId, shop_id: SHOP, total_amount: 10, user_id: A },
    items: [
      {
        id: id(),
        sale_id: saleId,
        product_id: PRODUCT,
        room_id: ROOM,
        quantity: 3,
        unit_price: 10,
      },
    ],
    ...(applied ? { __localDeltaApplied: true } : {}),
  };
};
const movementPayload = () => ({
  movement: {
    id: id(),
    shop_id: SHOP,
    product_id: PRODUCT,
    location_id: ROOM,
    movement_type: "ADJUSTMENT_OUT",
    quantity: 4,
    user_id: A,
  },
});

/** A held original plus its recovery attempt in the given status. */
function recovery(
  command: "RECORD_SALE" | "RECORD_INVENTORY_MOVEMENT",
  payload: Record<string, unknown>,
  status: SyncCommand["status"],
) {
  const original = held(command, payload);
  const key = `recovery:${original.id}`;
  const attempt = entry({
    id: key,
    command,
    payload,
    user_id: B,
    wire_id: original.id,
    recovered_from: original.id,
    recovery_approved_by: B,
    status,
  });
  return { original, attempt };
}

const qty = async () =>
  (await seedInventoryLevels(SHOP, SERVER)).find((l) => l.room_id === ROOM)!
    .quantity;

describe("per-room projection and failed recovery entries", () => {
  it("a FAILED recovery sale does not deduct room stock and gets no __appliedDeltas", async () => {
    const r = recovery("RECORD_SALE", salePayload(), "failed");
    await seedQueue(r.original, r.attempt);
    const before = JSON.stringify(queueRow(r.attempt.id));
    expect(await qty()).toBe(10);
    expect(JSON.stringify(queueRow(r.attempt.id))).toBe(before);
    expect(queueRow(r.attempt.id)!.payload.__appliedDeltas).toBeUndefined();
  });

  it("a FAILED recovery movement does not change room stock", async () => {
    const r = recovery(
      "RECORD_INVENTORY_MOVEMENT",
      movementPayload(),
      "failed",
    );
    await seedQueue(r.original, r.attempt);
    expect(await qty()).toBe(10);
  });

  it("a PENDING recovery sale and movement still project", async () => {
    const s = recovery("RECORD_SALE", salePayload(), "pending");
    await seedQueue(s.original, s.attempt);
    expect(await qty()).toBe(7);
    expect(queueRow(s.attempt.id)!.payload.__appliedDeltas).toBeDefined();

    const m = recovery(
      "RECORD_INVENTORY_MOVEMENT",
      movementPayload(),
      "pending",
    );
    await seedQueue(m.original, m.attempt);
    expect(await qty()).toBe(3);
  });

  it("an ordinary FAILED sale and movement still project", async () => {
    await seedQueue(
      entry({
        id: id(),
        user_id: A,
        command: "RECORD_SALE",
        payload: salePayload(),
        status: "failed",
      }),
    );
    expect(await qty()).toBe(7);
    await seedQueue(
      entry({
        id: id(),
        user_id: A,
        command: "RECORD_INVENTORY_MOVEMENT",
        payload: movementPayload(),
        status: "failed",
      }),
    );
    expect(await qty()).toBe(3);
  });

  it("a failed recovery next to an ordinary failed sale: only the ordinary one projects", async () => {
    const r = recovery("RECORD_SALE", salePayload(), "failed");
    await seedQueue(
      r.original,
      r.attempt,
      entry({
        id: id(),
        user_id: A,
        command: "RECORD_SALE",
        payload: salePayload(),
        status: "failed",
      }),
    );
    expect(await qty()).toBe(7);
  });
});

describe("a failing reconcileRecoveries does not block ordinary flushing", () => {
  beforeEach(() => {
    vi.mocked(reconcileRecoveries).mockReset();
    sentryModule.captureException.mockClear();
  });

  it("flushes the ordinary entry, reports the error, leaves recovery rows untouched", async () => {
    session(A);
    const boom = new Error("reconcile exploded");
    vi.mocked(reconcileRecoveries).mockRejectedValue(boom);
    const ordinary = entry({ id: id(), user_id: A });
    const r = recovery("RECORD_SALE", salePayload(false), "failed");
    await seedQueue(ordinary, r.original, r.attempt);
    const origBefore = JSON.stringify(queueRow(r.original.id));
    const attemptBefore = JSON.stringify(queueRow(r.attempt.id));
    fetchResults([{ id: ordinary.id, success: true }]);

    await flushQueue(SHOP);

    expect(queueRow(ordinary.id)!.status).toBe("synced");
    expect(sentryModule.captureException).toHaveBeenCalledWith(
      boom,
      expect.objectContaining({ context: "reconcileRecoveries", shopId: SHOP }),
    );
    expect(JSON.stringify(queueRow(r.original.id))).toBe(origBefore);
    expect(JSON.stringify(queueRow(r.attempt.id))).toBe(attemptBefore);
  });

  it("reconciliation runs before the flush and a healthy run reports nothing", async () => {
    session(A);
    vi.mocked(reconcileRecoveries).mockResolvedValue(undefined as never);
    const e = entry({ id: id(), user_id: A });
    await seedQueue(e);
    fetchResults([{ id: e.id, success: true }]);
    await flushQueue(SHOP);
    expect(reconcileRecoveries).toHaveBeenCalledWith(SHOP);
    expect(sentryModule.captureException).not.toHaveBeenCalled();
    expect(queueRow(e.id)!.status).toBe("synced");
  });
});
