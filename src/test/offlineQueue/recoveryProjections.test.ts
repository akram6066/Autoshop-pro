/**
 * What queued work does to the DISPLAYED stock and customer balances
 * (getPendingDeductions / seedProducts / seedCustomers), for recovery entries.
 *
 * Rule: a FAILED recovery attempt was not applied by the server (or, after a
 * conflict, another creator's application is already in the server figure) and
 * nothing retries it, so it must not subtract stock or move a balance. A
 * PENDING recovery entry is real work and projects like any pending entry.
 * Ordinary entries are unchanged: an ordinary FAILED entry still projects
 * until it is discarded. The held ORIGINAL never projects (it never reaches the
 * server).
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

import { describe, expect, it } from "vitest";
import {
  A,
  B,
  CUSTOMER,
  PRODUCT,
  SHOP,
  db,
  entry,
  id,
  queueRow,
  seedQueue,
  session,
  setupOfflineQueueHarness,
} from "@/test/helpers/offlineQueueHarness";
import { held, serverData } from "@/test/helpers/recoveryFixtures";
import {
  getPendingDeductions,
  seedCustomers,
  seedProducts,
} from "@/lib/db/instance";
import { dismissFailedRecovery } from "@/lib/sync/recoveryApproval";
import { reconcileRecoveries } from "@/lib/sync/recoveryOutcomes";
import { isQuarantinedEntry } from "@/lib/sync/quarantineMarkers";
import type { RecoveryState, SyncCommand } from "@/types/app";

setupOfflineQueueHarness();

const VARIANT = "55555555-5555-4555-8555-555555555555";

/** A credit sale: 3 units of PRODUCT, total 100, 40 paid -> 60 owed. */
const creditSale = () => {
  const saleId = id();
  return {
    sale: {
      id: saleId,
      shop_id: SHOP,
      customer_id: CUSTOMER,
      total_amount: 100,
      amount_paid: 40,
      user_id: A,
    },
    items: [
      {
        id: id(),
        sale_id: saleId,
        product_id: PRODUCT,
        quantity: 3,
        unit_price: 33,
      },
    ],
  };
};
const payment = () => ({
  payment: { id: id(), shop_id: SHOP, customer_id: CUSTOMER, amount: 75 },
});

type RecStatus = SyncCommand["status"];

/** A held original plus its recovery entry in the given status / state. */
function recovery(
  command: "RECORD_SALE" | "RECORD_CUSTOMER_PAYMENT",
  payload: Record<string, unknown>,
  status: RecStatus,
  state: RecoveryState,
) {
  const original = held(command, payload, {
    recovery: {
      state,
      entry_id: "pending-key",
      approved_by: B,
      approved_at: "2026-11-13T09:00:00.000Z",
      approvals: 1,
    },
  });
  const key = `recovery:${original.id}`;
  original.recovery!.entry_id = key;
  const attempt = entry({
    id: key,
    command,
    payload,
    user_id: B,
    wire_id: original.id,
    recovered_from: original.id,
    recovery_approved_by: B,
    status,
    attempts: status === "failed" ? 1 : 0,
  });
  return { original, attempt, key };
}

const projectedStock = async (qty = 10) =>
  (
    await seedProducts(SHOP, [
      {
        id: PRODUCT,
        shop_id: SHOP,
        quantity: qty,
        is_archived: false,
      } as never,
    ])
  ).find((p) => p.id === PRODUCT)!.quantity;
const projectedBalance = async (balance = 0) =>
  (
    await seedCustomers(SHOP, [
      { id: CUSTOMER, shop_id: SHOP, name: "C", balance } as never,
    ])
  ).find((c) => c.id === CUSTOMER)!.balance;

// ─── a FAILED recovery attempt projects nothing ───────────────────────────────

describe("a failed recovery attempt does not change displayed stock or balances", () => {
  it.each(["conflict", "blocked", "retryable"] as const)(
    "failed sale (%s): no stock deduction and no extra customer debt",
    async (state) => {
      const r = recovery("RECORD_SALE", creditSale(), "failed", state);
      await seedQueue(r.original, r.attempt);

      expect((await getPendingDeductions(SHOP, "product")).size).toBe(0);
      expect((await getPendingDeductions(SHOP, "variant")).size).toBe(0);
      expect(await projectedStock(10)).toBe(10);
      expect(await projectedBalance(0)).toBe(0);
    },
  );

  it.each(["conflict", "blocked", "retryable"] as const)(
    "failed payment (%s): the balance does not move",
    async (state) => {
      const r = recovery("RECORD_CUSTOMER_PAYMENT", payment(), "failed", state);
      await seedQueue(r.original, r.attempt);
      expect(await projectedBalance(-500)).toBe(-500);
    },
  );

  it("a failed variant sale deducts nothing from the variant either", async () => {
    const p = creditSale();
    (p.items[0] as Record<string, unknown>).variant_id = VARIANT;
    const r = recovery("RECORD_SALE", p, "failed", "conflict");
    await seedQueue(r.original, r.attempt);
    expect((await getPendingDeductions(SHOP, "variant")).size).toBe(0);
  });

  it("a conflict does not count twice: another creator's sale is already in the server figure", async () => {
    const r = recovery("RECORD_SALE", creditSale(), "failed", "conflict");
    await seedQueue(r.original, r.attempt);
    // the server already deducted the winner's 3 units: 10 -> 7
    expect(await projectedStock(7)).toBe(7);
    expect(await projectedBalance(-60)).toBe(-60);
  });

  it("when a failed attempt is re-approved (pending again) the projection returns, and leaves again if it fails again", async () => {
    const r = recovery("RECORD_SALE", creditSale(), "failed", "blocked");
    await seedQueue(r.original, r.attempt);
    expect(await projectedStock(10)).toBe(10);

    await db.sync_queue.update(r.key, { status: "pending", attempts: 0 });
    expect(await projectedStock(10)).toBe(7);

    await db.sync_queue.update(r.key, { status: "failed", attempts: 1 });
    expect(await projectedStock(10)).toBe(10);
  });
});

// ─── a PENDING recovery entry projects like any pending entry ─────────────────

describe("a pending recovery entry still affects the local projection correctly", () => {
  it("sale: deducts its quantity once and adds its debt once (the held original adds nothing)", async () => {
    const r = recovery("RECORD_SALE", creditSale(), "pending", "in_progress");
    await seedQueue(r.original, r.attempt);

    const deductions = await getPendingDeductions(SHOP, "product");
    expect(deductions.get(PRODUCT)).toBe(3); // 3, not 6
    expect(await projectedStock(10)).toBe(7);
    expect(await projectedBalance(0)).toBe(-60);
  });

  it("variant sale deducts from the variant", async () => {
    const p = creditSale();
    (p.items[0] as Record<string, unknown>).variant_id = VARIANT;
    const r = recovery("RECORD_SALE", p, "pending", "in_progress");
    await seedQueue(r.original, r.attempt);
    expect((await getPendingDeductions(SHOP, "variant")).get(VARIANT)).toBe(3);
  });

  it("payment: adds its amount once", async () => {
    const r = recovery(
      "RECORD_CUSTOMER_PAYMENT",
      payment(),
      "pending",
      "in_progress",
    );
    await seedQueue(r.original, r.attempt);
    expect(await projectedBalance(-500)).toBe(-425);
  });

  it("an operation that was held and never approved projects nothing", async () => {
    await seedQueue(held("RECORD_SALE", creditSale()));
    expect(await projectedStock(10)).toBe(10);
    expect(await projectedBalance(0)).toBe(0);
  });
});

// ─── ordinary entries are unchanged ───────────────────────────────────────────

describe("ordinary entries keep their existing behaviour", () => {
  it("an ordinary FAILED sale still projects (until it is discarded)", async () => {
    await seedQueue(
      entry({
        id: id(),
        user_id: A,
        command: "RECORD_SALE",
        payload: creditSale(),
        status: "failed",
        attempts: 5,
      }),
    );
    expect((await getPendingDeductions(SHOP, "product")).get(PRODUCT)).toBe(3);
    expect(await projectedStock(10)).toBe(7);
    expect(await projectedBalance(0)).toBe(-60);
  });

  it("an ordinary failed payment still moves the balance", async () => {
    await seedQueue(
      entry({
        id: id(),
        user_id: A,
        command: "RECORD_CUSTOMER_PAYMENT",
        payload: payment(),
        status: "failed",
      }),
    );
    expect(await projectedBalance(-500)).toBe(-425);
  });

  it("an ordinary PENDING sale projects", async () => {
    await seedQueue(
      entry({
        id: id(),
        user_id: A,
        command: "RECORD_SALE",
        payload: creditSale(),
      }),
    );
    expect(await projectedStock(10)).toBe(7);
  });

  it("an ordinary failed sale that was rolled back (discarded) no longer projects", async () => {
    await seedQueue(
      entry({
        id: id(),
        user_id: A,
        command: "RECORD_SALE",
        payload: { ...creditSale(), __rolledBack: true },
        status: "failed",
      }),
    );
    expect(await projectedStock(10)).toBe(10);
  });

  it("a failed recovery next to an ordinary failed sale: only the ordinary one projects", async () => {
    const r = recovery("RECORD_SALE", creditSale(), "failed", "blocked");
    await seedQueue(
      r.original,
      r.attempt,
      entry({
        id: id(),
        user_id: A,
        command: "RECORD_SALE",
        payload: creditSale(),
        status: "failed",
      }),
    );
    expect((await getPendingDeductions(SHOP, "product")).get(PRODUCT)).toBe(3);
    expect(await projectedBalance(0)).toBe(-60);
  });
});

// ─── removing a failed attempt ────────────────────────────────────────────────

describe("removing a failed recovery attempt", () => {
  const asOwner = () => {
    session(B, "owner");
    serverData({ role: "owner" });
  };

  it.each(["conflict", "blocked", "retryable"] as const)(
    "(%s) deletes only the attempt: the original is byte-identical, still held, and the projection is unchanged",
    async (state) => {
      asOwner();
      const r = recovery("RECORD_SALE", creditSale(), "failed", state);
      r.original.recovery!.error = "reason it failed";
      await seedQueue(r.original, r.attempt);
      const originalBefore = JSON.stringify(queueRow(r.original.id));
      const stockBefore = await projectedStock(10);
      const balanceBefore = await projectedBalance(0);

      await dismissFailedRecovery(SHOP, r.key);

      expect(queueRow(r.key)).toBeUndefined();
      expect(JSON.stringify(queueRow(r.original.id))).toBe(originalBefore);
      expect(isQuarantinedEntry(queueRow(r.original.id)!)).toBe(true);
      expect(queueRow(r.original.id)!.status).toBe("quarantined");
      expect(queueRow(r.original.id)!.recovery).toMatchObject({
        state,
        error: "reason it failed",
      });
      expect(await projectedStock(10)).toBe(stockBefore);
      expect(await projectedBalance(0)).toBe(balanceBefore);
      expect(db.rows("sync_queue")).toHaveLength(1);
    },
  );

  it("the repair pass leaves the original alone afterwards (it does not resurrect or complete it)", async () => {
    asOwner();
    const r = recovery("RECORD_SALE", creditSale(), "failed", "blocked");
    await seedQueue(r.original, r.attempt);
    await dismissFailedRecovery(SHOP, r.key);
    const before = JSON.stringify(queueRow(r.original.id));
    await reconcileRecoveries(SHOP);
    expect(JSON.stringify(queueRow(r.original.id))).toBe(before);
    expect(queueRow(r.original.id)!.recovered_at).toBeUndefined();
  });
});
