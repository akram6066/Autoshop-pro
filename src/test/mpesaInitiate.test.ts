/**
 * POST /api/subscription/initiate (M2): what a timeout, a lost response or a
 * failed id update does to the payment, and how retries avoid a second STK
 * push. The database is a small in-memory fake that enforces the same
 * "one unresolved push per user" rule as the migration's partial unique index
 * (the real index is tested on PostgreSQL in tests/db).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const USER = "user-1";
let currentUser: { id: string } | null;

vi.mock("@/lib/supabase/server", () => ({
  createServerSupabaseClient: async () => ({
    auth: { getUser: async () => ({ data: { user: currentUser } }) },
  }),
}));
const enforceRateLimit = vi.fn();
vi.mock("@/lib/api/rate-limit", () => ({
  enforceRateLimit: (...a: unknown[]) => enforceRateLimit(...a),
}));
const logEvent = vi.fn().mockResolvedValue(undefined);
vi.mock("@/lib/admin/logger", () => ({
  logEvent: (...a: unknown[]) => logEvent(...a),
}));
const initiateStkPush = vi.fn();
vi.mock("@/lib/mpesa", async (orig) => ({
  ...(await orig<typeof import("@/lib/mpesa")>()),
  initiateStkPush: (...a: unknown[]) => initiateStkPush(...a),
}));

type Pay = {
  id: string;
  user_id: string;
  checkout_request_id: string;
  merchant_request_id?: string | null;
  status: string;
  push_state: string;
  result_desc?: string;
  amount_kes: number;
  phone_number: string;
  target_plan_name: string;
  billing_cycle: string;
  ageMinutes: number;
};
let payments: Pay[];
let idCounter: number;
let insertError: { code?: string; message: string } | null;
/** how many id-swap updates (those that set push_state 'accepted') fail */
let failIdUpdates: number;
let idUpdateMode: "error" | "zero";
let idUpdateAttempts: number;
const PLAN = {
  price_kes: 1000,
  annual_discount_pct: 20,
  display_name: "Pro",
  name: "pro",
};

function paymentsBuilder() {
  const filters: Array<[string, unknown]> = [];
  let op: "insert" | "update" | null = null;
  let patch: Record<string, unknown> = {};
  const rowsMatching = () =>
    payments.filter((r) =>
      filters.every(([k, v]) => (r as Record<string, unknown>)[k] === v),
    );
  const finish = (selected: boolean, single: boolean) => {
    if (op === "insert") {
      if (insertError) return { data: null, error: insertError };
      const live = payments.some(
        (r) =>
          r.user_id === patch.user_id &&
          r.status === "pending" &&
          ["initiating", "ambiguous"].includes(r.push_state),
      );
      if (patch.push_state === "initiating" && live) {
        return {
          data: null,
          error: {
            code: "23505",
            message: "duplicate key value violates unique constraint",
          },
        };
      }
      const row = {
        id: `pay-${++idCounter}`,
        ageMinutes: 0,
        ...patch,
      } as unknown as Pay;
      payments.push(row);
      return {
        data: selected ? (single ? { id: row.id } : [{ id: row.id }]) : null,
        error: null,
      };
    }
    if (op === "update") {
      if (patch.push_state === "accepted") {
        idUpdateAttempts++;
        if (failIdUpdates > 0) {
          failIdUpdates--;
          return idUpdateMode === "error"
            ? { data: null, error: { message: "update failed" } }
            : { data: [], error: null };
        }
      }
      const hit = rowsMatching();
      hit.forEach((r) => Object.assign(r, patch));
      return {
        data: selected ? hit.map((r) => ({ id: r.id })) : null,
        error: null,
      };
    }
    return { data: null, error: null };
  };
  let selected = false;
  const b: Record<string, unknown> = {
    insert: (p: Record<string, unknown>) => ((op = "insert"), (patch = p), b),
    update: (p: Record<string, unknown>) => ((op = "update"), (patch = p), b),
    eq: (k: string, v: unknown) => (filters.push([k, v]), b),
    select: () => ((selected = true), b),
    single: () => Promise.resolve(finish(selected, true)),
    then: (res: (v: unknown) => void, rej: (e: unknown) => void) =>
      Promise.resolve(finish(selected, false)).then(res, rej),
  };
  return b;
}

const rpc = vi.fn(
  async (name: string, args: { p_user_id: string; p_minutes: number }) => {
    if (name !== "expire_unresolved_mpesa_pushes")
      return { data: null, error: null };
    let n = 0;
    for (const r of payments) {
      if (
        r.status === "pending" &&
        ["initiating", "ambiguous"].includes(r.push_state) &&
        r.ageMinutes >= args.p_minutes &&
        (args.p_user_id === null || r.user_id === args.p_user_id)
      ) {
        r.status = "failed";
        n++;
      }
    }
    return { data: n, error: null };
  },
);

vi.mock("@/lib/admin/db", () => ({
  adminDb: () => ({
    rpc,
    from: (table: string) => {
      if (table === "mpesa_payments") return paymentsBuilder();
      const b: Record<string, unknown> = {
        select: () => b,
        eq: () => b,
        single: () =>
          Promise.resolve({
            data: table === "subscriptions" ? { id: "sub-1" } : PLAN,
            error: null,
          }),
      };
      return b;
    },
  }),
}));

import { POST } from "@/app/api/subscription/initiate/route";
import { StkPushError } from "@/lib/mpesa";

const ACCEPTED = {
  checkoutRequestId: "ws_CO_REAL",
  merchantRequestId: "mr_REAL",
  responseCode: "0",
  customerMessage: "Success. Request accepted for processing",
};

const post = (body: unknown = { phone: "0700000001" }) =>
  POST(
    new NextRequest("https://app.example.com/api/subscription/initiate", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  );

beforeEach(() => {
  currentUser = { id: USER };
  payments = [];
  idCounter = 0;
  insertError = null;
  failIdUpdates = 0;
  idUpdateMode = "error";
  idUpdateAttempts = 0;
  enforceRateLimit.mockReset().mockResolvedValue(null);
  logEvent.mockClear();
  initiateStkPush.mockReset().mockResolvedValue(ACCEPTED);
  rpc.mockClear();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("a normal push", () => {
  it("writes the payment as 'initiating' BEFORE the push, then stores Daraja's ids and marks it accepted", async () => {
    let atPush: Pay[] = [];
    initiateStkPush.mockImplementation(async () => {
      atPush = payments.map((p) => ({ ...p }));
      return ACCEPTED;
    });
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      checkoutRequestId: "ws_CO_REAL",
      message: "Success. Request accepted for processing",
    });
    expect(atPush).toHaveLength(1);
    expect(atPush[0]).toMatchObject({
      status: "pending",
      push_state: "initiating",
    });
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({
      status: "pending",
      push_state: "accepted",
      checkout_request_id: "ws_CO_REAL",
      merchant_request_id: "mr_REAL",
      amount_kes: 1000,
      phone_number: "254700000001",
      target_plan_name: "pro",
    });
  });

  it("annual billing stores the discounted yearly amount", async () => {
    await post({ phone: "0700000001", billingCycle: "annual" });
    expect(payments[0].amount_kes).toBe(9600);
    expect(payments[0].billing_cycle).toBe("annual");
  });

  it("expires this user's stale unresolved pushes first", async () => {
    await post();
    expect(rpc).toHaveBeenCalledWith("expire_unresolved_mpesa_pushes", {
      p_user_id: USER,
      p_minutes: 15,
    });
  });
});

describe("a timeout or lost response (ambiguous)", () => {
  it.each([
    [
      "a timeout",
      new StkPushError("M-Pesa did not answer in time", "ambiguous"),
    ],
    ["an unreadable 200", new StkPushError("unreadable", "ambiguous")],
    ["an unexpected non-Stk error", new Error("socket hang up")],
  ])(
    "%s does NOT mark the payment failed: it stays pending and flagged ambiguous",
    async (_n, err) => {
      initiateStkPush.mockRejectedValue(err);
      const res = await post();
      expect(res.status).toBe(202);
      const json = await res.json();
      expect(json.code).toBe("request_unconfirmed");
      expect(json.message).toMatch(/approve it/i);
      expect(payments).toHaveLength(1);
      expect(payments[0]).toMatchObject({
        status: "pending",
        push_state: "ambiguous",
      });
      expect(logEvent).toHaveBeenCalledWith(
        expect.objectContaining({ level: "warning" }),
      );
    },
  );

  it("the response never exposes internal details", async () => {
    initiateStkPush.mockRejectedValue(
      new Error("connect ECONNREFUSED 10.0.0.5:5432 secret=abc"),
    );
    const text = await (await post()).text();
    expect(text).not.toMatch(/ECONNREFUSED|10\.0\.0\.5|secret/);
  });
});

describe("a refusal (rejected)", () => {
  it("a push Daraja refused is failed/rejected and the user may retry immediately", async () => {
    initiateStkPush.mockRejectedValueOnce(
      new StkPushError("STK push error: 400", "rejected"),
    );
    const res = await post();
    expect(res.status).toBe(502);
    expect(payments[0]).toMatchObject({
      status: "failed",
      push_state: "rejected",
    });

    const retry = await post();
    expect(retry.status).toBe(200);
    expect(initiateStkPush).toHaveBeenCalledTimes(2);
  });

  it("a non-zero ResponseCode is a refusal too", async () => {
    initiateStkPush.mockResolvedValue({ ...ACCEPTED, responseCode: "1" });
    const res = await post();
    expect(res.status).toBe(502);
    expect(payments[0]).toMatchObject({
      status: "failed",
      push_state: "rejected",
    });
  });
});

describe("a failed checkout-id update", () => {
  it("is retried: two failures then success still ends accepted with the real id", async () => {
    failIdUpdates = 2;
    const res = await post();
    expect(res.status).toBe(200);
    expect(idUpdateAttempts).toBe(3);
    expect(payments[0]).toMatchObject({
      push_state: "accepted",
      checkout_request_id: "ws_CO_REAL",
    });
    expect(logEvent).not.toHaveBeenCalled();
  });

  it.each(["error", "zero"] as const)(
    "if it keeps failing (%s) the customer's live prompt is not disturbed, the row stays 'initiating' (matched later by amount+phone) and an admin is told",
    async (mode) => {
      failIdUpdates = 99;
      idUpdateMode = mode;
      const res = await post();
      expect(res.status).toBe(200);
      expect((await res.json()).checkoutRequestId).toBe("ws_CO_REAL");
      expect(idUpdateAttempts).toBe(3);
      expect(payments[0]).toMatchObject({
        status: "pending",
        push_state: "initiating",
      });
      const entry = logEvent.mock.calls[0][0];
      expect(entry.level).toBe("error");
      expect(entry.message).toMatch(/RECONCILE REQUIRED/);
      expect(entry.details).toMatchObject({
        checkoutRequestId: "ws_CO_REAL",
        paymentId: "pay-1",
      });
      expect(JSON.stringify(entry)).not.toContain("254700000001");
    },
  );
});

describe("retries never send a second STK push", () => {
  it("while an earlier push is unresolved, a retry is refused with 409 and Daraja is NOT called again", async () => {
    initiateStkPush.mockRejectedValueOnce(
      new StkPushError("timeout", "ambiguous"),
    );
    expect((await post()).status).toBe(202);
    expect(initiateStkPush).toHaveBeenCalledTimes(1);

    const retry = await post();
    expect(retry.status).toBe(409);
    expect((await retry.json()).code).toBe("payment_in_progress");
    expect(initiateStkPush).toHaveBeenCalledTimes(1);
    expect(payments).toHaveLength(1);
  });

  it("a double click: exactly ONE push is sent, the other request gets 409", async () => {
    let release!: () => void;
    initiateStkPush.mockImplementation(
      () => new Promise((resolve) => (release = () => resolve(ACCEPTED))),
    );
    const first = post();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    const second = await post();
    expect(second.status).toBe(409);
    release();
    expect((await first).status).toBe(200);
    expect(initiateStkPush).toHaveBeenCalledTimes(1);
    expect(payments).toHaveLength(1);
  });

  it("once the unresolved push is older than 15 minutes it is expired and a retry is allowed", async () => {
    initiateStkPush.mockRejectedValueOnce(
      new StkPushError("timeout", "ambiguous"),
    );
    await post();
    payments[0].ageMinutes = 20; // time passes with no callback
    const retry = await post();
    expect(retry.status).toBe(200);
    expect(initiateStkPush).toHaveBeenCalledTimes(2);
    expect(payments[0].status).toBe("failed"); // expired, locally (no result_code)
    expect(payments[1]).toMatchObject({ push_state: "accepted" });
  });

  it("an accepted payment awaiting the customer does not block (one unresolved push, not one payment)", async () => {
    expect((await post()).status).toBe(200);
    expect((await post()).status).toBe(200);
    expect(initiateStkPush).toHaveBeenCalledTimes(2);
  });

  it("a stuck 'initiating' row from a crashed request is expired the same way", async () => {
    payments.push({
      id: "crashed",
      user_id: USER,
      checkout_request_id: "ph",
      status: "pending",
      push_state: "initiating",
      amount_kes: 1000,
      phone_number: "254700000001",
      target_plan_name: "pro",
      billing_cycle: "monthly",
      ageMinutes: 40,
    });
    expect((await post()).status).toBe(200);
    expect(payments.find((p) => p.id === "crashed")?.status).toBe("failed");
  });

  it("another user's unresolved push never blocks this user", async () => {
    payments.push({
      id: "other",
      user_id: "someone-else",
      checkout_request_id: "ph",
      status: "pending",
      push_state: "ambiguous",
      amount_kes: 1000,
      phone_number: "254700000009",
      target_plan_name: "pro",
      billing_cycle: "monthly",
      ageMinutes: 1,
    });
    expect((await post()).status).toBe(200);
  });
});

describe("other behaviour", () => {
  it("a failed payment record insert aborts BEFORE any push", async () => {
    insertError = { code: "XX000", message: "db down" };
    const res = await post();
    expect(res.status).toBe(500);
    expect(initiateStkPush).not.toHaveBeenCalled();
  });

  it("unauthenticated, rate-limited and invalid requests never reach Daraja", async () => {
    currentUser = null;
    expect((await post()).status).toBe(401);
    currentUser = { id: USER };
    enforceRateLimit.mockResolvedValue(new Response("slow", { status: 429 }));
    expect((await post()).status).toBe(429);
    enforceRateLimit.mockResolvedValue(null);
    expect((await post({ phone: "12345" })).status).toBe(400);
    expect((await post({})).status).toBe(400);
    expect(initiateStkPush).not.toHaveBeenCalled();
    expect(payments).toHaveLength(0);
  });
});
