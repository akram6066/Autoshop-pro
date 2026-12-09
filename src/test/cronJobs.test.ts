/**
 * Scheduled-job business logic (src/lib/jobs), independent of HTTP.
 *
 * The trial-billing tests use a small in-memory database whose conditional
 * UPDATE is applied atomically, like Postgres: a second UPDATE ... WHERE
 * trial_billing_initiated_at IS NULL finds the row already claimed. That
 * models the guarantee the job relies on; it does not prove Postgres itself.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { runExpireSubscriptions } from "@/lib/jobs/expireSubscriptions";
import { runPruneOldData } from "@/lib/jobs/pruneOldData";
import { runTrialBilling } from "@/lib/jobs/trialBilling";
import { StkPushError } from "@/lib/mpesa";
import type { AdminDb } from "@/lib/jobs/types";

const NOW = new Date("2026-11-14T06:00:00.000Z");
const log = vi.fn().mockResolvedValue(undefined);

// ─── expire / prune ──────────────────────────────────────────────────────────

const rpcDb = (result: {
  data?: unknown;
  error?: { message: string } | null;
}) =>
  ({
    rpc: vi.fn().mockResolvedValue({ data: null, error: null, ...result }),
  }) as unknown as AdminDb;

beforeEach(() => {
  log.mockClear();
});

describe("runExpireSubscriptions", () => {
  it("returns the count and logs when something expired", async () => {
    const db = rpcDb({ data: 4 });
    const r = await runExpireSubscriptions({ db, log });
    expect(r).toEqual({ ok: true, data: { expired: 4 } });
    expect(db.rpc).toHaveBeenCalledWith("expire_stale_subscriptions");
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("stays quiet when nothing expired, and treats null as zero", async () => {
    const r = await runExpireSubscriptions({ db: rpcDb({ data: null }), log });
    expect(r).toEqual({ ok: true, data: { expired: 0 } });
    expect(log).not.toHaveBeenCalled();
  });

  it("reports an RPC failure and logs it at error level", async () => {
    const r = await runExpireSubscriptions({
      db: rpcDb({ error: { message: "boom" } }),
      log,
    });
    expect(r).toEqual({ ok: false, error: "boom" });
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error" }),
    );
  });

  it("running it twice in a row is harmless: the second run finds nothing", async () => {
    let remaining = 2;
    const db = {
      rpc: vi.fn(async () => {
        const n = remaining;
        remaining = 0;
        return { data: n, error: null };
      }),
    } as unknown as AdminDb;
    expect((await runExpireSubscriptions({ db, log })).ok).toBe(true);
    const second = await runExpireSubscriptions({ db, log });
    expect(second).toEqual({ ok: true, data: { expired: 0 } });
  });
});

describe("runPruneOldData", () => {
  it("returns the database summary and logs the REAL counts", async () => {
    const summary = {
      audit_logs_deleted: 5,
      sync_queue_deleted: 2,
      invites_deleted: 1,
      pruned_at: "2026-11-14T03:00:00Z",
    };
    const r = await runPruneOldData({ db: rpcDb({ data: summary }), log });
    expect(r).toEqual({ ok: true, data: summary });
    // regression: the old route read pruned_logs/pruned_queue/pruned_invites,
    // which the function never returns, so this summary was never logged
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0].message).toBe(
      "Data pruned: 5 logs, 2 queue entries, 1 invites",
    );
  });

  it("stays quiet when nothing was pruned", async () => {
    await runPruneOldData({
      db: rpcDb({
        data: {
          audit_logs_deleted: 0,
          sync_queue_deleted: 0,
          invites_deleted: 0,
        },
      }),
      log,
    });
    expect(log).not.toHaveBeenCalled();
  });

  // MOCKED RPC (rpcDb): these pin how the job REPORTS prune_old_data()'s result.
  // The function's own behaviour is tested in tests/db/inviteExpiry.db.test.ts.
  it("F8: includes invites_expired in the result and in the log line", async () => {
    const summary = {
      audit_logs_deleted: 5,
      sync_queue_deleted: 2,
      invites_deleted: 1,
      invites_expired: 3,
      pruned_at: "2026-11-14T03:00:00Z",
    };
    const r = await runPruneOldData({ db: rpcDb({ data: summary }), log });
    expect(r).toEqual({ ok: true, data: summary });
    expect(log.mock.calls[0][0].message).toBe(
      "Data pruned: 5 logs, 2 queue entries, 1 invites, 3 invites expired",
    );
    expect(log.mock.calls[0][0].details).toMatchObject({ invites_expired: 3 });
  });

  it("F8: logs when invitations are the ONLY records cleaned up", async () => {
    await runPruneOldData({
      db: rpcDb({
        data: {
          audit_logs_deleted: 0,
          sync_queue_deleted: 0,
          invites_deleted: 0,
          invites_expired: 2,
        },
      }),
      log,
    });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0].message).toBe(
      "Data pruned: 0 logs, 0 queue entries, 0 invites, 2 invites expired",
    );
  });

  it("F8: stays quiet when invites_expired is 0 or absent (older database function)", async () => {
    await runPruneOldData({
      db: rpcDb({
        data: {
          audit_logs_deleted: 0,
          sync_queue_deleted: 0,
          invites_deleted: 0,
          invites_expired: 0,
        },
      }),
      log,
    });
    expect(log).not.toHaveBeenCalled();
  });

  it("warns when invitations were skipped, even if every other count is zero", async () => {
    const summary = {
      audit_logs_deleted: 0,
      sync_queue_deleted: 0,
      invites_deleted: 0,
      invites_expired: 0,
      invites_expiry_skipped: 2,
    };
    const r = await runPruneOldData({ db: rpcDb({ data: summary }), log });
    expect(r).toEqual({ ok: true, data: summary }); // the run itself succeeded, field returned
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0].level).toBe("warning");
    expect(log.mock.calls[0][0].message).toMatch(
      /2 pending invite\(s\) past expiry were NOT expired/,
    );
    expect(log.mock.calls[0][0].message).not.toMatch(/invites expired/);
    expect(log.mock.calls[0][0].details).toMatchObject({
      invites_expired: 0,
      invites_expiry_skipped: 2,
    });
  });

  it("with skipped invitations AND other work: an info line (expired count only) plus a warning", async () => {
    await runPruneOldData({
      db: rpcDb({
        data: {
          audit_logs_deleted: 1,
          sync_queue_deleted: 0,
          invites_deleted: 0,
          invites_expired: 3,
          invites_expiry_skipped: 2,
        },
      }),
      log,
    });
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[0][0]).toMatchObject({
      level: "info",
      message:
        "Data pruned: 1 logs, 0 queue entries, 0 invites, 3 invites expired",
    });
    expect(log.mock.calls[1][0].level).toBe("warning");
    expect(log.mock.calls[1][0].message).toMatch(/^2 pending invite/);
  });

  it("no warning when invites_expiry_skipped is 0 or absent (older database function)", async () => {
    await runPruneOldData({
      db: rpcDb({
        data: {
          audit_logs_deleted: 0,
          sync_queue_deleted: 0,
          invites_deleted: 0,
          invites_expired: 0,
          invites_expiry_skipped: 0,
        },
      }),
      log,
    });
    await runPruneOldData({
      db: rpcDb({
        data: {
          audit_logs_deleted: 0,
          sync_queue_deleted: 0,
          invites_deleted: 0,
          invites_expired: 1,
        },
      }),
      log,
    });
    expect(log.mock.calls.filter((c) => c[0].level === "warning")).toHaveLength(
      0,
    );
  });

  it("copes with a null result and reports failures", async () => {
    expect(await runPruneOldData({ db: rpcDb({ data: null }), log })).toEqual({
      ok: true,
      data: {},
    });
    expect(
      await runPruneOldData({ db: rpcDb({ error: { message: "nope" } }), log }),
    ).toEqual({ ok: false, error: "nope" });
  });
});

// ─── trial billing ───────────────────────────────────────────────────────────

type Sub = {
  id: string;
  user_id: string;
  status: string;
  auto_bill_at_end: boolean;
  billing_phone: string | null;
  billing_cycle: "monthly" | "annual";
  trial_ends_at: string;
  trial_billing_initiated_at: string | null;
  subscription_plans: {
    name: string;
    display_name: string;
    price_kes: number;
    annual_discount_pct: number;
  };
};
type Payment = Record<string, unknown>;

let subs: Sub[];
let payments: Payment[];
let failPaymentInsert: boolean;
let failPaymentIdUpdate: boolean;
let updateYield: boolean;

const sub = (over: Partial<Sub> = {}): Sub => ({
  id: "sub-1",
  user_id: "user-1",
  status: "trial",
  auto_bill_at_end: true,
  billing_phone: "254700000001",
  billing_cycle: "monthly",
  trial_ends_at: "2026-11-13T00:00:00.000Z",
  trial_billing_initiated_at: null,
  subscription_plans: {
    name: "pro",
    display_name: "Pro",
    price_kes: 1000,
    annual_discount_pct: 20,
  },
  ...over,
});

type Filter = [string, "eq" | "is" | "not" | "lt", unknown];

function matches(row: Record<string, unknown>, filters: Filter[]) {
  return filters.every(([k, op, v]) => {
    const val = row[k];
    if (op === "eq") return val === v;
    if (op === "is") return v === null ? val == null : val === v;
    if (op === "not") return v === null ? val != null : val !== v; // not(col,"is",null)
    if (op === "lt") return val != null && String(val) < String(v);
    return false;
  });
}

function fakeDb(): AdminDb {
  const from = (table: string) => {
    const filters: Filter[] = [];
    let op: "select" | "update" | "insert" = "select";
    let patch: Record<string, unknown> = {};
    const rowsFor = () =>
      (table === "subscriptions" ? subs : payments) as Record<
        string,
        unknown
      >[];
    const exec = async (): Promise<{ data: unknown; error: unknown }> => {
      if (op === "insert") {
        if (table === "mpesa_payments" && failPaymentInsert) {
          return { data: null, error: { message: "insert failed" } };
        }
        // the migration's partial unique index: one unresolved push per user
        const unresolved = payments.some(
          (r) =>
            r.user_id === patch.user_id &&
            r.status === "pending" &&
            ["initiating", "ambiguous"].includes(String(r.push_state)),
        );
        if (unresolved) {
          return {
            data: null,
            error: { code: "23505", message: "duplicate key value" },
          };
        }
        const row = { id: `pay-${payments.length + 1}`, ...patch };
        payments.push(row);
        return { data: [{ id: row.id }], error: null };
      }
      if (op === "update") {
        if (updateYield) await Promise.resolve(); // let a concurrent run interleave
        if (
          table === "mpesa_payments" &&
          failPaymentIdUpdate &&
          patch.merchant_request_id
        ) {
          return { data: null, error: { message: "update failed" } };
        }
        // evaluated and applied in one synchronous step = atomic
        const hit = rowsFor().filter((r) => matches(r, filters));
        hit.forEach((r) => Object.assign(r, patch));
        return { data: hit.map((r) => ({ id: r.id })), error: null };
      }
      // select: a snapshot, like a read that happened before any later write
      const hit = rowsFor().filter((r) => matches(r, filters));
      return {
        data: hit.map((r) => JSON.parse(JSON.stringify(r))),
        error: null,
      };
    };
    const b: Record<string, unknown> = {
      select: () => b,
      insert: (p: Record<string, unknown>) => {
        op = "insert";
        patch = p;
        return b;
      },
      update: (p: Record<string, unknown>) => {
        op = "update";
        patch = p;
        return b;
      },
      eq: (k: string, v: unknown) => (filters.push([k, "eq", v]), b),
      is: (k: string, v: unknown) => (filters.push([k, "is", v]), b),
      not: (k: string, _o: string, v: unknown) => (
        filters.push([k, "not", v]),
        b
      ),
      lt: (k: string, v: unknown) => (filters.push([k, "lt", v]), b),
      single: () =>
        exec().then((r) =>
          Array.isArray(r.data)
            ? { data: r.data[0] ?? null, error: r.error }
            : r,
        ),
      then: (res: (v: unknown) => void, rej: (e: unknown) => void) =>
        exec().then(res, rej),
    };
    return b;
  };
  const rpc = async () => ({ data: 0, error: null });
  return { from, rpc } as unknown as AdminDb;
}

let pushCalls: Array<{ phone: string; amountKes: number }>;
let pushImpl: () => Promise<{
  checkoutRequestId: string;
  merchantRequestId: string;
  responseCode: string;
  customerMessage: string;
}>;
let pushCounter: number;
const stk = (p: { phone: string; amountKes: number }) => {
  pushCalls.push({ phone: p.phone, amountKes: p.amountKes });
  return pushImpl();
};
const run = (deps = {}) =>
  runTrialBilling({
    db: fakeDb(),
    log,
    now: () => NOW,
    initiateStkPush: stk as never,
    sleep: async () => undefined,
    ...deps,
  });

beforeEach(() => {
  subs = [sub()];
  payments = [];
  pushCalls = [];
  pushCounter = 0;
  failPaymentInsert = false;
  failPaymentIdUpdate = false;
  updateYield = false;
  pushImpl = async () => {
    pushCounter++;
    return {
      checkoutRequestId: `ws_CO_${pushCounter}`,
      merchantRequestId: `mr_${pushCounter}`,
      responseCode: "0",
      customerMessage: "ok",
    };
  };
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("runTrialBilling", () => {
  it("bills a due trial once: claim, pending payment with the real ids, one push", async () => {
    const r = await run();
    expect(r).toEqual({
      ok: true,
      data: { initiated: 1, failed: 0, skipped: 0, ambiguous: 0 },
    });
    expect(pushCalls).toEqual([{ phone: "254700000001", amountKes: 1000 }]);
    expect(subs[0].trial_billing_initiated_at).toBe(NOW.toISOString());
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({
      user_id: "user-1",
      subscription_id: "sub-1",
      status: "pending",
      amount_kes: 1000,
      target_plan_name: "pro",
      checkout_request_id: "ws_CO_1",
      merchant_request_id: "mr_1",
    });
  });

  it("annual billing uses the discounted yearly amount", async () => {
    subs = [sub({ billing_cycle: "annual" })];
    await run();
    expect(pushCalls[0].amountKes).toBe(9600); // 1000 * 0.8 * 12
  });

  it("RUNNING IT TWICE sends ONE request and creates ONE payment", async () => {
    await run();
    const second = await run();
    expect(second).toEqual({
      ok: true,
      data: { initiated: 0, failed: 0, skipped: 0, ambiguous: 0 },
    });
    expect(pushCalls).toHaveLength(1);
    expect(payments).toHaveLength(1);
  });

  it("TWO SCHEDULERS AT ONCE (Vercel + pg_net) send ONE request and create ONE payment", async () => {
    updateYield = true; // force the two runs to interleave around the claim
    const [a, b] = await Promise.all([run(), run()]);
    expect(pushCalls).toHaveLength(1);
    expect(payments).toHaveLength(1);
    const totals = [a, b].map((r) => (r.ok ? r.data : null)!);
    expect(totals.reduce((n, t) => n + t.initiated, 0)).toBe(1);
    expect(totals.reduce((n, t) => n + t.skipped, 0)).toBe(1);
  });

  it("many overlapping runs still send exactly one request per subscription", async () => {
    subs = [
      sub({ id: "s1", user_id: "u1" }),
      sub({ id: "s2", user_id: "u2", billing_phone: "254700000002" }),
    ];
    updateYield = true;
    await Promise.all([run(), run(), run(), run(), run()]);
    expect(pushCalls).toHaveLength(2);
    expect(payments).toHaveLength(2);
    expect(new Set(pushCalls.map((p) => p.phone)).size).toBe(2);
  });

  it("a timeout or lost response is AMBIGUOUS: the payment stays pending (not failed), the claim stays, and it is never re-sent", async () => {
    pushImpl = async () => {
      throw new StkPushError("M-Pesa did not answer in time", "ambiguous");
    };
    const first = await run();
    expect(first).toEqual({
      ok: true,
      data: { initiated: 0, failed: 0, skipped: 0, ambiguous: 1 },
    });
    expect(subs[0].trial_billing_initiated_at).not.toBeNull();
    expect(payments[0]).toMatchObject({
      status: "pending",
      push_state: "ambiguous",
    });
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ level: "warning" }),
    );

    await run(); // next day's run / a retry
    expect(pushCalls).toHaveLength(1); // no second request
    expect(payments).toHaveLength(1);
  });

  it("an unexpected non-Stk error is treated as ambiguous too (cautious)", async () => {
    pushImpl = async () => {
      throw new Error("socket hang up");
    };
    const r = await run();
    expect(r).toMatchObject({ ok: true, data: { failed: 0, ambiguous: 1 } });
    expect(payments[0]).toMatchObject({
      status: "pending",
      push_state: "ambiguous",
    });
  });

  it("a push Daraja REFUSED is failed/rejected (nothing was sent)", async () => {
    pushImpl = async () => {
      throw new StkPushError("STK push error: 400", "rejected");
    };
    const r = await run();
    expect(r).toMatchObject({
      ok: true,
      data: { initiated: 0, failed: 1, ambiguous: 0 },
    });
    expect(payments[0]).toMatchObject({
      status: "failed",
      push_state: "rejected",
    });
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error" }),
    );
  });

  it("a user who already has a push in flight is not prompted twice: skipped, and the claim is released for later", async () => {
    payments.push({
      id: "existing",
      user_id: "user-1",
      status: "pending",
      push_state: "ambiguous",
    });
    const r = await run();
    expect(r).toEqual({
      ok: true,
      data: { initiated: 0, failed: 0, skipped: 1, ambiguous: 0 },
    });
    expect(pushCalls).toHaveLength(0);
    expect(subs[0].trial_billing_initiated_at).toBeNull();
    // once the earlier push is resolved the next run bills normally
    payments[0].status = "failed";
    expect((await run()).ok).toBe(true);
    expect(pushCalls).toHaveLength(1);
  });

  it("the payment is written as 'initiating' and becomes 'accepted' with Daraja's ids", async () => {
    let atPush: unknown;
    pushImpl = async () => {
      atPush = payments[0]?.push_state;
      pushCounter++;
      return {
        checkoutRequestId: `ws_CO_${pushCounter}`,
        merchantRequestId: `mr_${pushCounter}`,
        responseCode: "0",
        customerMessage: "ok",
      };
    };
    await run();
    expect(atPush).toBe("initiating");
    expect(payments[0]).toMatchObject({
      push_state: "accepted",
      checkout_request_id: "ws_CO_1",
    });
  });

  it("a failed id update is retried before it is reported", async () => {
    let failures = 2;
    const original = fakeDb;
    void original;
    failPaymentIdUpdate = false;
    // fail the first two id updates only
    const realRun = run;
    void realRun;
    const db = fakeDb();
    const from = db.from.bind(db);
    (db as unknown as { from: unknown }).from = (table: string) => {
      const b = from(table) as Record<string, (...a: unknown[]) => unknown>;
      const upd = b.update;
      b.update = (patch: Record<string, unknown>) => {
        if (
          table === "mpesa_payments" &&
          patch.push_state === "accepted" &&
          failures > 0
        ) {
          failures--;
          const failing: Record<string, unknown> = {};
          for (const m of ["eq", "select"]) failing[m] = () => failing;
          failing.then = (res: (v: unknown) => void) =>
            res({ data: null, error: { message: "update failed" } });
          return failing;
        }
        return upd(patch);
      };
      return b;
    };
    const r = await run({ db });
    expect(r).toMatchObject({ ok: true, data: { initiated: 1 } });
    expect(payments[0]).toMatchObject({
      push_state: "accepted",
      checkout_request_id: "ws_CO_1",
    });
    expect(
      log.mock.calls.some((c) => /RECONCILE REQUIRED/.test(c[0].message)),
    ).toBe(false);
  });

  it("a Daraja rejection marks the payment failed and does not leave a phantom pending row", async () => {
    pushImpl = async () => ({
      checkoutRequestId: "x",
      merchantRequestId: "y",
      responseCode: "1",
      customerMessage: "no",
    });
    const r = await run();
    expect(r).toMatchObject({ ok: true, data: { initiated: 0, failed: 1 } });
    expect(payments.filter((p) => p.status === "pending")).toHaveLength(0);
    expect(payments[0]).toMatchObject({ status: "failed" });
  });

  it("if the pending payment cannot be recorded NO request is sent, and the row is released for the next run", async () => {
    failPaymentInsert = true;
    const first = await run();
    expect(first).toMatchObject({
      ok: true,
      data: { initiated: 0, failed: 1 },
    });
    expect(pushCalls).toHaveLength(0);
    expect(subs[0].trial_billing_initiated_at).toBeNull();

    failPaymentInsert = false;
    const second = await run();
    expect(second).toMatchObject({ ok: true, data: { initiated: 1 } });
    expect(pushCalls).toHaveLength(1);
  });

  it("the pending payment exists BEFORE the push (a fast callback always finds it)", async () => {
    let paymentsAtPush = -1;
    pushImpl = async () => {
      paymentsAtPush = payments.length;
      return {
        checkoutRequestId: "ws_CO_9",
        merchantRequestId: "mr_9",
        responseCode: "0",
        customerMessage: "ok",
      };
    };
    await run();
    expect(paymentsAtPush).toBe(1);
  });

  it("if Daraja accepted but the payment row cannot be updated, it asks for reconciliation and still counts the push", async () => {
    failPaymentIdUpdate = true;
    const r = await run();
    expect(r).toMatchObject({ ok: true, data: { initiated: 1, failed: 0 } });
    expect(
      log.mock.calls.some((c) => /RECONCILE REQUIRED/.test(c[0].message)),
    ).toBe(true);
  });

  it("skips rows that are not due or not billable", async () => {
    subs = [
      sub({ id: "a", auto_bill_at_end: false }),
      sub({ id: "b", billing_phone: null }),
      sub({ id: "c", status: "expired" }),
      sub({ id: "d", trial_ends_at: "2026-11-20T00:00:00.000Z" }),
      sub({ id: "e", trial_billing_initiated_at: "2026-11-13T06:00:00.000Z" }),
      sub({
        id: "f",
        subscription_plans: {
          name: "trial",
          display_name: "Free",
          price_kes: 0,
          annual_discount_pct: 0,
        },
      }),
    ];
    const r = await run();
    expect(r).toEqual({
      ok: true,
      data: { initiated: 0, failed: 0, skipped: 0, ambiguous: 0 },
    });
    expect(pushCalls).toHaveLength(0);
    expect(payments).toHaveLength(0);
  });

  it("one failing subscription does not stop the others", async () => {
    subs = [
      sub({ id: "s1", user_id: "u1" }),
      sub({ id: "s2", user_id: "u2", billing_phone: "254700000002" }),
    ];
    let n = 0;
    pushImpl = async () => {
      n++;
      if (n === 1) throw new Error("down");
      return {
        checkoutRequestId: "ws_ok",
        merchantRequestId: "mr_ok",
        responseCode: "0",
        customerMessage: "ok",
      };
    };
    const r = await run();
    expect(r).toMatchObject({
      ok: true,
      data: { initiated: 1, failed: 0, ambiguous: 1 },
    });
  });

  it("reports a failed due-list query", async () => {
    const db = {
      from: () => {
        const b: Record<string, unknown> = {};
        for (const m of ["select", "eq", "not", "is", "lt"]) b[m] = () => b;
        b.then = (res: (v: unknown) => void) =>
          res({ data: null, error: { message: "db down" } });
        return b;
      },
      rpc: async () => ({ data: 0, error: null }),
    } as unknown as AdminDb;
    expect(await runTrialBilling({ db, log, now: () => NOW })).toEqual({
      ok: false,
      error: "db down",
    });
  });
});

// ─── the HTTP layer is a thin wrapper ────────────────────────────────────────

describe("the routes only authenticate, run the job and map the result", () => {
  const runExpire = vi.fn();
  const runPrune = vi.fn();
  const runBilling = vi.fn();

  const load = async () => {
    vi.resetModules();
    vi.doMock("@/lib/jobs/expireSubscriptions", () => ({
      runExpireSubscriptions: runExpire,
    }));
    vi.doMock("@/lib/jobs/pruneOldData", () => ({ runPruneOldData: runPrune }));
    vi.doMock("@/lib/jobs/trialBilling", () => ({
      runTrialBilling: runBilling,
    }));
    return {
      downgrade: await import("@/app/api/admin/run-downgrade/route"),
      prune: await import("@/app/api/admin/run-prune/route"),
      billing: await import("@/app/api/admin/trigger-trial-billing/route"),
    };
  };
  const call = (
    h: (r: NextRequest) => Promise<Response>,
    method: "GET" | "POST",
    secret: string | null,
  ) =>
    h(
      new NextRequest("https://app.example.com/x", {
        method,
        headers: secret ? { authorization: `Bearer ${secret}` } : {},
      }),
    );

  beforeEach(() => {
    process.env.CRON_SECRET = "route-secret-0123456789-Zq8Lm2Xv-Kp4Rt";
    runExpire.mockReset().mockResolvedValue({ ok: true, data: { expired: 2 } });
    runPrune
      .mockReset()
      .mockResolvedValue({ ok: true, data: { audit_logs_deleted: 1 } });
    runBilling.mockReset().mockResolvedValue({
      ok: true,
      data: { initiated: 1, failed: 0, skipped: 0, ambiguous: 0 },
    });
  });

  it.each(["GET", "POST"] as const)(
    "%s runs the SAME job and returns the same body",
    async (method) => {
      const { downgrade, prune, billing } = await load();
      const s = "route-secret-0123456789-Zq8Lm2Xv-Kp4Rt";
      const d = await call(downgrade[method], method, s);
      expect(await d.json()).toEqual({ ok: true, expired: 2 });
      const p = await call(prune[method], method, s);
      expect(await p.json()).toEqual({ ok: true, audit_logs_deleted: 1 });
      const b = await call(billing[method], method, s);
      expect(await b.json()).toEqual({
        ok: true,
        initiated: 1,
        failed: 0,
        skipped: 0,
        ambiguous: 0,
      });
    },
  );

  it("GET and POST each call the job exactly once", async () => {
    const { downgrade } = await load();
    await call(downgrade.GET, "GET", "route-secret-0123456789-Zq8Lm2Xv-Kp4Rt");
    await call(
      downgrade.POST,
      "POST",
      "route-secret-0123456789-Zq8Lm2Xv-Kp4Rt",
    );
    expect(runExpire).toHaveBeenCalledTimes(2);
  });

  it("a failed job becomes HTTP 500 with the error", async () => {
    runExpire.mockResolvedValue({ ok: false, error: "boom" });
    runBilling.mockResolvedValue({ ok: false, error: "db down" });
    const { downgrade, billing } = await load();
    const s = "route-secret-0123456789-Zq8Lm2Xv-Kp4Rt";
    const d = await call(downgrade.GET, "GET", s);
    expect(d.status).toBe(500);
    expect(await d.json()).toEqual({ error: "boom" });
    expect((await call(billing.POST, "POST", s)).status).toBe(500);
  });

  it("an unauthenticated request never reaches any job", async () => {
    const { downgrade, prune, billing } = await load();
    for (const h of [downgrade, prune, billing]) {
      for (const method of ["GET", "POST"] as const) {
        expect((await call(h[method], method, null)).status).toBe(401);
        expect((await call(h[method], method, "wrong")).status).toBe(401);
      }
    }
    expect(runExpire).not.toHaveBeenCalled();
    expect(runPrune).not.toHaveBeenCalled();
    expect(runBilling).not.toHaveBeenCalled();
  });
});
