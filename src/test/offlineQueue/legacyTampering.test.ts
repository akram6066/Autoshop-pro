/**
 * Tampering with a quarantined (legacy / owner-unknown) queue entry in
 * IndexedDB, e.g. from DevTools on a shared device.
 *
 * What the client can enforce: an entry that still carries ANY quarantine
 * marker (status "quarantined", quarantine_reason, quarantined_from, or a
 * legacy_actor_id key) is never sent, retried, counted, discarded, deleted
 * or applied to local stock / balances — whatever its status and user_id
 * were edited to.
 *
 * What it cannot: an entry whose markers were ALL removed is byte-for-byte
 * a normal entry of whoever it now names. T-TAMPER-LIMIT documents that
 * boundary: such an entry is sent as the signed-in user (the server then
 * attributes it to that user, see report), exactly like a request they
 * could have crafted themselves.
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
  PRODUCT,
  db,
  session,
  serverMemberships,
  fetchResults,
  sentCommands,
  legacySale,
  seedQueue,
  queueRow,
  setupOfflineQueueHarness,
  authServerUser,
  entry,
  id,
  mockGetUser,
} from "@/test/helpers/offlineQueueHarness";
import { SyncNotAuthorizedError } from "@/lib/sync/queue";
import {
  clearLocalDataPreservingQueue,
  getPendingDeductions,
  pruneOldData,
  seedInventoryLevels,
} from "@/lib/db/instance";
import { classifyLegacyEntry } from "@/lib/sync/legacyOwnership";
import {
  clearFailed,
  countOwnUnsynced,
  discardFailedCommand,
  exportQuarantinedEntries,
  flushAllOwnQueues,
  flushQueue,
  getQueueCounts,
  retryFailed,
  retryFailedCommand,
} from "@/lib/sync/queue";

setupOfflineQueueHarness();

const ROOM = "55555555-5555-4555-8555-555555555555";

/** A's legacy sale, quarantined by the V10 upgrade (all markers present). */
function quarantinedLegacySale(): SyncCommand {
  const legacy = legacySale(A);
  (legacy.payload.items as Array<Record<string, unknown>>)[0].room_id = ROOM;
  return { ...legacy, ...classifyLegacyEntry(legacy)! };
}

/** B, a server-verified OWNER of SHOP, is signed in (strongest attacker). */
function signInOwnerB() {
  session(B, "owner");
  serverMemberships([{ shop_id: SHOP, role: "owner" }]);
}

/** Run every action that could send, promote, count or discard an entry. */
async function tryEverything(entryId: string) {
  for (let i = 0; i < 2; i++) await flushQueue(SHOP);
  await flushAllOwnQueues();
  await retryFailed(SHOP);
  await retryFailedCommand(SHOP, entryId);
  const discard = await discardFailedCommand(SHOP, entryId);
  await clearFailed(SHOP);
  return { discard };
}

describe("tampered quarantined entries", () => {
  it.each(["pending", "failed"] as const)(
    "T-TAMPER-1: status edited to %s AND user_id edited to the signed-in owner (markers left) -> never sent, retried, counted or discarded",
    async (status) => {
      const q: SyncCommand = {
        ...quarantinedLegacySale(),
        status,
        user_id: B,
        owner_source: "session",
        attempts: status === "failed" ? 5 : 0,
      };
      await seedQueue(q);
      signInOwnerB();
      fetchResults([{ id: q.id, success: true }]);
      const before = queueRow(q.id);

      const { discard } = await tryEverything(q.id);

      expect(global.fetch).not.toHaveBeenCalled();
      expect(discard).toEqual({ discarded: false });
      expect(queueRow(q.id)).toEqual(before);
      expect(await getQueueCounts(SHOP)).toMatchObject({
        pending: 0,
        failed: 0,
      });
      expect(await countOwnUnsynced()).toBe(0);
    },
  );

  it.each([
    ["quarantine_reason", { quarantine_reason: "legacy_owner_unknown" }],
    ["quarantined_from", { quarantined_from: "pending" }],
    ["legacy_actor_id (even null)", { legacy_actor_id: null }],
  ] as const)(
    "T-TAMPER-2: any single remaining marker (%s) keeps an owned, pending/failed entry inert",
    async (_l, marker) => {
      const base = legacySale(A);
      const pending: SyncCommand = {
        ...base,
        status: "pending",
        user_id: B,
        owner_source: "session",
        ...marker,
      };
      const failed: SyncCommand = {
        ...legacySale(A),
        status: "failed",
        attempts: 5,
        user_id: B,
        owner_source: "session",
        ...marker,
      };
      await seedQueue(pending, failed);
      signInOwnerB();
      fetchResults([{ id: pending.id, success: true }]);

      await tryEverything(failed.id);

      expect(global.fetch).not.toHaveBeenCalled();
      expect(queueRow(pending.id)?.status).toBe("pending");
      expect(queueRow(failed.id)).toMatchObject({
        status: "failed",
        attempts: 5,
      });
    },
  );

  it("T-TAMPER-3: status edited to synced (markers left) -> still kept by the sign-out clear and the 90-day prune", async () => {
    const q: SyncCommand = {
      ...quarantinedLegacySale(),
      status: "synced",
      created_at: "2025-01-01T00:00:00.000Z",
    };
    const saleId = (q.payload.sale as { id: string }).id;
    await db.sales.put({
      id: saleId,
      synced: true,
      created_at: "2025-01-01T00:00:00.000Z",
    } as never);
    await seedQueue(q);

    await pruneOldData();
    await clearLocalDataPreservingQueue();

    expect(queueRow(q.id)).toEqual(q);
    expect(db.rows("sales").map((r) => r.id)).toEqual([saleId]);
  });

  it("T-TAMPER-4: a tampered pending legacy sale never changes local stock (products or room levels)", async () => {
    const q: SyncCommand = {
      ...quarantinedLegacySale(),
      status: "pending",
      user_id: B,
      payload: {
        ...quarantinedLegacySale().payload,
        __localDeltaApplied: true,
      },
    };
    await seedQueue(q);

    expect((await getPendingDeductions(SHOP, "product")).size).toBe(0);
    const levels = await seedInventoryLevels(SHOP, [
      { room_id: ROOM, product_id: PRODUCT, variant_id: null, quantity: 5 },
    ]);
    expect(levels).toEqual([
      { room_id: ROOM, product_id: PRODUCT, variant_id: null, quantity: 5 },
    ]);
    expect(queueRow(q.id)).toEqual(q); // no __appliedDeltas rewrite either
  });

  it("T-TAMPER-5: the owner's export still lists a quarantined entry whose status was edited", async () => {
    const q: SyncCommand = {
      ...quarantinedLegacySale(),
      status: "pending",
      user_id: B,
    };
    await seedQueue(q);
    signInOwnerB();

    const out = await exportQuarantinedEntries(SHOP);

    expect(out.entries.map((e) => e.id)).toEqual([q.id]);
    expect(queueRow(q.id)).toEqual(q);
  });

  // Documents the boundary the client CANNOT enforce. If every marker is
  // removed, the entry is indistinguishable from one B created; it is sent
  // as B (owner_user_id = B, i.e. the live session). The server re-checks
  // that against B's verified JWT and attributes the effects to B.
  it("T-TAMPER-LIMIT: with ALL markers removed the entry is a normal entry of the signed-in user and is sent as that user", async () => {
    const {
      quarantine_reason: _r,
      quarantined_from: _f,
      legacy_actor_id: _a,
      ...stripped
    } = quarantinedLegacySale();
    const q: SyncCommand = {
      ...stripped,
      status: "pending",
      user_id: B,
      owner_source: "session",
    };
    await seedQueue(q);
    signInOwnerB();
    fetchResults([{ id: q.id, success: true }]);

    await flushQueue(SHOP);

    expect(sentCommands().map((c) => [c.id, c.owner_user_id])).toEqual([
      [q.id, B],
    ]);
  });
});

describe("owner-only actions verify identity with the Auth server, not local data", () => {
  /** A failed, owned (non-legacy) entry of another member. */
  async function failedEntryOfA() {
    const e = entry({ id: id(), user_id: A, status: "failed", attempts: 5 });
    await seedQueue(e);
    return e;
  }

  it("T-AUTH-1: local session forged to owner B, but the token belongs to staff A -> discard, clear and export refused", async () => {
    const e = await failedEntryOfA();
    session(B, "owner"); // local session / store say B (an owner)
    authServerUser(A); // the Auth server says the token is A's
    // RLS: A may read only A's own row, where A is staff.
    serverMemberships([{ shop_id: SHOP, role: "staff" }]);

    await expect(discardFailedCommand(SHOP, e.id)).rejects.toBeInstanceOf(
      SyncNotAuthorizedError,
    );
    await expect(clearFailed(SHOP)).rejects.toBeInstanceOf(
      SyncNotAuthorizedError,
    );
    await expect(exportQuarantinedEntries(SHOP)).rejects.toBeInstanceOf(
      SyncNotAuthorizedError,
    );
    expect(queueRow(e.id)?.status).toBe("failed");
  });

  it.each([
    ["rejects the token", () => authServerUser(null)],
    [
      "is unreachable",
      () => mockGetUser.mockRejectedValue(new TypeError("Failed to fetch")),
    ],
  ])(
    "T-AUTH-2: the Auth server %s -> no owner action, even with a cached owner session and owner row",
    async (_l, setAuth) => {
      const e = await failedEntryOfA();
      session(B, "owner");
      serverMemberships([{ shop_id: SHOP, role: "owner" }]);
      setAuth();

      await expect(discardFailedCommand(SHOP, e.id)).rejects.toBeInstanceOf(
        SyncNotAuthorizedError,
      );
      await expect(exportQuarantinedEntries(SHOP)).rejects.toBeInstanceOf(
        SyncNotAuthorizedError,
      );
      expect(queueRow(e.id)?.status).toBe("failed");
    },
  );

  it("T-AUTH-3: control — a verified owner can still discard a normal failed entry", async () => {
    const e = await failedEntryOfA();
    session(B, "owner");
    serverMemberships([{ shop_id: SHOP, role: "owner" }]);

    expect(await discardFailedCommand(SHOP, e.id)).toEqual({ discarded: true });
    expect(queueRow(e.id)).toBeUndefined();
  });
});
