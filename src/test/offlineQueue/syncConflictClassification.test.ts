/**
 * Phase 1 client side: the "Sync conflict: ..." errors raised by the sync
 * RPCs (final definitions: supabase/migrations/
 * 20261113170000_scope_sync_idempotency_to_creator.sql)
 * must reach the client unchanged and become a VISIBLE failed entry — never
 * marked synced, never retried endlessly.
 *
 * The messages are read from the migration itself, so the SQL and this test
 * cannot drift apart.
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
import { runSyncCommand } from "@/app/api/sync/_lib/runSyncCommand";
import { flushQueue, getQueueCounts } from "@/lib/sync/queue";

setupOfflineQueueHarness();

const MIGRATION = resolve(
  __dirname,
  "../../../supabase/migrations/20261113170000_scope_sync_idempotency_to_creator.sql",
);
const MESSAGES = [
  ...new Set(
    [
      ...readFileSync(MIGRATION, "utf8").matchAll(
        /RAISE EXCEPTION '(Sync conflict: [^']+)' USING ERRCODE = '(\w+)'/g,
      ),
    ].map((m) => `${m[2]}|${m[1]}`),
  ),
].map((s) => {
  const [code, message] = s.split("|");
  return { code, message };
});

/** Which RPC each /api/sync command calls, with a payload that passes dispatch. */
const COMMANDS = [
  ["RECORD_SALE", { sale: {}, items: [] }],
  ["RECORD_CUSTOMER_PAYMENT", { payment: {} }],
  ["RECORD_INVENTORY_MOVEMENT", { movement: {} }],
  ["RECORD_STOCK_MOVEMENT", { movement: {} }],
  ["PROCESS_CUSTOMER_RETURN", { return: {} }],
  ["CREATE_VARIANTS", { variants: [] }],
] as const;

describe("Sync conflict errors from the Phase 1 RPCs", () => {
  it("the final migration raises one conflict message per case (9), all SQLSTATE 23505", () => {
    expect(MESSAGES.map((m) => m.message).sort()).toEqual(
      [
        "Sync conflict: this idempotency key is already used by another shop or user. The sale was not recorded.",
        "Sync conflict: this payment id is already used by another shop or user. The payment was not recorded.",
        "Sync conflict: this return id is already used by another shop or user. The return was not processed.",
        "Sync conflict: this return id or idempotency key is already used by another shop or user. The return was not processed.",
        "Sync conflict: this return idempotency key is already used by another user. The return was not processed.",
        "Sync conflict: this sale id is already used by another shop or user. The sale was not recorded.",
        "Sync conflict: this stock movement id is already used by another shop or user. The movement was not recorded.",
        "Sync conflict: this stock movement idempotency key is already used by another user. The movement was not recorded.",
        "Sync conflict: a variant id is already used by another product or shop. No variants were saved.",
      ].sort(),
    );
    expect(new Set(MESSAGES.map((m) => m.code))).toEqual(new Set(["23505"]));
  });

  it.each(MESSAGES)(
    "friendlyError passes '$message' through unchanged; it is permanent, not transient",
    ({ code, message }) => {
      expect(friendlyError({ code, message }, "fallback")).toBe(message);
      expect(isDeterministicBusinessError(message)).toBe(true);
      expect(isTransientCommandError(message)).toBe(false);
    },
  );

  it.each(COMMANDS)(
    "/api/sync returns the conflict for %s as a non-transient failure",
    async (command, payload) => {
      const { code, message } = MESSAGES[0];
      const rpc = vi
        .fn()
        .mockResolvedValue({ data: null, error: { code, message } });
      const r = await runSyncCommand(
        {
          id: "22222222-2222-4222-8222-222222222222",
          owner_user_id: A,
          command,
          payload,
          created_at: "2026-11-13T08:00:00.000Z",
        },
        { user: { id: A } as never, supabase: { rpc } as never, shopId: SHOP },
      );
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(r).toEqual({
        id: "22222222-2222-4222-8222-222222222222",
        success: false,
        error: message,
      });
    },
  );

  it.each(MESSAGES)(
    "the client marks the entry FAILED (attempts 1), shows it, and never re-sends it: $message",
    async ({ message }) => {
      session(A);
      const e = entry({ id: id(), user_id: A });
      await seedQueue(e);
      fetchResults([{ id: e.id, success: false, error: message }]);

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
      expect(global.fetch).toHaveBeenCalledTimes(1); // not retried
      expect(queueRow(e.id)?.status).toBe("failed"); // never marked synced
    },
  );
});
