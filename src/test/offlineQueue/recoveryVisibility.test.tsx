/**
 * Where a recovery attempt is VISIBLE, and what it counts as.
 *
 *   * a FAILED recovery attempt is not a normal failure: it never appears in
 *     the failed-sync badge / Retry / Discard panel, and it is not counted as
 *     "unsynced work" at sign-out (its original stays held, kept across
 *     sign-out, with the reason shown in Held operations);
 *   * a PENDING recovery entry is real unsynced work and is counted;
 *   * the held-operations export lists only what still needs attention, with
 *     its recovery state and failure information, and omits operations that
 *     were already recovered (re-entering those by hand would apply them twice).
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
// jsdom has no <dialog>.showModal(); render modal content inline.
vi.mock("@/components/ui/Modal", () => ({
  Modal: ({
    isOpen,
    title,
    children,
  }: {
    isOpen: boolean;
    title: string;
    children: ReactNode;
  }) =>
    isOpen ? (
      <div role="dialog" aria-label={title}>
        {children}
      </div>
    ) : null,
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
// Real liveQuery cannot observe the in-memory store; poll instead.
vi.mock("dexie", async (importOriginal) => {
  const actual = await importOriginal<typeof import("dexie")>();
  return {
    ...actual,
    liveQuery: (querier: () => Promise<unknown>) => ({
      subscribe: ({ next }: { next: (v: unknown) => void }) => {
        let active = true;
        const run = () => {
          querier().then(
            (v) => active && next(v),
            () => undefined,
          );
        };
        run();
        const timer = setInterval(run, 25);
        return {
          unsubscribe: () => {
            active = false;
            clearInterval(timer);
          },
        };
      },
    }),
  };
});

import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  A,
  B,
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
  held,
  salePayload,
  serverData,
} from "@/test/helpers/recoveryFixtures";
import {
  countOwnUnsynced,
  exportQuarantinedEntries,
  getQueueCounts,
  SyncNotAuthorizedError,
} from "@/lib/sync/queue";
import { clearLocalDataPreservingQueue } from "@/lib/db/instance";
import { prepareSignOut } from "@/lib/auth/safeSignOut";
import { SyncBadge } from "@/components/shop/SyncBadge";
import { IN_PROGRESS_EXPORT_WARNING } from "@/lib/sync/quarantineExport";
import type { RecoveryState, SyncCommand } from "@/types/app";

setupOfflineQueueHarness();

/** A held original and its recovery entry, in the given states. */
function pair(opts: {
  state?: RecoveryState;
  recoveryStatus: SyncCommand["status"] | null;
  owner?: string;
  error?: string;
  code?: string;
  created_at?: string;
}) {
  const original = held("RECORD_SALE", salePayload(), {
    created_at: opts.created_at ?? "2026-11-12T08:00:00.000Z",
  });
  const key = `recovery:${original.id}`;
  if (opts.state) {
    original.recovery = {
      state: opts.state,
      entry_id: key,
      approved_by: opts.owner ?? B,
      approved_at: "2026-11-13T09:00:00.000Z",
      approvals: 1,
      ...(opts.error ? { error: opts.error } : {}),
      ...(opts.code ? { code: opts.code } : {}),
    };
    if (opts.state === "completed") {
      original.recovered_at = "2026-11-13T10:00:00.000Z";
      original.recovered_by = opts.owner ?? B;
    }
  }
  const recoveryEntry =
    opts.recoveryStatus === null
      ? null
      : entry({
          id: key,
          command: "RECORD_SALE",
          payload: original.payload,
          user_id: opts.owner ?? B,
          wire_id: original.id,
          recovered_from: original.id,
          recovery_approved_by: opts.owner ?? B,
          status: opts.recoveryStatus,
          attempts: opts.recoveryStatus === "failed" ? 1 : 0,
          error: opts.error ?? null,
          ...(opts.code ? { recovery_failure_code: opts.code } : {}),
          created_at: original.created_at,
        });
  return { original, key, recoveryEntry };
}
async function seed(p: ReturnType<typeof pair>) {
  await seedQueue(p.original);
  if (p.recoveryEntry) await seedQueue(p.recoveryEntry);
}

// ─── counts ───────────────────────────────────────────────────────────────────

describe("queue counts", () => {
  it("a FAILED recovery attempt is not a failure: not counted, not the 'first error'; a PENDING one is pending work", async () => {
    session(B, "owner");
    const normalFailed = entry({
      id: id(),
      user_id: B,
      status: "failed",
      error: "normal failure",
    });
    const normalPending = entry({ id: id(), user_id: B, status: "pending" });
    const failedRecovery = pair({
      state: "conflict",
      recoveryStatus: "failed",
      error: "recovery failure",
      code: "idempotency_conflict",
    });
    const pendingRecovery = pair({
      state: "in_progress",
      recoveryStatus: "pending",
    });
    await seedQueue(normalFailed, normalPending);
    await seed(failedRecovery);
    await seed(pendingRecovery);

    expect(await getQueueCounts(SHOP)).toEqual({
      pending: 2, // the normal one and the pending recovery entry
      failed: 1, // only the normal failure
      firstError: "normal failure",
    });
  });

  it("a user whose only failure is a failed recovery attempt sees no failure at all", async () => {
    session(B, "owner");
    await seed(
      pair({
        state: "blocked",
        recoveryStatus: "failed",
        error: "Not enough stock",
      }),
    );
    expect(await getQueueCounts(SHOP)).toMatchObject({ pending: 0, failed: 0 });
    expect((await getQueueCounts(SHOP)).firstError).toBeUndefined();
  });
});

describe("sign-out warning (countOwnUnsynced)", () => {
  it("counts pending and failed ordinary entries and a PENDING recovery entry, never a FAILED recovery attempt", async () => {
    session(B, "owner");
    await seedQueue(
      entry({ id: id(), user_id: B, status: "pending" }),
      entry({ id: id(), user_id: B, status: "failed" }),
    );
    await seed(pair({ state: "in_progress", recoveryStatus: "pending" }));
    await seed(
      pair({
        state: "conflict",
        recoveryStatus: "failed",
        code: "idempotency_conflict",
      }),
    );
    await seed(
      pair({ state: "blocked", recoveryStatus: "failed", code: "rejected" }),
    );
    await seed(
      pair({ state: "retryable", recoveryStatus: "failed", code: "exhausted" }),
    );
    expect(await countOwnUnsynced()).toBe(3);
  });

  it("another owner's recovery entry is never this user's unsynced work", async () => {
    session(B, "owner");
    await seed(
      pair({ state: "in_progress", recoveryStatus: "pending", owner: A }),
    );
    expect(await countOwnUnsynced()).toBe(0);
  });

  it("prepareSignOut: a failed recovery attempt alone gives NO warning; a pending one does (offline)", async () => {
    session(B, "owner");
    await seed(
      pair({
        state: "conflict",
        recoveryStatus: "failed",
        code: "idempotency_conflict",
      }),
    );
    expect(await prepareSignOut(false)).toEqual({
      online: false,
      remaining: 0,
    });

    await seed(pair({ state: "in_progress", recoveryStatus: "pending" }));
    expect(await prepareSignOut(false)).toEqual({
      online: false,
      remaining: 1,
    });
  });

  it("prepareSignOut online sends the pending recovery entry first; the failed one is never re-sent", async () => {
    session(B, "owner");
    const pending = pair({ state: "in_progress", recoveryStatus: "pending" });
    const failed = pair({
      state: "conflict",
      recoveryStatus: "failed",
      code: "idempotency_conflict",
      created_at: "2026-11-12T07:00:00.000Z",
    });
    await seed(pending);
    await seed(failed);
    fetchResults([{ id: pending.original.id, success: true }]);
    expect(await prepareSignOut(true)).toEqual({ online: true, remaining: 0 });
    const calls = vi
      .mocked(global.fetch)
      .mock.calls.filter(([u]) => String(u).includes("/api/sync"));
    expect(calls).toHaveLength(1);
    const ids = (
      JSON.parse(String((calls[0][1] as RequestInit).body)).commands as Array<{
        id: string;
      }>
    ).map((c) => c.id);
    expect(ids).toEqual([pending.original.id]); // not the failed one
  });

  it("nothing is lost at sign-out: the failed attempt, its original and their payloads are kept", async () => {
    session(B, "owner");
    const p = pair({
      state: "blocked",
      recoveryStatus: "failed",
      error: "Not enough stock",
      code: "rejected",
    });
    await seed(p);
    const before = JSON.stringify([queueRow(p.original.id), queueRow(p.key)]);
    await clearLocalDataPreservingQueue();
    expect(JSON.stringify([queueRow(p.original.id), queueRow(p.key)])).toBe(
      before,
    );
  });
});

// ─── the badge ────────────────────────────────────────────────────────────────

describe("the sync badge and the failed-sync panel", () => {
  const renderBadge = () =>
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SyncBadge shopId={SHOP} />
      </QueryClientProvider>,
    );

  it("a failed recovery attempt alone: no red 'failed' badge; the owner is pointed to Held operations instead", async () => {
    session(B, "owner");
    serverData({ role: "owner" });
    await seed(
      pair({
        state: "conflict",
        recoveryStatus: "failed",
        code: "idempotency_conflict",
      }),
    );
    renderBadge();
    expect(
      await screen.findByRole("button", {
        name: "Review 1 held offline operation",
      }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /failed sync/i })).toBeNull();
    expect(screen.getByTitle(/synced with server/i)).toBeTruthy();
  });

  it("with a normal failure too: the badge counts ONE, and the panel lists only it, with working Retry and Discard", async () => {
    session(B, "owner");
    serverData({ role: "owner" });
    await seedQueue(
      entry({
        id: id(),
        user_id: B,
        status: "failed",
        error: "normal failure",
      }),
    );
    await seed(
      pair({
        state: "blocked",
        recoveryStatus: "failed",
        error: "recovery failure",
        code: "rejected",
      }),
    );
    renderBadge();

    const badge = await screen.findByRole("button", {
      name: "1 failed sync operation",
    });
    fireEvent.click(badge);
    expect(await screen.findByText("normal failure")).toBeTruthy();
    expect(screen.queryByText("recovery failure")).toBeNull();
    expect(screen.getAllByRole("button", { name: "Retry" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Discard" })).toHaveLength(1);
  });

  it("Held operations shows the failed attempt and its reason (and its Remove action), nowhere else", async () => {
    session(B, "owner");
    serverData({ role: "owner" });
    await seed(
      pair({
        state: "blocked",
        recoveryStatus: "failed",
        error: "Not enough stock for this sale",
        code: "rejected",
      }),
    );
    renderBadge();
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Review 1 held offline operation",
      }),
    );
    expect(
      await screen.findByText(/Refused: Not enough stock for this sale/),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Remove failed attempt" }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Review again" })).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /failed sync/i })).toBeNull(),
    );
  });
});

// ─── the export ───────────────────────────────────────────────────────────────

describe("exportQuarantinedEntries", () => {
  const asOwner = () => {
    session(B, "owner");
    serverData({ role: "owner" });
  };

  it("omits operations already RECOVERED (applied), and says how many", async () => {
    asOwner();
    const done = pair({ state: "completed", recoveryStatus: "synced" });
    const open = pair({ recoveryStatus: null });
    await seed(done);
    await seed(open);
    const out = await exportQuarantinedEntries(SHOP);
    expect(out.entries.map((e) => e.id)).toEqual([open.original.id]);
    expect(out.recovered_excluded).toBe(1);
    expect(JSON.stringify(out)).not.toContain(done.original.id);
    expect(out.note).toMatch(/already recovered/i);
  });

  it("a recovered original is excluded whichever marker proves it (recovered_at alone, or state completed alone)", async () => {
    asOwner();
    const a = held("RECORD_SALE", salePayload(), {
      recovered_at: "2026-11-13T10:00:00.000Z",
    });
    const b = held("RECORD_SALE", salePayload());
    b.recovery = {
      state: "completed",
      entry_id: "recovery:x",
      approved_by: B,
      approved_at: "t",
      approvals: 1,
    };
    await seedQueue(a, b);
    const out = await exportQuarantinedEntries(SHOP);
    expect(out.entries).toEqual([]);
    expect(out.recovered_excluded).toBe(2);
  });

  it("an entry never approved is 'held' and carries no recovery fields", async () => {
    asOwner();
    const open = pair({ recoveryStatus: null });
    await seed(open);
    const [e] = (await exportQuarantinedEntries(SHOP)).entries;
    expect(e).toMatchObject({
      id: open.original.id,
      recovery_state: "held",
      legacy_actor_id: STAFF,
      quarantine_reason: "legacy_actor_unverified",
    });
    expect(e).not.toHaveProperty("recovery");
    expect(e).not.toHaveProperty("recovery_entry");
  });

  it("IN PROGRESS: state, approver and the recovery attempt's status are included", async () => {
    asOwner();
    const p = pair({
      state: "in_progress",
      recoveryStatus: "pending",
      error: undefined,
    });
    await seed(p);
    const [e] = (await exportQuarantinedEntries(SHOP)).entries;
    expect(e).toMatchObject({
      recovery_state: "in_progress",
      recovery: { approved_by: B, approvals: 1 },
      recovery_entry: { id: p.key, status: "pending", attempts: 0 },
    });
  });

  it.each([
    ["blocked", "rejected", "Not enough stock for this sale"],
    [
      "blocked",
      "duplicate_key",
      "This already exists. Please use a different name or SKU.",
    ],
    [
      "conflict",
      "idempotency_conflict",
      "The server already has an operation with this id.",
    ],
    ["retryable", "exhausted", "Unknown server error"],
  ] as const)(
    "%s (%s): the failure information is included",
    async (state, code, message) => {
      asOwner();
      const p = pair({ state, recoveryStatus: "failed", error: message, code });
      await seed(p);
      const [e] = (await exportQuarantinedEntries(SHOP)).entries;
      expect(e.recovery_state).toBe(state);
      expect(e.recovery).toMatchObject({ error: message, code });
      expect(e.recovery_entry).toMatchObject({
        id: p.key,
        status: "failed",
        attempts: 1,
        error: message,
        failure_code: code,
      });
    },
  );

  it("lists every unresolved state together, oldest first, never the recovery entries themselves", async () => {
    asOwner();
    const a = pair({
      state: "blocked",
      recoveryStatus: "failed",
      code: "rejected",
      error: "x",
      created_at: "2026-11-12T09:00:00.000Z",
    });
    const b = pair({
      recoveryStatus: null,
      created_at: "2026-11-12T07:00:00.000Z",
    });
    const c = pair({
      state: "in_progress",
      recoveryStatus: "pending",
      created_at: "2026-11-12T08:00:00.000Z",
    });
    const d = pair({
      state: "completed",
      recoveryStatus: "synced",
      created_at: "2026-11-12T06:00:00.000Z",
    });
    for (const p of [a, b, c, d]) await seed(p);
    const out = await exportQuarantinedEntries(SHOP);
    expect(out.entries.map((e) => [e.id, e.recovery_state])).toEqual([
      [b.original.id, "held"],
      [c.original.id, "in_progress"],
      [a.original.id, "blocked"],
    ]);
    expect(out.recovered_excluded).toBe(1);
    expect(out.entries.some((e) => e.id.startsWith("recovery:"))).toBe(false);
  });

  it("still read-only and exact: payloads are preserved (internal metadata stripped) and nothing in the queue changes", async () => {
    asOwner();
    const p = pair({
      state: "blocked",
      recoveryStatus: "failed",
      code: "rejected",
      error: "x",
    });
    (p.original.payload as Record<string, unknown>).__appliedDeltas = [1];
    await seed(p);
    const before = JSON.stringify(db.rows("sync_queue"));
    const [e] = (await exportQuarantinedEntries(SHOP)).entries;
    expect(e.payload).not.toHaveProperty("__appliedDeltas");
    expect(e.payload).toMatchObject({
      sale: expect.any(Object),
      items: expect.any(Array),
    });
    expect(JSON.stringify(db.rows("sync_queue"))).toBe(before);
  });

  it("is still owner-only, verified against the server", async () => {
    session(B, "owner");
    serverData({ role: "staff" });
    await seed(pair({ recoveryStatus: null }));
    await expect(exportQuarantinedEntries(SHOP)).rejects.toBeInstanceOf(
      SyncNotAuthorizedError,
    );
    expect(PAYLOADS).toBeTruthy();
  });
});

// ─── export: crash states and the in-progress warning ─────────────────────────

describe("exportQuarantinedEntries: inconsistent (crash-state) records and the in-progress warning", () => {
  const asOwner = () => {
    session(B, "owner");
    serverData({ role: "owner" });
  };

  it("a recovery attempt that is already SYNCED counts as completed even though the original still says in_progress", async () => {
    asOwner();
    const crashed = pair({ state: "in_progress", recoveryStatus: "synced" });
    const open = pair({ recoveryStatus: null });
    await seed(crashed);
    await seed(open);
    const out = await exportQuarantinedEntries(SHOP);
    expect(out.entries.map((e) => e.id)).toEqual([open.original.id]);
    expect(out.recovered_excluded).toBe(1);
    expect(JSON.stringify(out)).not.toContain(crashed.original.id);
  });

  it.each(["blocked", "retryable", "conflict"] as const)(
    "... whatever stale state (%s) the original claims, a SYNCED attempt wins: the server accepted it",
    async (state) => {
      asOwner();
      await seed(pair({ state, recoveryStatus: "synced" }));
      const out = await exportQuarantinedEntries(SHOP);
      expect(out.entries).toEqual([]);
      expect(out.recovered_excluded).toBe(1);
    },
  );

  it("the export only READS: the inconsistent records are left exactly as they were (no repair, no retry)", async () => {
    asOwner();
    await seed(pair({ state: "in_progress", recoveryStatus: "synced" }));
    const before = JSON.stringify(db.rows("sync_queue"));
    await exportQuarantinedEntries(SHOP);
    expect(JSON.stringify(db.rows("sync_queue"))).toBe(before);
    expect(
      vi
        .mocked(global.fetch)
        .mock.calls.filter(([u]) => String(u).includes("/api/sync")),
    ).toEqual([]);
  });

  it("a synced row that is NOT this original's recovery attempt proves nothing (wrong recovered_from, or not a recovery entry)", async () => {
    asOwner();
    const wrongLink = pair({ state: "in_progress", recoveryStatus: "synced" });
    await seed(wrongLink);
    await db.sync_queue.update(wrongLink.key, { recovered_from: id() });
    const notRecovery = pair({
      state: "in_progress",
      recoveryStatus: "synced",
    });
    await seed(notRecovery);
    await db.sync_queue.update(notRecovery.key, { recovered_from: undefined });

    const out = await exportQuarantinedEntries(SHOP);
    expect(out.entries.map((e) => e.id).sort()).toEqual(
      [wrongLink.original.id, notRecovery.original.id].sort(),
    );
    expect(out.recovered_excluded).toBe(0);
  });

  it("a normal completed recovery (original completed, attempt synced) is excluded, and is counted once", async () => {
    asOwner();
    await seed(pair({ state: "completed", recoveryStatus: "synced" }));
    const out = await exportQuarantinedEntries(SHOP);
    expect(out.entries).toEqual([]);
    expect(out.recovered_excluded).toBe(1);
  });

  it("an IN-PROGRESS recovery carries an explicit warning: it may already be processing; do not replay it by hand", async () => {
    asOwner();
    await seed(pair({ state: "in_progress", recoveryStatus: "pending" }));
    const out = await exportQuarantinedEntries(SHOP);
    const [e] = out.entries;
    expect(e.recovery_state).toBe("in_progress");
    expect(e.warning).toBe(IN_PROGRESS_EXPORT_WARNING);
    expect(e.warning).toMatch(/may already be processing/i);
    expect(e.warning).toMatch(/do not replay/i);
    expect(out.note).toMatch(/do not replay them by hand/i);
  });

  it("an in-progress original whose attempt FAILED (not yet repaired) still warns: nothing is assumed", async () => {
    asOwner();
    await seed(
      pair({ state: "in_progress", recoveryStatus: "failed", error: "x" }),
    );
    const [e] = (await exportQuarantinedEntries(SHOP)).entries;
    expect(e.recovery_state).toBe("in_progress");
    expect(e.warning).toBeTruthy();
  });

  it.each([
    ["held", undefined, null],
    ["blocked", "blocked", "failed"],
    ["conflict", "conflict", "failed"],
    ["retryable", "retryable", "failed"],
  ] as const)("no warning for %s", async (_l, state, status) => {
    asOwner();
    await seed(
      pair({ state, recoveryStatus: status, code: "rejected", error: "x" }),
    );
    const [e] = (await exportQuarantinedEntries(SHOP)).entries;
    expect(e).not.toHaveProperty("warning");
  });

  it("is still owner-only: staff get nothing, not even the crash-state records", async () => {
    session(B, "owner");
    serverData({ role: "staff" });
    await seed(pair({ state: "in_progress", recoveryStatus: "synced" }));
    await expect(exportQuarantinedEntries(SHOP)).rejects.toBeInstanceOf(
      SyncNotAuthorizedError,
    );
  });
});
