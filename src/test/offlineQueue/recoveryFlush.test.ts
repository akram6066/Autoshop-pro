/**
 * Owner-reviewed recovery, FLUSH side: the wire id versus the local queue key,
 * and what every server answer does to the recovery entry AND its original.
 *
 *   * a recovery entry is sent under the ORIGINAL operation id (id and every
 *     idempotency_key); its local key `recovery:<id>` never reaches the wire;
 *   * results are matched by OPERATION id and applied to the right row, in
 *     mixed batches and whatever order the server answers in;
 *   * success completes both rows atomically; a creator-scoped CONFLICT is
 *     terminal; other permanent failures block until an owner re-approves
 *     with confirmation; transient failures keep waiting;
 *   * no retry / discard button can touch a recovery entry;
 *   * repair (reconcile), dismissal and retention.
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
import {
  A,
  B,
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
import {
  PAYLOADS,
  STAFF,
  asOwner,
  held,
  salePayload,
  serverData,
} from "@/test/helpers/recoveryFixtures";
import {
  clearFailed,
  discardFailedCommand,
  flushQueue,
  retryFailed,
  retryFailedCommand,
} from "@/lib/sync/queue";
import {
  RecoveryError,
  approveRecovery,
  dismissFailedRecovery,
} from "@/lib/sync/recoveryApproval";
import { reconcileRecoveries } from "@/lib/sync/recoveryOutcomes";
import { clearLocalDataPreservingQueue } from "@/lib/db/instance";
import { isQuarantinedEntry } from "@/lib/sync/quarantineMarkers";
import {
  RECOVERY_CONFLICT_MESSAGE,
  recoveryLocalKey,
} from "@/lib/sync/recoveryProtocol";
import type { SyncCommand } from "@/types/app";

setupOfflineQueueHarness();

const OK = { acknowledgedAttribution: true } as const;
const CONFLICT =
  "Sync conflict: this sale id is already used by another shop or user. The sale was not recorded.";
const respond = (status: number, body: unknown) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }) as Response;

type Wire = {
  id: string;
  owner_user_id?: string | null;
  command: string;
  created_at: string;
  payload: Record<string, unknown> & {
    idempotency_key?: string;
    sale?: { idempotency_key?: string };
    movement?: { idempotency_key?: string };
  };
  recovery?: { legacy_actor_id: string | null };
};
const sent = (call = 0): Wire[] =>
  JSON.parse(
    String((vi.mocked(global.fetch).mock.calls[call]![1] as RequestInit).body),
  ).commands;
const fetchCalls = () => vi.mocked(global.fetch).mock.calls.length;

/** An approved recovery: the original (held) and its pending recovery entry. */
async function approved(
  command: keyof typeof PAYLOADS = "RECORD_SALE",
  over: Partial<SyncCommand> = {},
) {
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
  const original = held(command, payload, over);
  await seedQueue(original);
  await approveRecovery(SHOP, original.id, OK);
  return { original, key: recoveryLocalKey(original.id) };
}

// ─── the wire ─────────────────────────────────────────────────────────────────

describe("what a recovery entry sends", () => {
  it.each(Object.keys(PAYLOADS) as Array<keyof typeof PAYLOADS>)(
    "%s: the ORIGINAL id is the wire id and the idempotency key; the local key never reaches the wire",
    async (command) => {
      const { original, key } = await approved(command);
      fetchResults([{ id: original.id, success: true }]);
      await flushQueue(SHOP);

      const [cmd] = sent();
      expect(cmd).toMatchObject({
        id: original.id,
        owner_user_id: A,
        command,
        created_at: original.created_at,
        recovery: { legacy_actor_id: STAFF },
      });
      expect(cmd.payload.idempotency_key).toBe(original.id);
      if (command === "RECORD_SALE") {
        expect(cmd.payload.sale!.idempotency_key).toBe(original.id);
      }
      if (command === "RECORD_INVENTORY_MOVEMENT") {
        expect(cmd.payload.movement!.idempotency_key).toBe(original.id);
      }
      expect(JSON.stringify(sent())).not.toContain(key);
      expect(JSON.stringify(sent())).not.toContain("recovery:");
    },
  );

  it("an idempotency key the original movement already carried is preserved", async () => {
    const payload = PAYLOADS.RECORD_INVENTORY_MOVEMENT();
    (payload.movement as Record<string, unknown>).idempotency_key =
      "legacy-key";
    asOwner();
    const original = held("RECORD_INVENTORY_MOVEMENT", payload);
    await seedQueue(original);
    await approveRecovery(SHOP, original.id, OK);
    fetchResults([{ id: original.id, success: true }]);
    await flushQueue(SHOP);
    expect(sent()[0].payload.movement!.idempotency_key).toBe("legacy-key");
  });

  it("an ordinary entry is sent exactly as before: its own id, no recovery block", async () => {
    session(A);
    const normal = entry({
      id: id(),
      user_id: A,
      command: "RECORD_SALE",
      payload: salePayload(),
    });
    await seedQueue(normal);
    fetchResults([{ id: normal.id, success: true }]);
    await flushQueue(SHOP);
    const [cmd] = sent();
    expect(cmd.id).toBe(normal.id);
    expect(cmd.payload.idempotency_key).toBe(normal.id);
    expect(cmd).not.toHaveProperty("recovery");
  });

  it("only the approving owner's live session ever sends it", async () => {
    const { original } = await approved();
    session(B, "owner"); // another user signs in on the device
    fetchResults([{ id: original.id, success: true }]);
    await flushQueue(SHOP);
    expect(fetchCalls()).toBe(0);
    session(null);
    await flushQueue(SHOP);
    expect(fetchCalls()).toBe(0);
  });

  it("the original is NEVER sent, in any session", async () => {
    const { original } = await approved();
    fetchResults([{ id: original.id, success: true }]);
    await flushQueue(SHOP);
    const ids = sent().map((c) => c.id);
    expect(ids).toEqual([original.id]); // once, from the RECOVERY entry
    expect(queueRow(original.id)!.status).toBe("quarantined");
  });

  it("two recovery entries that share one operation id are sent once (results could not be told apart)", async () => {
    const { original } = await approved();
    // a second row claiming the same operation (tampered / duplicated data)
    await seedQueue(
      entry({
        id: "recovery:duplicate",
        command: "RECORD_SALE",
        payload: original.payload,
        user_id: A,
        wire_id: original.id,
        recovered_from: original.id,
        created_at: original.created_at,
      }),
    );
    fetchResults([{ id: original.id, success: true }]);
    await flushQueue(SHOP);
    expect(sent().filter((c) => c.id === original.id)).toHaveLength(1);
  });
});

// ─── success ──────────────────────────────────────────────────────────────────

describe("success", () => {
  it("the recovery entry is synced and the original completed, atomically; the original's payload and markers are untouched", async () => {
    const { original, key } = await approved();
    const payload = JSON.stringify(original.payload);
    fetchResults([{ id: original.id, success: true }]);
    await flushQueue(SHOP);

    expect(queueRow(key)).toMatchObject({ status: "synced", error: null });
    const o = queueRow(original.id)!;
    expect(o.recovered_at).toBeTruthy();
    expect(o.recovered_by).toBe(A);
    expect(o.recovery).toMatchObject({ state: "completed", approvals: 1 });
    expect(isQuarantinedEntry(o)).toBe(true); // markers intact
    expect(o.status).toBe("quarantined"); // never turned into "synced"/"pending"
    expect(JSON.stringify(o.payload)).toBe(payload);
    expect(db.rows("sync_queue")).toHaveLength(2);
  });

  it("a mapping by LOCAL key or by a swapped id would corrupt the original: the original row is never written by a result", async () => {
    const { original, key } = await approved();
    // the server answers with the OPERATION id; a result naming the local key
    // belongs to no entry and must be ignored
    fetchResults([{ id: key, success: true }]);
    await flushQueue(SHOP);
    expect(queueRow(key)!.status).toBe("pending");
    expect(queueRow(original.id)!.status).toBe("quarantined");
    expect(queueRow(original.id)!.recovered_at).toBeUndefined();
  });

  it("a response without a result for it, or with results for unknown ids only, changes nothing", async () => {
    const { original, key } = await approved();
    const before = JSON.stringify(db.rows("sync_queue"));
    fetchResults([{ id: id(), success: true }]);
    await flushQueue(SHOP);
    expect(JSON.stringify(db.rows("sync_queue"))).toBe(before);
    fetchResults([]);
    await flushQueue(SHOP);
    expect(queueRow(key)!.status).toBe("pending");
    expect(queueRow(original.id)!.recovery!.state).toBe("in_progress");
  });
});

// ─── mixed batches ────────────────────────────────────────────────────────────

describe("mixed normal + recovery batches", () => {
  async function mixed() {
    const { original, key } = await approved("RECORD_SALE", {
      created_at: "2026-11-12T07:30:00.000Z",
    });
    const n1 = entry({
      id: id(),
      user_id: A,
      command: "RECORD_SALE",
      payload: salePayload(),
      created_at: "2026-11-12T08:00:00.000Z",
    });
    const n2 = entry({
      id: id(),
      user_id: A,
      command: "RECORD_CUSTOMER_PAYMENT",
      payload: PAYLOADS.RECORD_CUSTOMER_PAYMENT(),
      created_at: "2026-11-12T09:00:00.000Z",
    });
    await seedQueue(n2, n1); // inserted out of order on purpose
    return { original, key, n1, n2 };
  }

  it("goes out in created_at order, each under its own operation id", async () => {
    const { original, n1, n2 } = await mixed();
    fetchResults([]);
    await flushQueue(SHOP);
    expect(sent().map((c) => c.id)).toEqual([original.id, n1.id, n2.id]);
    expect(sent().map((c) => "recovery" in c)).toEqual([true, false, false]);
  });

  it("every result lands on the right row when the server answers in a different order", async () => {
    const { original, key, n1, n2 } = await mixed();
    fetchResults([
      { id: n2.id, success: true },
      {
        id: original.id,
        success: false,
        code: "idempotency_conflict",
        error: CONFLICT,
      },
      { id: n1.id, success: false, transient: true, error: "timeout" },
    ]);
    await flushQueue(SHOP);

    expect(queueRow(n2.id)!.status).toBe("synced");
    expect(queueRow(n1.id)).toMatchObject({ status: "pending", attempts: 0 });
    expect(queueRow(key)).toMatchObject({
      status: "failed",
      error: RECOVERY_CONFLICT_MESSAGE,
    });
    expect(queueRow(original.id)!.recovery).toMatchObject({
      state: "conflict",
    });
    expect(queueRow(original.id)!.status).toBe("quarantined");
  });

  it("a failing NORMAL entry never changes the recovery entry or the original, and vice versa", async () => {
    const { original, key, n1 } = await mixed();
    fetchResults([
      { id: original.id, success: true },
      { id: n1.id, success: false, error: "Insufficient stock" },
    ]);
    await flushQueue(SHOP);
    expect(queueRow(key)!.status).toBe("synced");
    expect(queueRow(original.id)!.recovery!.state).toBe("completed");
    expect(queueRow(n1.id)).toMatchObject({ status: "failed" });
    expect(queueRow(n1.id)!.recovery).toBeUndefined();
  });

  it("a recovery entry's failure never produces recovery state on ordinary entries", async () => {
    const { original, n1, n2 } = await mixed();
    fetchResults([
      {
        id: original.id,
        success: false,
        code: "idempotency_conflict",
        error: CONFLICT,
      },
      { id: n1.id, success: true },
      { id: n2.id, success: true },
    ]);
    await flushQueue(SHOP);
    for (const n of [n1, n2]) {
      expect(queueRow(n.id)!.recovery).toBeUndefined();
      expect(queueRow(n.id)!.status).toBe("synced");
    }
  });
});

// ─── failure responses ────────────────────────────────────────────────────────

describe("failure responses for a recovery entry", () => {
  it("a creator-scoped CONFLICT is terminal: failed, original 'conflict', never re-sent, no retry, no re-approval, no new id", async () => {
    const { original, key } = await approved();
    fetchResults([
      {
        id: original.id,
        success: false,
        code: "idempotency_conflict",
        error: CONFLICT,
      },
    ]);
    await flushQueue(SHOP);

    expect(queueRow(key)).toMatchObject({ status: "failed", attempts: 1 });
    expect(queueRow(original.id)!.recovery).toMatchObject({
      state: "conflict",
      code: "idempotency_conflict",
      error: RECOVERY_CONFLICT_MESSAGE,
    });
    expect(queueRow(original.id)!.status).toBe("quarantined");

    // never re-sent
    for (let i = 0; i < 3; i++) await flushQueue(SHOP);
    expect(fetchCalls()).toBe(1);
    // no retry button reaches it
    await retryFailed(SHOP);
    await retryFailedCommand(SHOP, key);
    expect(queueRow(key)!.status).toBe("failed");
    // not even a re-approval with every confirmation, and no replacement id
    const before = JSON.stringify(db.rows("sync_queue"));
    await expect(
      approveRecovery(SHOP, original.id, { ...OK, causeFixed: true }),
    ).rejects.toMatchObject({ code: "terminal_conflict" });
    expect(JSON.stringify(db.rows("sync_queue"))).toBe(before);
    expect(
      db
        .rows("sync_queue")
        .map((r) => r.id)
        .sort(),
    ).toEqual([original.id, key].sort());
  });

  it.each([
    ["a business rejection", { error: "Not enough stock for this sale" }],
    [
      "recovery_not_authorized",
      { code: "recovery_not_authorized", error: "Only owners can recover." },
    ],
    [
      "recovery_not_supported",
      { code: "recovery_not_supported", error: "Not supported." },
    ],
    [
      "recovery_invalid",
      { code: "recovery_invalid", error: "Invalid recovery." },
    ],
    [
      "not_authorized (RPC 42501)",
      {
        code: "not_authorized",
        error: "You are not allowed to do this in this shop.",
      },
    ],
  ])(
    "%s is a PERMANENT failure: blocked, re-approval only with the cause-fixed confirmation",
    async (_l, extra) => {
      const { original, key } = await approved();
      fetchResults([{ id: original.id, success: false, ...extra }]);
      await flushQueue(SHOP);

      expect(queueRow(key)).toMatchObject({ status: "failed", attempts: 1 });
      const info = queueRow(original.id)!.recovery!;
      expect(info.state).toBe("blocked");
      expect(info.error).toBe(extra.error);
      expect(queueRow(original.id)!.status).toBe("quarantined");

      for (let i = 0; i < 3; i++) await flushQueue(SHOP);
      expect(fetchCalls()).toBe(1); // not re-sent automatically

      await expect(
        approveRecovery(SHOP, original.id, OK),
      ).rejects.toMatchObject({
        code: "confirmation_required",
      });
      // after review and confirmation it is approved again under the SAME id
      await approveRecovery(SHOP, original.id, { ...OK, causeFixed: true });
      expect(queueRow(key)).toMatchObject({
        status: "pending",
        wire_id: original.id,
      });
      fetchResults([{ id: original.id, success: true }]);
      await flushQueue(SHOP);
      expect(queueRow(original.id)!.recovery).toMatchObject({
        state: "completed",
        approvals: 2,
      });
      expect(sent(1)[0].id).toBe(original.id);
    },
  );

  it("a per-command TRANSIENT result keeps it pending without using an attempt", async () => {
    const { original, key } = await approved();
    fetchResults([
      {
        id: original.id,
        success: false,
        transient: true,
        error: "Your session expired.",
      },
    ]);
    await flushQueue(SHOP);
    expect(queueRow(key)).toMatchObject({ status: "pending", attempts: 0 });
    expect(queueRow(original.id)!.recovery!.state).toBe("in_progress");
  });

  it("owner_mismatch holds it for the approving owner (no failure, no state change)", async () => {
    const { original, key } = await approved();
    fetchResults([
      {
        id: original.id,
        success: false,
        code: "owner_mismatch",
        error: "different user",
      },
    ]);
    await flushQueue(SHOP);
    expect(queueRow(key)).toMatchObject({ status: "pending", attempts: 0 });
    expect(queueRow(key)!.error).toMatch(/owner who approved/i);
    expect(queueRow(original.id)!.recovery!.state).toBe("in_progress");
  });

  it("an unknown error uses attempts; after the 5th the recovery is 'retryable' (explicit re-approval)", async () => {
    const { original, key } = await approved();
    for (let i = 1; i <= 4; i++) {
      fetchResults([
        { id: original.id, success: false, error: "Something odd happened" },
      ]);
      await flushQueue(SHOP);
      expect(queueRow(key)).toMatchObject({ status: "pending", attempts: i });
      expect(queueRow(original.id)!.recovery!.state).toBe("in_progress");
    }
    fetchResults([
      { id: original.id, success: false, error: "Something odd happened" },
    ]);
    await flushQueue(SHOP);
    expect(queueRow(key)).toMatchObject({ status: "failed", attempts: 5 });
    expect(queueRow(original.id)!.recovery).toMatchObject({
      state: "retryable",
      code: "exhausted",
    });
    // plain explicit re-approval (no cause-fixed confirmation needed)
    await approveRecovery(SHOP, original.id, OK);
    expect(queueRow(key)).toMatchObject({ status: "pending", attempts: 0 });
  });

  it("a whole-batch 'not a member' refusal blocks it (permanent), the original stays held", async () => {
    const { original, key } = await approved();
    vi.mocked(global.fetch).mockResolvedValue(
      respond(403, {
        error: "You are no longer a member of this shop.",
        code: "not_a_member",
      }),
    );
    await flushQueue(SHOP);
    expect(queueRow(key)).toMatchObject({ status: "failed" });
    expect(queueRow(original.id)!.recovery).toMatchObject({
      state: "blocked",
      code: "not_a_member",
    });
    expect(isQuarantinedEntry(queueRow(original.id)!)).toBe(true);
  });

  it("a network error or a 5xx holds it pending and changes nothing", async () => {
    const { original, key } = await approved();
    vi.mocked(global.fetch).mockRejectedValueOnce(new Error("offline"));
    await flushQueue(SHOP);
    vi.mocked(global.fetch).mockResolvedValueOnce(respond(503, {}));
    await flushQueue(SHOP);
    expect(queueRow(key)).toMatchObject({ status: "pending", attempts: 0 });
    expect(queueRow(original.id)!.recovery!.state).toBe("in_progress");
  });

  it("an unexpected chunk error counts attempts and ends 'retryable'", async () => {
    const { original, key } = await approved();
    vi.mocked(global.fetch).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error("bad json");
      },
    } as unknown as Response);
    for (let i = 0; i < 5; i++) await flushQueue(SHOP);
    expect(queueRow(key)).toMatchObject({ status: "failed", attempts: 5 });
    expect(queueRow(original.id)!.recovery!.state).toBe("retryable");
  });
});

// ─── no button can touch a recovery entry ─────────────────────────────────────

describe("retry and discard never touch a recovery entry", () => {
  it("clearFailed / discardFailedCommand leave a failed recovery entry and the local rows alone", async () => {
    const { original, key } = await approved();
    fetchResults([
      {
        id: original.id,
        success: false,
        code: "idempotency_conflict",
        error: CONFLICT,
      },
    ]);
    await flushQueue(SHOP);
    await db.products.put({
      id: PRODUCT,
      shop_id: SHOP,
      quantity: 7,
      updated_at: "x",
    } as never);
    const productBefore = JSON.stringify(db.rows("products"));

    expect(await discardFailedCommand(SHOP, key)).toEqual({ discarded: false });
    await clearFailed(SHOP);

    expect(queueRow(key)!.status).toBe("failed");
    expect(JSON.stringify(db.rows("products"))).toBe(productBefore);
    expect(queueRow(original.id)!.recovery!.state).toBe("conflict");
  });
});

// ─── dismissal ────────────────────────────────────────────────────────────────

describe("dismissing a failed recovery attempt", () => {
  it("removes ONLY that entry; the original keeps its state and payload; a conflict stays terminal", async () => {
    const { original, key } = await approved();
    fetchResults([
      {
        id: original.id,
        success: false,
        code: "idempotency_conflict",
        error: CONFLICT,
      },
    ]);
    await flushQueue(SHOP);
    const originalBefore = JSON.stringify(queueRow(original.id));

    await dismissFailedRecovery(SHOP, key);
    expect(queueRow(key)).toBeUndefined();
    expect(JSON.stringify(queueRow(original.id))).toBe(originalBefore);
    await expect(
      approveRecovery(SHOP, original.id, { ...OK, causeFixed: true }),
    ).rejects.toMatchObject({ code: "terminal_conflict" });
  });

  it("refuses a pending entry, a normal entry and an unknown key; a non-owner cannot dismiss", async () => {
    const { original, key } = await approved();
    const normal = entry({ id: id(), user_id: A, status: "failed" });
    await seedQueue(normal);
    for (const k of [key, normal.id, "recovery:nope"]) {
      await expect(dismissFailedRecovery(SHOP, k)).rejects.toBeInstanceOf(
        RecoveryError,
      );
    }
    expect(queueRow(key)).toBeTruthy();

    fetchResults([
      {
        id: original.id,
        success: false,
        code: "idempotency_conflict",
        error: CONFLICT,
      },
    ]);
    await flushQueue(SHOP);
    serverData({ role: "staff" });
    await expect(dismissFailedRecovery(SHOP, key)).rejects.toThrow(/owner/i);
    expect(queueRow(key)).toBeTruthy();
  });
});

// ─── repair ───────────────────────────────────────────────────────────────────

describe("reconcileRecoveries repairs a pair left apart", () => {
  it("a SYNCED recovery entry completes an original that still says in_progress", async () => {
    const { original, key } = await approved();
    await db.sync_queue.update(key, { status: "synced" });
    await reconcileRecoveries(SHOP);
    expect(queueRow(original.id)).toMatchObject({ recovered_by: A });
    expect(queueRow(original.id)!.recovery!.state).toBe("completed");
  });

  it.each([
    ["a conflict message", RECOVERY_CONFLICT_MESSAGE, "conflict"],
    ["a business rejection", "Not enough stock for this sale", "blocked"],
    ["anything else", "Something odd happened", "retryable"],
  ])(
    "a FAILED recovery entry with %s sets the original's state",
    async (_l, error, state) => {
      const { original, key } = await approved();
      await db.sync_queue.update(key, { status: "failed", error });
      await reconcileRecoveries(SHOP);
      expect(queueRow(original.id)!.recovery!.state).toBe(state);
    },
  );

  it("an original that says in_progress but has no recovery entry becomes retryable", async () => {
    const { original, key } = await approved();
    await db.sync_queue.delete(key);
    await reconcileRecoveries(SHOP);
    expect(queueRow(original.id)!.recovery).toMatchObject({
      state: "retryable",
      code: "missing_entry",
    });
  });

  it("a flush runs the repair first", async () => {
    const { original, key } = await approved();
    await db.sync_queue.update(key, { status: "synced" });
    fetchResults([]);
    await flushQueue(SHOP);
    expect(queueRow(original.id)!.recovery!.state).toBe("completed");
  });
});

// ─── retention ────────────────────────────────────────────────────────────────

describe("local retention", () => {
  it("an original is kept while its recovery is open, and released once the recovery was accepted", async () => {
    const open = await approved();
    const done = await approved();
    fetchResults([{ id: done.original.id, success: true }]);
    // only the second recovery is accepted
    await db.sync_queue.update(open.key, { status: "failed" });
    await flushQueue(SHOP);

    await clearLocalDataPreservingQueue();
    expect(queueRow(open.original.id)).toBeTruthy(); // still held
    expect(queueRow(done.original.id)).toBeUndefined(); // recovered: normal TTL
    expect(STAFF).toBeTruthy();
  });
});

// ─── classification is by stable code, not by message ─────────────────────────

describe("structured classification of a recovery failure", () => {
  /** code -> the state of the original and whether re-approval needs confirmation */
  const CASES: Array<
    [string, Record<string, unknown>, "conflict" | "blocked", string]
  > = [
    [
      "idempotency_conflict (the database proved another creator owns the id)",
      { code: "idempotency_conflict", error: "Operation id taken." },
      "conflict",
      "idempotency_conflict",
    ],
    [
      "duplicate_key (any other unique violation)",
      {
        code: "duplicate_key",
        error: "This already exists. Please use a different name or SKU.",
      },
      "blocked",
      "duplicate_key",
    ],
    [
      "rejected (a business or data rule), with a message no pattern matches",
      { code: "rejected", error: "Something odd happened" },
      "blocked",
      "rejected",
    ],
    [
      "not_authorized (RPC 42501)",
      {
        code: "not_authorized",
        error: "You are not allowed to do this in this shop.",
      },
      "blocked",
      "not_authorized",
    ],
    [
      "recovery_not_authorized",
      {
        code: "recovery_not_authorized",
        error: "Only a shop owner can recover held operations.",
      },
      "blocked",
      "recovery_not_authorized",
    ],
    [
      "recovery_not_supported",
      {
        code: "recovery_not_supported",
        error: "This kind of operation cannot be recovered.",
      },
      "blocked",
      "recovery_not_supported",
    ],
    [
      "recovery_invalid",
      { code: "recovery_invalid", error: "The sale has no items." },
      "blocked",
      "recovery_invalid",
    ],
  ];

  it.each(CASES)("%s", async (_label, extra, state, code) => {
    const { original, key } = await approved();
    fetchResults([{ id: original.id, success: false, ...extra }]);
    await flushQueue(SHOP);

    // the stable code is stored on BOTH rows and decides the state
    expect(queueRow(key)).toMatchObject({
      status: "failed",
      recovery_failure_code: code,
    });
    expect(queueRow(original.id)!.recovery).toMatchObject({ state, code });
    expect(queueRow(original.id)!.status).toBe("quarantined");
    for (let i = 0; i < 3; i++) await flushQueue(SHOP);
    expect(fetchCalls()).toBe(1); // never re-sent automatically

    if (state === "conflict") {
      // TERMINAL: nothing re-approves it, with any confirmation
      for (const c of [OK, { ...OK, causeFixed: true }]) {
        await expect(
          approveRecovery(SHOP, original.id, c),
        ).rejects.toMatchObject({
          code: "terminal_conflict",
        });
      }
      expect(queueRow(key)!.status).toBe("failed");
      expect(db.rows("sync_queue")).toHaveLength(2); // no replacement entry or id
    } else {
      // every other permanent failure: explicit cause-fixed confirmation
      await expect(
        approveRecovery(SHOP, original.id, OK),
      ).rejects.toMatchObject({
        code: "confirmation_required",
      });
      await approveRecovery(SHOP, original.id, { ...OK, causeFixed: true });
      expect(queueRow(key)).toMatchObject({
        status: "pending",
        wire_id: original.id,
      });
    }
  });

  it.each(Object.keys(PAYLOADS) as Array<keyof typeof PAYLOADS>)(
    "%s: a structured conflict is terminal for every recoverable command",
    async (command) => {
      const { original, key } = await approved(command);
      fetchResults([
        {
          id: original.id,
          success: false,
          code: "idempotency_conflict",
          error: "conflict",
        },
      ]);
      await flushQueue(SHOP);
      expect(queueRow(original.id)!.recovery!.state).toBe("conflict");
      expect(queueRow(key)!.status).toBe("failed");
      await expect(
        approveRecovery(SHOP, original.id, { ...OK, causeFixed: true }),
      ).rejects.toMatchObject({ code: "terminal_conflict" });
    },
  );

  it("the code is authoritative: a 'rejected' result whose text starts with 'Sync conflict:' is NOT terminal", async () => {
    const { original } = await approved();
    fetchResults([
      { id: original.id, success: false, code: "rejected", error: CONFLICT },
    ]);
    await flushQueue(SHOP);
    expect(queueRow(original.id)!.recovery!.state).toBe("blocked");
  });

  it("a structured conflict is terminal even if the message is something else entirely", async () => {
    const { original } = await approved();
    fetchResults([
      {
        id: original.id,
        success: false,
        code: "idempotency_conflict",
        error: "Not enough stock for this sale",
      },
    ]);
    await flushQueue(SHOP);
    expect(queueRow(original.id)!.recovery).toMatchObject({
      state: "conflict",
      error: RECOVERY_CONFLICT_MESSAGE, // the owner sees the final message, not the raw one
    });
  });

  it("a transient result with a code (audit not written) waits: pending, no attempt used, original in progress", async () => {
    const { original, key } = await approved();
    fetchResults([
      {
        id: original.id,
        success: false,
        transient: true,
        code: "recovery_audit_failed",
        error: "audit failed",
      },
    ]);
    await flushQueue(SHOP);
    expect(queueRow(key)).toMatchObject({ status: "pending", attempts: 0 });
    expect(queueRow(original.id)!.recovery!.state).toBe("in_progress");
  });

  it("an UNKNOWN code with an unrecognised message falls back to attempts and ends retryable (never terminal)", async () => {
    const { original, key } = await approved();
    for (let i = 0; i < 5; i++) {
      fetchResults([
        {
          id: original.id,
          success: false,
          code: "brand_new_code",
          error: "Something odd happened",
        },
      ]);
      await flushQueue(SHOP);
    }
    expect(queueRow(key)).toMatchObject({
      status: "failed",
      recovery_failure_code: "exhausted",
    });
    expect(queueRow(original.id)!.recovery!.state).toBe("retryable");
  });

  describe("message heuristics are ONLY a fallback for a result with no code (older server)", () => {
    it("'Sync conflict:' with no code is terminal", async () => {
      const { original } = await approved();
      fetchResults([{ id: original.id, success: false, error: CONFLICT }]);
      await flushQueue(SHOP);
      expect(queueRow(original.id)!.recovery).toMatchObject({
        state: "conflict",
        code: "idempotency_conflict",
      });
    });

    it("a business message with no code is blocked, and is stored with a code from then on", async () => {
      const { original, key } = await approved();
      fetchResults([
        {
          id: original.id,
          success: false,
          error: "Not enough stock for this sale",
        },
      ]);
      await flushQueue(SHOP);
      expect(queueRow(original.id)!.recovery!.state).toBe("blocked");
      expect(queueRow(key)!.recovery_failure_code).toBe("rejected");
    });
  });

  describe("reconcile re-derives the original's state from the STORED code, never from message text", () => {
    async function failedPair(code: string | undefined, error: string) {
      const { original, key } = await approved();
      await db.sync_queue.update(key, {
        status: "failed",
        error,
        ...(code ? { recovery_failure_code: code } : {}),
      });
      return { original, key };
    }

    it.each([
      ["idempotency_conflict", "innocuous text", "conflict"],
      ["duplicate_key", "Sync conflict: looks like a conflict", "blocked"],
      ["rejected", "innocuous text", "blocked"],
      ["not_authorized", "innocuous text", "blocked"],
      ["recovery_invalid", "innocuous text", "blocked"],
      ["not_a_member", "innocuous text", "blocked"],
      ["exhausted", "Not enough stock for this sale", "retryable"],
    ])("code %s (message '%s') -> %s", async (code, error, state) => {
      const { original } = await failedPair(code, error);
      await reconcileRecoveries(SHOP);
      expect(queueRow(original.id)!.recovery!.state).toBe(state);
      expect(queueRow(original.id)!.recovery!.code).toBe(code);
    });

    it("an entry written without a code (older data) is judged conservatively by its message", async () => {
      for (const [error, state] of [
        [RECOVERY_CONFLICT_MESSAGE, "conflict"],
        [CONFLICT, "conflict"],
        ["Not enough stock for this sale", "blocked"],
        ["Something odd happened", "retryable"],
      ] as const) {
        const { original } = await failedPair(undefined, error);
        await reconcileRecoveries(SHOP);
        expect(queueRow(original.id)!.recovery!.state).toBe(state);
        // reset for the next iteration
        await db.sync_queue.clear?.();
      }
    });
  });

  it("a whole-batch 'not a member' refusal stores its code and blocks (explicit re-approval only)", async () => {
    const { original, key } = await approved();
    vi.mocked(global.fetch).mockResolvedValue(
      respond(403, {
        error: "You are no longer a member of this shop.",
        code: "not_a_member",
      }),
    );
    await flushQueue(SHOP);
    expect(queueRow(key)!.recovery_failure_code).toBe("not_a_member");
    expect(queueRow(original.id)!.recovery).toMatchObject({
      state: "blocked",
      code: "not_a_member",
    });
    await expect(approveRecovery(SHOP, original.id, OK)).rejects.toMatchObject({
      code: "confirmation_required",
    });
  });
});
