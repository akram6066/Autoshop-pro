/**
 * Who owns a queue entry, and legacy (pre-ownership) entries: stamped at
 * enqueue, quarantined at the V10 upgrade, and never promoted, synced,
 * retried, discarded, counted or allowed to change local state.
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
import type { SyncCommand } from "@/types/app";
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
  serverMemberships,
  fetchResults,
  entry,
  legacySale,
  seedQueue,
  queueRow,
  setupOfflineQueueHarness,
} from "@/test/helpers/offlineQueueHarness";
import {
  clearLocalDataPreservingQueue,
  getPendingDeductions,
  seedCustomers,
  seedProducts,
} from "@/lib/db/instance";
import { useAuthStore } from "@/stores/authStore";
import { setSessionUserId } from "@/lib/sync/ownership";
import {
  classifyLegacyEntry,
  classifyLegacyQueue,
} from "@/lib/sync/legacyOwnership";
import {
  clearFailed,
  countOwnUnsynced,
  discardFailedCommand,
  enqueue,
  flushAllOwnQueues,
  flushQueue,
  getQueueCounts,
  retryFailed,
  retryFailedCommand,
} from "@/lib/sync/queue";

setupOfflineQueueHarness();

// ─── 1. Ownership stamping ────────────────────────────────────────────────────

describe("ownership of new entries", () => {
  it("T1: stamps the signed-in session user", async () => {
    session(A);
    const qid = await enqueue(
      SHOP,
      "RECORD_SALE",
      { sale: {} },
      { triggerFlush: false },
    );
    expect(queueRow(qid)).toMatchObject({
      status: "pending",
      user_id: A,
      owner_source: "session",
    });
  });

  it("T2: offline cold start stamps the persisted (last verified) id", async () => {
    useAuthStore.setState({ user: null, userId: A });
    const qid = await enqueue(SHOP, "RECORD_SALE", {}, { triggerFlush: false });
    expect(queueRow(qid)).toMatchObject({
      status: "pending",
      user_id: A,
      owner_source: "persisted",
    });
  });

  it("T2b: a known session user overrides (and rewrites) a stale persisted id", async () => {
    useAuthStore.setState({ user: null, userId: B });
    setSessionUserId(A);
    const qid = await enqueue(SHOP, "RECORD_SALE", {}, { triggerFlush: false });
    expect(queueRow(qid)?.user_id).toBe(A);
    expect(useAuthStore.getState().userId).toBe(A);
  });

  it("T3: no resolvable owner -> quarantined (owner_unknown), kept, never a guess", async () => {
    const qid = await enqueue(SHOP, "RECORD_SALE", {}, { triggerFlush: false });
    expect(queueRow(qid)).toMatchObject({
      status: "quarantined",
      user_id: null,
      quarantine_reason: "owner_unknown",
      quarantined_from: "pending",
    });
  });
});

// ─── 2. Legacy entries (V10 upgrade) ──────────────────────────────────────────

describe("legacy entries without user_id", () => {
  it("T4: a sale with a recorded actor is quarantined with that actor as CANDIDATE only", async () => {
    session(B); // signed-in user must NOT become the owner
    const e = legacySale(A);
    expect(classifyLegacyEntry(e)).toEqual({
      status: "quarantined",
      quarantined_from: "pending",
      quarantine_reason: "legacy_actor_unverified",
      legacy_actor_id: A,
      user_id: null,
    });
  });

  it("T5: payment and restock-movement actors are candidates; bad evidence is not", () => {
    const payment = entry({
      id: id(),
      command: "RECORD_CUSTOMER_PAYMENT",
      payload: {
        payment: { id: id(), customer_id: CUSTOMER, shop_id: SHOP, user_id: A },
      },
    });
    const movement = entry({
      id: id(),
      command: "RECORD_STOCK_MOVEMENT",
      status: "failed",
      payload: {
        movement: { id: id(), product_id: PRODUCT, shop_id: SHOP, user_id: A },
      },
    });
    expect(classifyLegacyEntry(payment)?.legacy_actor_id).toBe(A);
    expect(classifyLegacyEntry(movement)).toMatchObject({
      legacy_actor_id: A,
      quarantined_from: "failed",
    });

    // Provenance failures -> no candidate
    for (const bad of [
      legacySale("not-a-uuid"),
      legacySale(A, SHOP2),
      legacySale(null),
    ]) {
      expect(classifyLegacyEntry(bad)).toMatchObject({
        quarantine_reason: "legacy_owner_unknown",
        legacy_actor_id: null,
      });
    }
    const noItems = legacySale(A);
    delete (noItems.payload as Record<string, unknown>).items;
    expect(classifyLegacyEntry(noItems)?.quarantine_reason).toBe(
      "legacy_owner_unknown",
    );
  });

  it("T6: commands without recorded actors are quarantined; synced/owned entries untouched", async () => {
    for (const command of [
      "PROCESS_CUSTOMER_RETURN",
      "TRANSFER_STOCK",
      "RECORD_INVENTORY_MOVEMENT",
      "MANAGE_PRODUCT",
      "MANAGE_CUSTOMER",
      "CREATE_VARIANTS",
    ] as const) {
      expect(
        classifyLegacyEntry(entry({ id: id(), command, payload: {} }))
          ?.quarantine_reason,
      ).toBe("legacy_owner_unknown");
    }
    expect(
      classifyLegacyEntry(entry({ id: id(), status: "synced" })),
    ).toBeNull();
    expect(classifyLegacyEntry(entry({ id: id(), user_id: A }))).toBeNull();

    // The Dexie upgrade body applies the classification to a whole table.
    const legacy = legacySale(A);
    const owned = entry({ id: id(), user_id: B });
    await seedQueue(legacy, owned);
    await classifyLegacyQueue(db.sync_queue as never);
    expect(queueRow(legacy.id)).toMatchObject({
      status: "quarantined",
      legacy_actor_id: A,
    });
    expect(queueRow(owned.id)).toMatchObject({ status: "pending", user_id: B });
  });

  it("T7: a legacy entry is NEVER promoted, even when its payload actor is the signed-in user and the server confirms membership", async () => {
    const legacy = legacySale(A);
    const q = { ...legacy, ...classifyLegacyEntry(legacy)! };
    await seedQueue(q);
    const before = queueRow(q.id);
    session(A);
    serverMemberships([{ shop_id: SHOP, role: "owner" }]);
    fetchResults([{ id: legacy.id, success: true }]);

    for (let i = 0; i < 3; i++) await flushQueue(SHOP);
    await retryFailed(SHOP);
    await retryFailedCommand(SHOP, q.id);

    expect(global.fetch).not.toHaveBeenCalled();
    expect(queueRow(q.id)).toEqual(before); // still quarantined, unowned
    expect(queueRow(q.id)?.user_id).toBeNull();
  });

  it("T7b: REGRESSION — a legacy actor id edited in IndexedDB to the signed-in member is not trusted", async () => {
    // A's legacy sale; B (a real member of the shop) rewrites the locally
    // stored actor id — both the payload and legacy_actor_id — to B.
    const legacy = legacySale(A);
    const q = { ...legacy, ...classifyLegacyEntry(legacy)! };
    (q.payload as Record<string, Record<string, unknown>>).sale.user_id = B;
    q.legacy_actor_id = B;
    await seedQueue(q);
    session(B);
    serverMemberships([{ shop_id: SHOP, role: "staff" }]);
    fetchResults([{ id: q.id, success: true }]);
    const before = queueRow(q.id);

    // Every path that could send, promote or count the entry.
    await flushQueue(SHOP);
    await flushAllOwnQueues();
    await retryFailed(SHOP);
    await retryFailedCommand(SHOP, q.id);
    // Re-running the V10 classification must not re-derive an owner either.
    await classifyLegacyQueue(db.sync_queue as never);

    expect(global.fetch).not.toHaveBeenCalled();
    expect(queueRow(q.id)).toEqual(before);
    expect(queueRow(q.id)).toMatchObject({
      status: "quarantined",
      user_id: null,
      legacy_actor_id: B, // stored hint only; never used as owner
    });
    expect(queueRow(q.id)).not.toHaveProperty("owner_source");
    expect(await getQueueCounts(SHOP)).toMatchObject({ pending: 0, failed: 0 });
    expect(await countOwnUnsynced()).toBe(0);
  });

  it.each(["pending", "failed"] as const)(
    "T7d: a legacy entry whose actor id AND status were edited to %s (user_id still null) is never sent, retried, counted or discarded",
    async (tampered) => {
      const legacy = legacySale(A);
      const q = { ...legacy, ...classifyLegacyEntry(legacy)! };
      (q.payload as Record<string, Record<string, unknown>>).sale.user_id = B;
      q.legacy_actor_id = B;
      q.status = tampered;
      await seedQueue(q);
      // B is a server-confirmed OWNER of the shop: the strongest actor.
      session(B, "owner");
      serverMemberships([{ shop_id: SHOP, role: "owner" }]);
      fetchResults([{ id: q.id, success: true }]);
      const before = queueRow(q.id);

      for (let i = 0; i < 2; i++) await flushQueue(SHOP);
      await flushAllOwnQueues();
      await retryFailed(SHOP);
      await retryFailedCommand(SHOP, q.id);
      expect(await discardFailedCommand(SHOP, q.id)).toEqual({
        discarded: false,
      });
      await clearFailed(SHOP);

      expect(global.fetch).not.toHaveBeenCalled();
      expect(queueRow(q.id)).toEqual(before); // untouched, still unowned
      expect(await getQueueCounts(SHOP)).toMatchObject({
        pending: 0,
        failed: 0,
      });
      expect(await countOwnUnsynced()).toBe(0);
    },
  );

  it("T7e: enqueue with an explicit id never overwrites (promotes) a quarantined entry", async () => {
    const q = {
      ...legacySale(null),
      status: "quarantined" as const,
      quarantine_reason: "legacy_owner_unknown" as const,
      user_id: null,
    };
    await seedQueue(q);
    session(A);
    const before = queueRow(q.id);

    await expect(
      enqueue(
        SHOP,
        "TRANSFER_STOCK",
        { transfer: {} },
        {
          id: q.id,
          triggerFlush: false,
        },
      ),
    ).rejects.toThrow(/held for review/);
    expect(queueRow(q.id)).toEqual(before);

    // A fresh explicit id still enqueues normally.
    const fresh = id();
    await enqueue(
      SHOP,
      "TRANSFER_STOCK",
      { transfer: {} },
      {
        id: fresh,
        triggerFlush: false,
      },
    );
    expect(queueRow(fresh)).toMatchObject({ status: "pending", user_id: A });
  });

  it("T7f: clearFailed discards owned failures but skips an unowned (tampered legacy) one", async () => {
    session(A, "owner");
    serverMemberships([{ shop_id: SHOP, role: "owner" }]);
    const owned = entry({ id: id(), user_id: B, status: "failed" });
    const unowned = entry({ id: id(), user_id: null, status: "failed" });
    await seedQueue(owned, unowned);

    await clearFailed(SHOP);

    expect(queueRow(owned.id)).toBeUndefined();
    expect(queueRow(unowned.id)?.status).toBe("failed");
  });

  it("T7g: quarantined entries do not change seeded product visibility or customer balances / fields", async () => {
    const OFFLINE_CUSTOMER = id();
    const quarantine = (e: SyncCommand): SyncCommand => ({
      ...e,
      status: "quarantined",
      quarantine_reason: "legacy_owner_unknown",
      quarantined_from: "pending",
      user_id: null,
    });
    await seedQueue(
      quarantine(
        entry({
          id: id(),
          command: "MANAGE_PRODUCT",
          payload: { op: "DELETE", product: { id: PRODUCT, shop_id: SHOP } },
        }),
      ),
      quarantine(
        entry({
          id: id(),
          command: "RECORD_CUSTOMER_PAYMENT",
          payload: {
            payment: { id: id(), customer_id: CUSTOMER, amount: 100 },
          },
        }),
      ),
      quarantine(
        entry({
          id: id(),
          command: "RECORD_SALE",
          payload: {
            sale: {
              id: id(),
              customer_id: CUSTOMER,
              total_amount: 70,
              amount_paid: 0,
            },
            items: [],
          },
        }),
      ),
      quarantine(
        entry({
          id: id(),
          command: "MANAGE_CUSTOMER",
          payload: { op: "UPDATE", customer: { id: CUSTOMER, name: "Stale" } },
        }),
      ),
      quarantine(
        entry({
          id: id(),
          command: "MANAGE_CUSTOMER",
          payload: {
            op: "INSERT",
            customer: { id: OFFLINE_CUSTOMER, shop_id: SHOP },
          },
        }),
      ),
    );
    await db.customers.put({ id: OFFLINE_CUSTOMER, shop_id: SHOP } as never);

    const products = await seedProducts(SHOP, [
      { id: PRODUCT, shop_id: SHOP, quantity: 4, is_archived: false } as never,
    ]);
    expect(products.map((p) => p.id)).toEqual([PRODUCT]);
    expect(db.rows("products").map((r) => r.id)).toEqual([PRODUCT]);

    const customers = await seedCustomers(SHOP, [
      { id: CUSTOMER, shop_id: SHOP, name: "Real", balance: -500 } as never,
    ]);
    expect(customers).toEqual([
      { id: CUSTOMER, shop_id: SHOP, name: "Real", balance: -500 },
    ]);
    // The offline-created (quarantined) customer's local row is kept.
    expect(
      db
        .rows("customers")
        .map((r) => r.id)
        .sort(),
    ).toEqual([CUSTOMER, OFFLINE_CUSTOMER].sort());
  });

  it("T7h: control — the same entries, owned and pending, still apply locally", async () => {
    await seedQueue(
      entry({
        id: id(),
        user_id: A,
        command: "MANAGE_PRODUCT",
        payload: { op: "DELETE", product: { id: PRODUCT, shop_id: SHOP } },
      }),
      entry({
        id: id(),
        user_id: A,
        command: "RECORD_CUSTOMER_PAYMENT",
        payload: { payment: { id: id(), customer_id: CUSTOMER, amount: 100 } },
      }),
    );
    expect(
      await seedProducts(SHOP, [
        {
          id: PRODUCT,
          shop_id: SHOP,
          quantity: 4,
          is_archived: false,
        } as never,
      ]),
    ).toEqual([]);
    const [c] = await seedCustomers(SHOP, [
      { id: CUSTOMER, shop_id: SHOP, name: "Real", balance: -500 } as never,
    ]);
    expect(c.balance).toBe(-400);
  });

  it("T7c: quarantined entries are never retried, discarded, deducted or deleted on sign-out", async () => {
    const q = {
      ...legacySale(null),
      status: "quarantined" as const,
      quarantine_reason: "legacy_owner_unknown" as const,
    };
    await seedQueue(q);
    session(A, "owner");
    serverMemberships([{ shop_id: SHOP, role: "owner" }]);

    await retryFailed(SHOP);
    await retryFailedCommand(SHOP, q.id);
    expect(await discardFailedCommand(SHOP, q.id)).toEqual({
      discarded: false,
    });
    await clearFailed(SHOP);
    expect((await getPendingDeductions(SHOP, "product")).size).toBe(0);
    await clearLocalDataPreservingQueue();

    expect(queueRow(q.id)?.status).toBe("quarantined");
  });
});
