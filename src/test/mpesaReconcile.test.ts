/**
 * Reconciliation of M-Pesa payments that a callback did not settle (M2/H1).
 * The job only QUERIES Daraja through the same verified, atomic path as the
 * callback; it never sends anything to a customer.
 */
import { readFileSync } from "fs";
import { resolve } from "path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const settle = vi.fn();
vi.mock("@/lib/mpesa/confirm", async (orig) => ({
  ...(await orig<typeof import("@/lib/mpesa/confirm")>()),
  settleMpesaPaymentByQuery: (...a: unknown[]) => settle(...a),
}));
const log = vi.fn().mockResolvedValue(undefined);
vi.mock("@/lib/admin/logger", () => ({
  logEvent: (...a: unknown[]) => log(...a),
}));

import { runReconcileMpesa } from "@/lib/jobs/reconcileMpesa";
import type { AdminDb } from "@/lib/jobs/types";

const NOW = new Date("2026-11-14T12:00:00.000Z");
const minutesAgo = (m: number) =>
  new Date(NOW.getTime() - m * 60_000).toISOString();

type Row = { id: string; checkout_request_id: string };
let rows: Row[];
let expireResult: { data: unknown; error: unknown };
let queryError: { message: string } | null;
const filters: Array<[string, ...unknown[]]> = [];
const order: string[] = [];
const stamped: Array<Record<string, unknown>> = [];
let limitUsed: number | null;

function fakeDb(): AdminDb {
  const from = (table: string) => {
    const b: Record<string, unknown> = {};
    let isUpdate = false;
    let patch: Record<string, unknown> = {};
    for (const m of ["select", "order", "or", "eq", "lt", "gt", "limit"]) {
      b[m] = (...a: unknown[]) => {
        if (m === "limit") limitUsed = a[0] as number;
        if (!isUpdate) filters.push([m, ...a]);
        if (isUpdate && m === "eq") {
          order.push(`stamp:${String(a[1])}`);
          stamped.push(patch);
        }
        return b;
      };
    }
    b.update = (p: Record<string, unknown>) => {
      isUpdate = true;
      patch = p;
      void patch;
      return b;
    };
    b.then = (res: (v: unknown) => void) =>
      res(
        isUpdate
          ? { data: null, error: null }
          : { data: queryError ? null : rows, error: queryError },
      );
    void table;
    return b;
  };
  const rpc = vi.fn(async () => expireResult);
  return { from, rpc } as unknown as AdminDb;
}

const sleep = vi.fn().mockResolvedValue(undefined);
const run = (extra = {}) =>
  runReconcileMpesa({ db: fakeDb(), log, now: () => NOW, sleep, ...extra });

beforeEach(() => {
  rows = [];
  expireResult = { data: 0, error: null };
  queryError = null;
  filters.length = 0;
  order.length = 0;
  stamped.length = 0;
  limitUsed = null;
  settle
    .mockReset()
    .mockResolvedValue({ ok: true, detail: { outcome: "already_processed" } });
  log.mockClear();
  sleep.mockClear();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("runReconcileMpesa", () => {
  it("selects only open, accepted payments in the right age window that were not checked recently", async () => {
    await run();
    const f = (name: string) => filters.filter((x) => x[0] === name);
    expect(f("eq")).toEqual(
      expect.arrayContaining([
        ["eq", "status", "pending"],
        ["eq", "push_state", "accepted"],
      ]),
    );
    expect(f("lt")[0]).toEqual(["lt", "created_at", minutesAgo(3)]); // give the customer time
    expect(f("gt")[0][1]).toBe("created_at");
    expect(f("gt")[0][2]).toBe(
      new Date(NOW.getTime() - 3 * 86_400_000).toISOString(),
    );
    expect(String(f("or")[0][1])).toContain(
      `last_verify_at.lt.${minutesAgo(5)}`,
    );
    expect(String(f("or")[0][1])).toContain("last_verify_at.is.null");
    expect(limitUsed).toBe(25);
  });

  it("an empty queue is a clean no-op", async () => {
    expect(await run()).toEqual({
      ok: true,
      data: {
        checked: 0,
        activated: 0,
        failed: 0,
        pending: 0,
        unavailable: 0,
        held: 0,
        expired: 0,
      },
    });
    expect(settle).not.toHaveBeenCalled();
  });

  it("asks Daraja about each payment with its stored checkout id, and records that it asked BEFORE asking", async () => {
    rows = [
      { id: "p1", checkout_request_id: "ws_1" },
      { id: "p2", checkout_request_id: "ws_2" },
    ];
    settle.mockImplementation(async (_db: unknown, id: string) => {
      order.push(`settle:${id}`);
      return { ok: true, detail: { outcome: "activated" } };
    });
    const r = await run();
    expect(r).toMatchObject({ ok: true, data: { checked: 2, activated: 2 } });
    expect(order).toEqual([
      "stamp:p1",
      "settle:ws_1",
      "stamp:p2",
      "settle:ws_2",
    ]);
    // what is written is the time of the check, so the next run skips it for 5 minutes
    expect(stamped).toEqual([
      { last_verify_at: NOW.toISOString() },
      { last_verify_at: NOW.toISOString() },
    ]);
  });

  it("maps every outcome to the right counter", async () => {
    rows = ["a", "b", "c", "d", "e", "f"].map((x) => ({
      id: x,
      checkout_request_id: `ws_${x}`,
    }));
    const outcomes = [
      { ok: true, detail: { outcome: "activated" } },
      { ok: true, detail: { outcome: "failed_recorded" } },
      { ok: true, detail: { outcome: "verification_pending" } },
      {
        ok: true,
        detail: { outcome: "verification_unavailable", reason: "timeout" },
      },
      { ok: true, detail: { outcome: "merchant_mismatch", userId: "u" } },
      { ok: false, reason: "rpc_failed" },
    ];
    let i = 0;
    settle.mockImplementation(async () => outcomes[i++]);
    const r = await run();
    expect(r).toEqual({
      ok: true,
      data: {
        checked: 6,
        activated: 1,
        failed: 1,
        pending: 1,
        unavailable: 2,
        held: 1,
        expired: 0,
      },
    });
    const errors = log.mock.calls
      .map((c) => c[0])
      .filter((e) => e.level === "error");
    expect(errors).toHaveLength(2); // the held one and the rpc failure
    expect(errors.every((e) => /RECONCILE REQUIRED/.test(e.message))).toBe(
      true,
    );
  });

  it("running it again changes nothing: settled payments are already_processed", async () => {
    rows = [{ id: "p1", checkout_request_id: "ws_1" }];
    const r = await run();
    expect(r).toMatchObject({
      ok: true,
      data: { checked: 1, activated: 0, failed: 0, held: 0 },
    });
  });

  it("expires pushes that never got an answer and says so (a customer may need manual follow-up)", async () => {
    expireResult = { data: 2, error: null };
    const r = await run();
    expect(r).toMatchObject({ ok: true, data: { expired: 2 } });
    expect(log.mock.calls[0][0]).toMatchObject({ level: "warning" });
    expect(log.mock.calls[0][0].message).toMatch(/never confirmed/);
  });

  it("a failing expiry call does not stop the reconciliation", async () => {
    expireResult = { data: null, error: { message: "boom" } };
    rows = [{ id: "p1", checkout_request_id: "ws_1" }];
    expect(await run()).toMatchObject({
      ok: true,
      data: { checked: 1, expired: 0 },
    });
  });

  it("a failing expiry call is logged as a warning that points at the migration (never silent)", async () => {
    expireResult = {
      data: null,
      error: { message: "function does not exist" },
    };
    await run();
    const warn = log.mock.calls
      .map((c) => c[0])
      .find((e) => e.level === "warning");
    expect(warn?.message).toMatch(/20261114150000/);
    expect(warn?.details).toEqual({ error: "function does not exist" });
  });

  it("paces Daraja queries", async () => {
    rows = [
      { id: "p1", checkout_request_id: "ws_1" },
      { id: "p2", checkout_request_id: "ws_2" },
    ];
    await run();
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(400);
  });

  it("honours the batch limit", async () => {
    await run({ limit: 3 });
    expect(limitUsed).toBe(3);
  });

  it("reports a failed lookup", async () => {
    queryError = { message: "db down" };
    expect(await run()).toEqual({ ok: false, error: "db down" });
  });

  it("only QUERIES Daraja: it can never send a customer another prompt", () => {
    const src = readFileSync(
      resolve(__dirname, "../lib/jobs/reconcileMpesa.ts"),
      "utf8",
    );
    expect(src).not.toMatch(/initiateStkPush|stkpush\/v1\/processrequest/);
  });

  it("never logs a phone number", async () => {
    rows = [{ id: "p1", checkout_request_id: "ws_1" }];
    settle.mockResolvedValue({
      ok: true,
      detail: { outcome: "amount_mismatch" },
    });
    await run();
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/2547\d{8}/);
  });
});

// ─── the route ───────────────────────────────────────────────────────────────

describe("/api/admin/reconcile-mpesa", () => {
  const run2 = vi.fn();
  const load = async () => {
    vi.resetModules();
    vi.doMock("@/lib/jobs/reconcileMpesa", () => ({ runReconcileMpesa: run2 }));
    return import("@/app/api/admin/reconcile-mpesa/route");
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
    process.env.CRON_SECRET = "reconcile-secret-0123456789-Zq8Lm2Xv";
    run2
      .mockReset()
      .mockResolvedValue({ ok: true, data: { checked: 1, activated: 1 } });
  });

  it.each(["GET", "POST"] as const)(
    "%s authenticates, runs the job once and returns its summary",
    async (method) => {
      const route = await load();
      const res = await call(
        route[method],
        method,
        "reconcile-secret-0123456789-Zq8Lm2Xv",
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, checked: 1, activated: 1 });
      expect(run2).toHaveBeenCalledTimes(1);
    },
  );

  it("rejects missing/wrong credentials before the job runs; 503 when CRON_SECRET is unset", async () => {
    const route = await load();
    for (const method of ["GET", "POST"] as const) {
      expect((await call(route[method], method, null)).status).toBe(401);
      expect((await call(route[method], method, "wrong")).status).toBe(401);
    }
    delete process.env.CRON_SECRET;
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await call(route.POST, "POST", "x")).status).toBe(503);
    expect(run2).not.toHaveBeenCalled();
  });

  it("a failed job is a 500", async () => {
    run2.mockResolvedValue({ ok: false, error: "db down" });
    const route = await load();
    const res = await call(
      route.GET,
      "GET",
      "reconcile-secret-0123456789-Zq8Lm2Xv",
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "db down" });
  });
});
