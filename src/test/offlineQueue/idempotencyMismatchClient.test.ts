/**
 * Client side of 20261205100000_idempotency_payload_fingerprints.sql: when the server answers
 * "this id / key already holds a DIFFERENT request" (23505, DETAIL 'idempotency_mismatch'),
 * the client must
 *   - show the server's own message unchanged (friendlyError must not rewrite it to the
 *     misleading "This already exists. Please use a different name or SKU");
 *   - never treat it as an ordinary duplicate-key retry (code duplicate_key);
 *   - never treat it as the proven-not-recorded refusal that lets a movement be discarded;
 *   - keep the queued entry, mark it FAILED and visible, and not re-send it;
 *   - give the owner-review recovery a terminal state, not a re-approvable one.
 *
 * The messages are read from the migration itself, so the SQL and this test cannot drift apart.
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
vi.mock("@/lib/api/logger", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
  logRequest: vi.fn(),
}));

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  A,
  SHOP,
  id,
  session,
  fetchResults,
  entry,
  seedQueue,
  queueRow,
  setupOfflineQueueHarness,
} from "@/test/helpers/offlineQueueHarness";
import { friendlyError } from "@/lib/api/errors";
import {
  isDeterministicBusinessError,
  isTransientCommandError,
} from "@/lib/sync/syncProtocol";
import {
  IDEMPOTENCY_MISMATCH_DETAIL,
  RECOVERY_ERROR_CODES,
  classifyRecoveryDbError,
  isRecoveryConflict,
} from "@/lib/sync/recoveryProtocol";
import {
  classifyMovementResult,
  isProvenNotRecordedRefusal,
  isUnknownOutcomeMovement,
} from "@/lib/sync/movementOutcome";
import { replayMovement } from "@/lib/sync/movementReplay";
import { runSyncCommand } from "@/app/api/sync/_lib/runSyncCommand";
import { flushQueue, getQueueCounts } from "@/lib/sync/queue";

setupOfflineQueueHarness();

const MIGRATION = readFileSync(
  resolve(
    __dirname,
    "../../../supabase/migrations/20261205100000_idempotency_payload_fingerprints.sql",
  ),
  "utf8",
);
const MESSAGES = [
  ...new Set(
    [
      ...MIGRATION.matchAll(
        /RAISE EXCEPTION '((?:[^']|'')*Idempotency conflict: (?:[^']|'')+)'\s+USING ERRCODE = '(\w+)', DETAIL = '(\w+)'/g,
      ),
    ].map((m) => `${m[2]}|${m[3]}|${m[1].replace(/''/g, "'")}`),
  ),
].map((s) => {
  const [code, detail, message] = s.split("|");
  return { code, detail, message };
});

const COMMANDS = [
  ["RECORD_SALE", { sale: {}, items: [] }],
  ["RECORD_CUSTOMER_PAYMENT", { payment: {} }],
  ["RECORD_INVENTORY_MOVEMENT", { movement: {} }],
  ["PROCESS_CUSTOMER_RETURN", { return: {} }],
] as const;

describe("the mismatch messages raised by the migration", () => {
  it("there is one per RPC (4), all 23505 with DETAIL idempotency_mismatch", () => {
    expect(MESSAGES).toHaveLength(4);
    expect(new Set(MESSAGES.map((m) => m.code))).toEqual(new Set(["23505"]));
    expect(new Set(MESSAGES.map((m) => m.detail))).toEqual(
      new Set([IDEMPOTENCY_MISMATCH_DETAIL]),
    );
  });

  it.each(MESSAGES)(
    "'$message': friendlyError keeps it; it is permanent, not transient, not a Sync conflict, not a proven refusal",
    ({ code, message }) => {
      expect(friendlyError({ code, message }, "fallback")).toBe(message);
      expect(isDeterministicBusinessError(message)).toBe(true);
      expect(isTransientCommandError(message)).toBe(false);
      expect(isRecoveryConflict(message)).toBe(false); // does not start with "Sync conflict:"
      expect(isProvenNotRecordedRefusal(message)).toBe(false);
      expect(classifyMovementResult({ error: message })).toBe("unknown");
      expect(
        classifyMovementResult({
          error: message,
          code: "idempotency_mismatch",
        }),
      ).toBe("unknown");
      expect(message).not.toMatch(
        /duplicate key|unique|constraint|already exists/i,
      );
    },
  );
});

describe("classifyRecoveryDbError", () => {
  it("a mismatch is its OWN code, checked before the duplicate-key class", () => {
    expect(
      classifyRecoveryDbError({
        code: "23505",
        details: "idempotency_mismatch",
        message: "x",
      }),
    ).toBe(RECOVERY_ERROR_CODES.mismatch);
    expect(RECOVERY_ERROR_CODES.mismatch).toBe("idempotency_mismatch");
    expect(RECOVERY_ERROR_CODES.mismatch).not.toBe(
      RECOVERY_ERROR_CODES.duplicateKey,
    );
    expect(RECOVERY_ERROR_CODES.mismatch).not.toBe(
      RECOVERY_ERROR_CODES.conflict,
    );
  });
  it("the neighbours are unchanged: sync_conflict, a raw unique violation, a rejection", () => {
    expect(
      classifyRecoveryDbError({ code: "23505", details: "sync_conflict" }),
    ).toBe("idempotency_conflict");
    expect(
      classifyRecoveryDbError({
        code: "23505",
        message: 'duplicate key value violates unique constraint "x"',
      }),
    ).toBe("duplicate_key");
    expect(
      classifyRecoveryDbError({ code: "22023", message: "Invalid sale" }),
    ).toBe("rejected");
  });
});

describe("/api/sync", () => {
  const run = (command: string, payload: object, error: object | null) =>
    runSyncCommand(
      {
        id: "22222222-2222-4222-8222-222222222222",
        owner_user_id: A,
        command,
        payload,
        created_at: "2026-12-05T08:00:00.000Z",
      } as never,
      {
        user: { id: A } as never,
        supabase: {
          rpc: vi.fn().mockResolvedValue({ data: null, error }),
        } as never,
        shopId: SHOP,
      },
    );

  it.each(COMMANDS)(
    "%s: a mismatch comes back as a non-transient failure with the stable code, for an ordinary command too",
    async (command, payload) => {
      const { code, message, detail } = MESSAGES[0];
      const r = await run(command, payload, { code, message, details: detail });
      expect(r).toEqual({
        id: "22222222-2222-4222-8222-222222222222",
        success: false,
        error: message,
        code: "idempotency_mismatch",
      });
    },
  );

  it("an ordinary raw duplicate key or a sync_conflict carries NO code (unchanged)", async () => {
    const dup = await run(
      "RECORD_SALE",
      { sale: {}, items: [] },
      {
        code: "23505",
        message: 'duplicate key value violates unique constraint "sales_pkey"',
      },
    );
    expect(dup.code).toBeUndefined();
    const conflict = await run(
      "RECORD_SALE",
      { sale: {}, items: [] },
      {
        code: "23505",
        message:
          "Sync conflict: this sale id is already used by another shop or user. The sale was not recorded.",
        details: "sync_conflict",
      },
    );
    expect(conflict.code).toBeUndefined();
  });
});

describe("the queue", () => {
  const { message } = MESSAGES[0];
  const result = (e: { id: string }) => [
    { id: e.id, success: false, error: message, code: "idempotency_mismatch" },
  ];

  it.each([
    ["RECORD_SALE", { sale: { id: "s" }, items: [] }],
    ["RECORD_CUSTOMER_PAYMENT", { payment: { id: "p" } }],
    ["PROCESS_CUSTOMER_RETURN", { return: { id: "r" } }],
  ] as const)(
    "%s: the entry is KEPT as failed with the server's message (attempts 1), shown, and never re-sent",
    async (command, payload) => {
      session(A);
      const e = entry({ id: id(), user_id: A, command, payload });
      await seedQueue(e);
      fetchResults(result(e));
      await flushQueue(SHOP);
      expect(queueRow(e.id)).toMatchObject({
        status: "failed",
        attempts: 1,
        error: message,
      });
      expect(await getQueueCounts(SHOP)).toMatchObject({
        pending: 0,
        failed: 1,
        firstError: message,
      });
      await flushQueue(SHOP);
      await flushQueue(SHOP);
      expect(global.fetch).toHaveBeenCalledTimes(1);
      expect(queueRow(e.id)?.status).toBe("failed");
    },
  );

  it("a movement entry becomes an UNKNOWN outcome (never 'refused'), so it can only be resolved by the server's answer", async () => {
    session(A);
    const e = entry({
      id: id(),
      user_id: A,
      command: "RECORD_INVENTORY_MOVEMENT",
      payload: {
        movement: {
          id: id(),
          product_id: id(),
          movement_type: "RESTOCK",
          quantity: 5,
        },
      },
    });
    await seedQueue(e);
    fetchResults(result(e));
    await flushQueue(SHOP);
    const row = queueRow(e.id)!;
    expect(row).toMatchObject({
      status: "failed",
      error: message,
      failure_kind: "unknown",
    });
    expect(isUnknownOutcomeMovement(row)).toBe(true);
  });

  it("replaying that movement gets the mismatch again: UNCERTAIN, never 'refused' (so nothing is reversed)", async () => {
    session(A);
    const e = entry({
      id: id(),
      user_id: A,
      command: "RECORD_INVENTORY_MOVEMENT",
      payload: {
        movement: {
          id: id(),
          product_id: id(),
          movement_type: "RESTOCK",
          quantity: 5,
        },
      },
    });
    fetchResults(result(e));
    const out = await replayMovement({ ...e, status: "failed" });
    // reached the server and was answered with the mismatch (not an ownership / network shortcut)
    expect(out).toEqual({ kind: "uncertain", reason: message });
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
});
