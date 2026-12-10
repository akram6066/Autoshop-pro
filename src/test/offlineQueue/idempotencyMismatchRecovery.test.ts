/**
 * An idempotency MISMATCH (23505, DETAIL 'idempotency_mismatch': this id / key already holds a
 * DIFFERENT request of the same user and shop) on the RECOVERY queue, and on unknown-outcome
 * movements. Companion to idempotencyMismatchClient.test.ts (which covers the ordinary queue).
 *
 * Required properties, each asserted below for all four commands:
 *   - permanent and visible: the recovery entry is FAILED and kept, the original stays held, nothing
 *     is retried (not by the flush, not by a retry button, not by a re-approval);
 *   - never classified as a duplicate key, a Sync conflict (another owner) or a proven-not-recorded
 *     refusal: its own code, its own recovery state "mismatch", its own refusal code
 *     "terminal_mismatch";
 *   - the SERVER's message is preserved word for word (never replaced by the canned text, never the
 *     "different user or shop" wording);
 *   - an unknown-outcome movement is never silently discarded: a discard asks the server again, gets
 *     the mismatch again, and refuses; clear-all reports it as blocked; it survives pruning.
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

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  A,
  PRODUCT,
  SHOP,
  db,
  entry,
  fetchResults,
  id,
  queueRow,
  seedQueue,
  session,
  setupOfflineQueueHarness,
} from "@/test/helpers/offlineQueueHarness";
import { PAYLOADS, asOwner, held } from "@/test/helpers/recoveryFixtures";
import {
  clearFailed,
  discardFailedCommand,
  flushQueue,
  retryFailed,
  retryFailedCommand,
  MovementDiscardBlockedError,
} from "@/lib/sync/queue";
import {
  RecoveryError,
  approveRecovery,
  dismissFailedRecovery,
} from "@/lib/sync/recoveryApproval";
import { reconcileRecoveries } from "@/lib/sync/recoveryOutcomes";
import { recoveryErrorMessage } from "@/components/shop/sync/useRecoveryActions";
import {
  HELD_STATE_LABEL,
  buildHeldOperations,
} from "@/lib/sync/recoverySummary";
import {
  RECOVERY_CONFLICT_MESSAGE,
  RECOVERY_ERROR_CODES,
  RECOVERY_MISMATCH_MESSAGE,
  recoveryLocalKey,
} from "@/lib/sync/recoveryProtocol";
import {
  isProvenNotRecordedRefusal,
  isUnknownOutcomeMovement,
} from "@/lib/sync/movementOutcome";
import { pruneOldData } from "@/lib/db/retention";
import { clearLocalDataPreservingQueue } from "@/lib/db/instance";
import type { SyncCommand } from "@/types/app";

setupOfflineQueueHarness();

const OK = { acknowledgedAttribution: true } as const;

// the real messages, read from the migration (one per RPC)
const MIGRATION = readFileSync(
  resolve(
    __dirname,
    "../../../supabase/migrations/20261205100000_idempotency_payload_fingerprints.sql",
  ),
  "utf8",
);
const SERVER_MESSAGES = {
  RECORD_SALE: "sale",
  RECORD_CUSTOMER_PAYMENT: "payment",
  PROCESS_CUSTOMER_RETURN: "return",
  RECORD_INVENTORY_MOVEMENT: "stock movement",
} as const;
const messageFor = (command: keyof typeof SERVER_MESSAGES): string => {
  const what = SERVER_MESSAGES[command];
  const m = MIGRATION.match(
    new RegExp(`'(Idempotency conflict: this ${what} was already [^']*)'`),
  );
  if (!m) throw new Error(`no mismatch message for ${what} in the migration`);
  return m[1].replace(/''/g, "'");
};

const fetchCalls = () => vi.mocked(global.fetch).mock.calls.length;

async function approved(command: keyof typeof PAYLOADS) {
  const payload = PAYLOADS[command]();
  const ret = (
    payload as { return?: { sale_id: string; sale_item_id: string } }
  ).return;
  asOwner({
    products: [{ id: PRODUCT, shop_id: SHOP }],
    customers: [{ id: "44444444-4444-4444-8444-444444444444", shop_id: SHOP }],
    sales: ret ? [{ id: ret.sale_id, shop_id: SHOP }] : [],
    sale_items: ret ? [{ id: ret.sale_item_id }] : [],
  });
  const original = held(command, payload);
  await seedQueue(original);
  await approveRecovery(SHOP, original.id, OK);
  return { original, key: recoveryLocalKey(original.id) };
}

const COMMANDS = Object.keys(SERVER_MESSAGES) as Array<
  keyof typeof SERVER_MESSAGES
>;

describe.each(COMMANDS)(
  "recovery of %s answered with an idempotency mismatch",
  (command) => {
    const reply = (opId: string) => [
      {
        id: opId,
        success: false,
        code: "idempotency_mismatch",
        error: messageFor(command),
      },
    ];

    it("is terminal and visible: the entry is failed and kept, the original is 'mismatch' (not 'conflict') with the SERVER's message", async () => {
      const { original, key } = await approved(command);
      fetchResults(reply(original.id));
      await flushQueue(SHOP);

      const message = messageFor(command);
      expect(queueRow(key)).toMatchObject({
        status: "failed",
        attempts: 1,
        error: message,
        recovery_failure_code: "idempotency_mismatch",
      });
      expect(queueRow(original.id)).toMatchObject({ status: "quarantined" });
      expect(queueRow(original.id)!.recovery).toMatchObject({
        state: "mismatch",
        code: "idempotency_mismatch",
        error: message, // preserved, not the canned text
      });
      // NOT classified as another owner's conflict, a duplicate key, or a rejection
      const r = queueRow(original.id)!.recovery!;
      expect(r.state).not.toBe("conflict");
      expect(r.code).not.toBe(RECOVERY_ERROR_CODES.conflict);
      expect(r.code).not.toBe(RECOVERY_ERROR_CODES.duplicateKey);
      expect(r.code).not.toBe(RECOVERY_ERROR_CODES.rejected);
      expect(r.error).not.toBe(RECOVERY_CONFLICT_MESSAGE);
      expect(r.error).not.toBe(RECOVERY_MISMATCH_MESSAGE); // the server's words, not the fallback
      expect(r.error).not.toMatch(/different user or shop/i);
    });

    it("is never retried: not by the flush, not by a retry button, not by a re-approval; no new id", async () => {
      const { original, key } = await approved(command);
      fetchResults(reply(original.id));
      await flushQueue(SHOP);

      for (let i = 0; i < 3; i++) await flushQueue(SHOP);
      expect(fetchCalls()).toBe(1);
      await retryFailed(SHOP);
      await retryFailedCommand(SHOP, key);
      expect(queueRow(key)!.status).toBe("failed");

      const before = JSON.stringify(db.rows("sync_queue"));
      const err = await approveRecovery(SHOP, original.id, {
        ...OK,
        causeFixed: true,
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RecoveryError);
      expect((err as RecoveryError).code).toBe("terminal_mismatch");
      expect((err as RecoveryError).code).not.toBe("terminal_conflict");
      expect((err as RecoveryError).message).toBe(messageFor(command));
      expect(recoveryErrorMessage(err)).toBe(messageFor(command));
      expect(recoveryErrorMessage(err)).not.toMatch(/different user or shop/i);
      expect(JSON.stringify(db.rows("sync_queue"))).toBe(before);
      expect(
        db
          .rows("sync_queue")
          .map((r) => r.id)
          .sort(),
      ).toEqual([original.id, key].sort());
    });

    it("is listed as terminal with its own label; dismissing the failed attempt keeps it terminal", async () => {
      const { original, key } = await approved(command);
      fetchResults(reply(original.id));
      await flushQueue(SHOP);

      const quarantined = db
        .rows("sync_queue")
        .filter((r) => r.status === "quarantined") as unknown as SyncCommand[];
      const recoveryEntries = new Map(
        (db.rows("sync_queue") as unknown as SyncCommand[])
          .filter((r) => r.id === key)
          .map((r) => [r.id, r]),
      );
      const [op] = buildHeldOperations(quarantined, recoveryEntries);
      expect(op).toMatchObject({
        state: "mismatch",
        terminal: true,
        canApprove: false,
        canDismiss: true,
      });
      expect(HELD_STATE_LABEL.mismatch).toBe(
        "Already recorded with different details",
      );
      expect(HELD_STATE_LABEL.mismatch).not.toBe(HELD_STATE_LABEL.conflict);

      const originalBefore = JSON.stringify(queueRow(original.id));
      await dismissFailedRecovery(SHOP, key);
      expect(queueRow(key)).toBeUndefined();
      expect(JSON.stringify(queueRow(original.id))).toBe(originalBefore);
      await expect(
        approveRecovery(SHOP, original.id, { ...OK, causeFixed: true }),
      ).rejects.toMatchObject({ code: "terminal_mismatch" });
    });

    it("the repair (reconcile) derives the same state from the stable code alone, keeping the stored message", async () => {
      const { original, key } = await approved(command);
      await db.sync_queue.update(key, {
        status: "failed",
        error: messageFor(command),
        recovery_failure_code: "idempotency_mismatch",
      });
      await reconcileRecoveries(SHOP);
      expect(queueRow(original.id)!.recovery).toMatchObject({
        state: "mismatch",
        code: "idempotency_mismatch",
        error: messageFor(command),
      });
    });
  },
);

describe("a mismatch is not 'proven not recorded' and never silently discards an unknown-outcome movement", () => {
  const MESSAGE = messageFor("RECORD_INVENTORY_MOVEMENT");
  const movement = () =>
    entry({
      id: id(),
      user_id: A,
      command: "RECORD_INVENTORY_MOVEMENT",
      status: "failed",
      attempts: 1,
      error: MESSAGE,
      failure_kind: "unknown",
      payload: {
        movement: {
          id: id(),
          shop_id: SHOP,
          product_id: PRODUCT,
          movement_type: "RESTOCK",
          quantity: 5,
          idempotency_key: "adj_mismatch_1",
        },
      },
    });
  const mismatchReply = (e: { id: string }) => [
    { id: e.id, success: false, code: "idempotency_mismatch", error: MESSAGE },
  ];

  it("the message is not a proven refusal and the entry is an unknown outcome", async () => {
    expect(isProvenNotRecordedRefusal(MESSAGE)).toBe(false);
    const e = movement();
    expect(isUnknownOutcomeMovement(e)).toBe(true);
  });

  it("a discard asks the server again, gets the mismatch again and REFUSES: still failed, nothing reversed, message kept", async () => {
    asOwner();
    const e = movement();
    await seedQueue(e);
    fetchResults(mismatchReply(e));
    const err = await discardFailedCommand(SHOP, e.id).catch((x: unknown) => x);
    expect(err).toBeInstanceOf(MovementDiscardBlockedError);
    expect((err as MovementDiscardBlockedError).reason).toBe("uncertain");
    expect((err as MovementDiscardBlockedError).message).toContain(MESSAGE);
    expect(queueRow(e.id)).toMatchObject({
      status: "failed",
      failure_kind: "unknown",
    });
    expect(isUnknownOutcomeMovement(queueRow(e.id)!)).toBe(true);
  });

  it("clear-all reports it as blocked and keeps it", async () => {
    asOwner();
    const e = movement();
    await seedQueue(e);
    fetchResults(mismatchReply(e));
    const summary = await clearFailed(SHOP);
    expect(summary.cleared).toBe(0);
    expect(summary.reconciled).toBe(0);
    expect(summary.blocked.map((b) => b.id)).toEqual([e.id]);
    expect(queueRow(e.id)).toMatchObject({ status: "failed" });
  });

  it("pruning and a local-data clear never remove it, however old it is", async () => {
    session(A, "owner");
    const e = {
      ...movement(),
      created_at: "2020-01-01T00:00:00.000Z",
    } as SyncCommand;
    await seedQueue(e);
    await pruneOldData();
    expect(queueRow(e.id)).toMatchObject({ status: "failed" });
    await clearLocalDataPreservingQueue();
    expect(queueRow(e.id)).toMatchObject({ status: "failed" });
  });

  it("an ordinary (non-movement) mismatch entry is kept failed and visible too: the owner decides, nothing is auto-discarded", async () => {
    session(A, "owner");
    const e = entry({
      id: id(),
      user_id: A,
      command: "RECORD_SALE",
      payload: { sale: { id: id() }, items: [] },
    });
    await seedQueue(e);
    fetchResults([
      {
        id: e.id,
        success: false,
        code: "idempotency_mismatch",
        error: messageFor("RECORD_SALE"),
      },
    ]);
    await flushQueue(SHOP);
    await pruneOldData();
    expect(queueRow(e.id)).toMatchObject({
      status: "failed",
      error: messageFor("RECORD_SALE"),
    });
  });
});
