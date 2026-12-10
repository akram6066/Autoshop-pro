/**
 * M-Pesa callback, application layer: parsing, Daraja verification, the
 * confirmation wrapper and the route. The money rules (amount, phone, receipt, atomic activation) live
 * in the database function and are tested against PostgreSQL in
 * tests/db/mpesaPaymentConfirmation.db.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const rpc = vi.fn();
const from = vi.fn(() => {
  throw new Error("the callback route must not write tables directly");
});
vi.mock("@/lib/admin/db", () => ({ adminDb: () => ({ rpc, from }) }));
const logEvent = vi.fn().mockResolvedValue(undefined);
vi.mock("@/lib/admin/logger", () => ({
  logEvent: (...a: unknown[]) => logEvent(...a),
}));
const queryStkStatus = vi.fn();
vi.mock("@/lib/mpesa/query", () => ({
  queryStkStatus: (...a: unknown[]) => queryStkStatus(...a),
}));

import { isValidCallbackToken, parseStkCallback } from "@/lib/mpesa/callback";
import {
  settleMpesaPaymentByQuery,
  verifyAndConfirmMpesaPayment,
} from "@/lib/mpesa/confirm";
import type { StkQueryResult } from "@/lib/mpesa/query";
import { POST } from "@/app/api/mpesa/callback/[token]/route";

const SECRET = "cb-secret-0123456789abcdef0123456789abcdef";

const successBody = (over: Record<string, unknown> = {}) => ({
  Body: {
    stkCallback: {
      MerchantRequestID: "29115-34620561-1",
      CheckoutRequestID: "ws_CO_191220191020363925",
      ResultCode: 0,
      ResultDesc: "The service request is processed successfully.",
      CallbackMetadata: {
        Item: [
          { Name: "Amount", Value: 1000 },
          { Name: "MpesaReceiptNumber", Value: "NLJ7RT61SV" },
          { Name: "TransactionDate", Value: 20191219102115 },
          { Name: "PhoneNumber", Value: 254708374149 },
        ],
      },
      ...over,
    },
  },
});
const failureBody = {
  Body: {
    stkCallback: {
      CheckoutRequestID: "ws_CO_FAIL",
      ResultCode: 1032,
      ResultDesc: "Request cancelled by user",
    },
  },
};

describe("parseStkCallback", () => {
  it("extracts a success callback", () => {
    const r = parseStkCallback(successBody());
    expect(r).toEqual({
      ok: true,
      data: {
        checkoutRequestId: "ws_CO_191220191020363925",
        resultCode: 0,
        resultDesc: "The service request is processed successfully.",
        receipt: "NLJ7RT61SV",
        amount: 1000,
        phone: "254708374149",
      },
    });
  });

  it("extracts a failure callback with no metadata", () => {
    const r = parseStkCallback(failureBody);
    expect(r).toMatchObject({
      ok: true,
      data: {
        resultCode: 1032,
        receipt: null,
        amount: null,
        phone: null,
      },
    });
  });

  it("accepts numbers sent as strings, and keeps a missing field null (never invents one)", () => {
    const r = parseStkCallback(
      successBody({
        ResultCode: "0",
        CallbackMetadata: {
          Item: [
            { Name: "Amount", Value: "1000.00" },
            { Name: "MpesaReceiptNumber", Value: "  ABC123  " },
          ],
        },
      }),
    );
    expect(r).toMatchObject({
      ok: true,
      data: { resultCode: 0, amount: 1000, receipt: "ABC123", phone: null },
    });
  });

  it.each([
    ["null", null],
    ["a string", "hello"],
    ["an empty object", {}],
    ["no Body", { stkCallback: {} }],
    ["no CheckoutRequestID", { Body: { stkCallback: { ResultCode: 0 } } }],
    ["an empty CheckoutRequestID", successBody({ CheckoutRequestID: "" })],
    ["a non-numeric ResultCode", successBody({ ResultCode: "abc" })],
    ["a fractional ResultCode", successBody({ ResultCode: 0.5 })],
    [
      "an oversized CheckoutRequestID",
      successBody({ CheckoutRequestID: "x".repeat(101) }),
    ],
    ["a non-numeric amount is parsed as missing, not as zero", null],
  ])("rejects %s", (_n, body) => {
    if (body === null && _n.startsWith("a non-numeric amount")) {
      const r = parseStkCallback(
        successBody({
          CallbackMetadata: { Item: [{ Name: "Amount", Value: "lots" }] },
        }),
      );
      expect(r).toMatchObject({ ok: true, data: { amount: null } });
      return;
    }
    expect(parseStkCallback(body)).toEqual({ ok: false, reason: "malformed" });
  });
});

describe("isValidCallbackToken", () => {
  it("accepts only the exact secret", () => {
    expect(isValidCallbackToken(SECRET, SECRET)).toBe(true);
    expect(isValidCallbackToken(SECRET + "x", SECRET)).toBe(false);
    expect(isValidCallbackToken(SECRET.slice(0, -1), SECRET)).toBe(false);
    expect(isValidCallbackToken("", SECRET)).toBe(false);
  });
  it("never accepts anything when the secret is not configured", () => {
    expect(isValidCallbackToken("", undefined)).toBe(false);
    expect(isValidCallbackToken("anything", "")).toBe(false);
  });
  it("does not throw on very long input", () => {
    expect(() =>
      isValidCallbackToken("x".repeat(100_000), SECRET),
    ).not.toThrow();
  });
});

// ─── verifyAndConfirmMpesaPayment ────────────────────────────────────────────

const parsedOk = (over: Record<string, unknown> = {}) => {
  const r = parseStkCallback(successBody(over));
  if (!r.ok) throw new Error("fixture");
  return r.data;
};
const db = () => ({ rpc }) as never;
const noSleep = vi.fn().mockResolvedValue(undefined);

type Proof = StkQueryResult;
const SUCCESS: Proof = {
  kind: "success",
  merchantRequestId: "mr-1",
  resultDesc: "The service request is processed successfully.",
};
const CANCELLED: Proof = {
  kind: "failed",
  resultCode: 1032,
  resultDesc: "Request cancelled by user",
};

/** rpc fake: locate answers with `state`, confirm answers with `outcome`. */
function rpcScript(opts: {
  state?: string | string[];
  outcome?: string;
  confirmError?: boolean;
  locateError?: boolean;
}) {
  const states = Array.isArray(opts.state) ? [...opts.state] : null;
  rpc.mockImplementation(async (name: string) => {
    if (name === "locate_mpesa_payment") {
      if (opts.locateError)
        return { data: null, error: { message: "db down" } };
      const s = states
        ? states.length > 1
          ? states.shift()
          : states[0]
        : (opts.state ?? "verify");
      return { data: { state: s }, error: null };
    }
    if (opts.confirmError) return { data: null, error: { message: "db down" } };
    return {
      data: {
        outcome: opts.outcome ?? "activated",
        payment_id: "p1",
        user_id: "u1",
      },
      error: null,
    };
  });
}
const confirmCalls = () =>
  rpc.mock.calls.filter((c) => c[0] === "confirm_mpesa_payment");
const locateCalls = () =>
  rpc.mock.calls.filter((c) => c[0] === "locate_mpesa_payment");

beforeEach(() => {
  rpc.mockReset();
  noSleep.mockClear();
  logEvent.mockClear();
});

describe("verifyAndConfirmMpesaPayment (H1)", () => {
  it("asks Daraja, then confirms with Daraja's VERIFIED result and the callback data", async () => {
    rpcScript({});
    const query = vi.fn().mockResolvedValue(SUCCESS);
    const r = await verifyAndConfirmMpesaPayment(db(), parsedOk(), {
      query,
      sleep: noSleep,
    });
    expect(r).toEqual({
      ok: true,
      detail: { outcome: "activated", paymentId: "p1", userId: "u1" },
    });
    expect(query).toHaveBeenCalledWith("ws_CO_191220191020363925");
    expect(confirmCalls()).toHaveLength(1);
    expect(confirmCalls()[0][1]).toEqual({
      p_checkout_request_id: "ws_CO_191220191020363925",
      p_verified_result_code: 0,
      p_verified_merchant_request_id: "mr-1",
      p_result_desc: "The service request is processed successfully.",
      p_receipt: "NLJ7RT61SV",
      p_amount: 1000,
      p_phone: "254708374149",
    });
  });

  it("the VERIFIED code comes from Daraja, never from the callback", async () => {
    rpcScript({ outcome: "failed_recorded" });
    // the callback claims success (ResultCode 0); Daraja says the customer cancelled
    const query = vi.fn().mockResolvedValue(CANCELLED);
    const r = await verifyAndConfirmMpesaPayment(db(), parsedOk(), {
      query,
      sleep: noSleep,
    });
    expect(confirmCalls()[0][1]).toMatchObject({
      p_verified_result_code: 1032,
      p_verified_merchant_request_id: null,
    });
    expect(r).toMatchObject({
      ok: true,
      detail: { outcome: "failed_recorded", contradiction: true },
    });
  });

  it("a callback that claims failure while Daraja says success is flagged as a contradiction", async () => {
    rpcScript({});
    const query = vi.fn().mockResolvedValue(SUCCESS);
    const failure = parseStkCallback(failureBody);
    if (!failure.ok) throw new Error("fixture");
    const r = await verifyAndConfirmMpesaPayment(db(), failure.data, {
      query,
      sleep: noSleep,
    });
    expect(r).toMatchObject({
      ok: true,
      detail: { outcome: "activated", contradiction: true },
    });
  });

  it("an agreeing callback is not a contradiction", async () => {
    rpcScript({});
    const r = await verifyAndConfirmMpesaPayment(db(), parsedOk(), {
      query: vi.fn().mockResolvedValue(SUCCESS),
      sleep: noSleep,
    });
    expect(r).toMatchObject({ ok: true });
    expect(
      (r as { detail: { contradiction?: boolean } }).detail.contradiction,
    ).toBeUndefined();
  });

  it("when Daraja cannot answer, NOTHING is confirmed", async () => {
    rpcScript({});
    for (const reason of [
      "timeout",
      "auth_failed",
      "http_error",
      "bad_response",
      "id_mismatch",
      "not_configured",
    ] as const) {
      rpc.mockClear();
      rpcScript({});
      const r = await verifyAndConfirmMpesaPayment(db(), parsedOk(), {
        query: vi.fn().mockResolvedValue({ kind: "unavailable", reason }),
        sleep: noSleep,
      });
      expect(r).toEqual({
        ok: true,
        detail: { outcome: "verification_unavailable", reason },
      });
      expect(confirmCalls()).toHaveLength(0);
    }
  });

  it("a still-processing payment is asked again once, then left for reconciliation", async () => {
    rpcScript({});
    const query = vi.fn().mockResolvedValue({ kind: "pending" });
    const r = await verifyAndConfirmMpesaPayment(db(), parsedOk(), {
      query,
      sleep: noSleep,
    });
    expect(r).toEqual({
      ok: true,
      detail: { outcome: "verification_pending" },
    });
    expect(query).toHaveBeenCalledTimes(2);
    expect(noSleep).toHaveBeenCalledWith(2000);
    expect(confirmCalls()).toHaveLength(0);
  });

  it("pending that turns into success is confirmed", async () => {
    rpcScript({});
    const query = vi
      .fn()
      .mockResolvedValueOnce({ kind: "pending" })
      .mockResolvedValueOnce(SUCCESS);
    const r = await verifyAndConfirmMpesaPayment(db(), parsedOk(), {
      query,
      sleep: noSleep,
    });
    expect(r).toMatchObject({ ok: true, detail: { outcome: "activated" } });
  });

  it("an already-settled payment is acknowledged WITHOUT calling Daraja", async () => {
    rpcScript({ state: "final" });
    const query = vi.fn();
    const r = await verifyAndConfirmMpesaPayment(db(), parsedOk(), {
      query,
      sleep: noSleep,
    });
    expect(r).toEqual({ ok: true, detail: { outcome: "already_processed" } });
    expect(query).not.toHaveBeenCalled();
    expect(confirmCalls()).toHaveLength(0);
  });

  it("an id that matches nothing is not worth asking Daraja about (no query spam)", async () => {
    rpcScript({ state: "unknown" });
    const query = vi.fn();
    const r = await verifyAndConfirmMpesaPayment(db(), parsedOk(), {
      query,
      sleep: noSleep,
    });
    expect(r).toEqual({ ok: true, detail: { outcome: "unknown_payment" } });
    expect(query).not.toHaveBeenCalled();
  });

  it("CALLBACK BEFORE ID PERSISTENCE: waits for the row to appear, then verifies and confirms", async () => {
    rpcScript({ state: ["unknown", "unknown", "verify"] });
    const query = vi.fn().mockResolvedValue(SUCCESS);
    const r = await verifyAndConfirmMpesaPayment(db(), parsedOk(), {
      query,
      sleep: noSleep,
    });
    expect(r).toMatchObject({ ok: true, detail: { outcome: "activated" } });
    expect(locateCalls()).toHaveLength(3);
    expect(noSleep).toHaveBeenCalledWith(1000);
  });

  it("an unresolved push that matches by amount and phone ('candidates') is verified and handed to the database to match", async () => {
    rpcScript({ state: "candidates" });
    const query = vi.fn().mockResolvedValue(SUCCESS);
    const r = await verifyAndConfirmMpesaPayment(db(), parsedOk(), {
      query,
      sleep: noSleep,
    });
    expect(r).toMatchObject({ ok: true, detail: { outcome: "activated" } });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("locate is given the callback's amount and phone so the database can look for a candidate", async () => {
    rpcScript({});
    await verifyAndConfirmMpesaPayment(db(), parsedOk(), {
      query: vi.fn().mockResolvedValue(SUCCESS),
      sleep: noSleep,
    });
    expect(locateCalls()[0][1]).toEqual({
      p_checkout_request_id: "ws_CO_191220191020363925",
      p_amount: 1000,
      p_phone: "254708374149",
    });
  });

  it("a transient database error is retried (every call here is idempotent) and then reported", async () => {
    rpcScript({ confirmError: true });
    const query = vi.fn().mockResolvedValue(SUCCESS);
    const r = await verifyAndConfirmMpesaPayment(db(), parsedOk(), {
      query,
      sleep: noSleep,
    });
    expect(r).toEqual({ ok: false, reason: "rpc_failed" });
    expect(confirmCalls()).toHaveLength(3);
    rpcScript({ locateError: true });
    expect(
      await verifyAndConfirmMpesaPayment(db(), parsedOk(), {
        query,
        sleep: noSleep,
      }),
    ).toEqual({ ok: false, reason: "rpc_failed" });
  });

  it.each([
    "unknown_payment",
    "unverified",
    "invalid_callback",
    "amount_mismatch",
    "phone_mismatch",
    "merchant_mismatch",
    "duplicate_receipt",
    "subscription_mismatch",
    "plan_not_found",
    "conflicting_result",
    "ambiguous_candidates",
    "activated",
    "failed_recorded",
    "already_processed",
  ])("passes the database outcome %s through unchanged", async (outcome) => {
    rpcScript({ outcome });
    const r = await verifyAndConfirmMpesaPayment(db(), parsedOk(), {
      query: vi.fn().mockResolvedValue(SUCCESS),
      sleep: noSleep,
    });
    expect(r).toMatchObject({ ok: true, detail: { outcome } });
  });

  it.each([
    ["an unknown outcome", { outcome: "totally_new" }],
    ["no outcome", {}],
    ["no data", null],
  ])(
    "treats %s from the database as unexpected, never as success",
    async (_n, data) => {
      rpc.mockImplementation(async (name: string) =>
        name === "locate_mpesa_payment"
          ? { data: { state: "verify" }, error: null }
          : { data, error: null },
      );
      const r = await verifyAndConfirmMpesaPayment(db(), parsedOk(), {
        query: vi.fn().mockResolvedValue(SUCCESS),
        sleep: noSleep,
      });
      expect(r).toEqual({ ok: false, reason: "unexpected_response" });
    },
  );

  it("an unexpected locate state is not acted on", async () => {
    rpcScript({ state: "weird" });
    const query = vi.fn();
    const r = await verifyAndConfirmMpesaPayment(db(), parsedOk(), {
      query,
      sleep: noSleep,
    });
    expect(r).toEqual({ ok: false, reason: "unexpected_response" });
    expect(query).not.toHaveBeenCalled();
  });
});

describe("settleMpesaPaymentByQuery (reconciliation, no callback)", () => {
  it("confirms on Daraja's word alone and passes NO callback data", async () => {
    rpcScript({});
    const r = await settleMpesaPaymentByQuery(db(), "ws_X", {
      query: vi.fn().mockResolvedValue(SUCCESS),
      sleep: noSleep,
    });
    expect(r).toMatchObject({ ok: true, detail: { outcome: "activated" } });
    expect(confirmCalls()[0][1]).toMatchObject({
      p_checkout_request_id: "ws_X",
      p_verified_result_code: 0,
      p_receipt: null,
      p_amount: null,
      p_phone: null,
    });
  });

  it.each([
    [{ kind: "pending" } as Proof, "verification_pending"],
    [
      { kind: "unavailable", reason: "timeout" } as Proof,
      "verification_unavailable",
    ],
  ])("%j leaves the payment unchanged", async (proof, outcome) => {
    rpcScript({});
    const r = await settleMpesaPaymentByQuery(db(), "ws_X", {
      query: vi.fn().mockResolvedValue(proof),
      sleep: noSleep,
    });
    expect(r).toMatchObject({ ok: true, detail: { outcome } });
    expect(confirmCalls()).toHaveLength(0);
  });

  it("records a verified failure", async () => {
    rpcScript({ outcome: "failed_recorded" });
    const r = await settleMpesaPaymentByQuery(db(), "ws_X", {
      query: vi.fn().mockResolvedValue(CANCELLED),
      sleep: noSleep,
    });
    expect(r).toMatchObject({
      ok: true,
      detail: { outcome: "failed_recorded" },
    });
    expect(confirmCalls()[0][1]).toMatchObject({
      p_verified_result_code: 1032,
    });
  });
});

// ─── the route ───────────────────────────────────────────────────────────────

const call = (token: string, body: unknown, raw?: string) =>
  POST(
    new NextRequest(`https://app.example.com/api/mpesa/callback/${token}`, {
      method: "POST",
      body: raw ?? JSON.stringify(body),
    }),
    { params: Promise.resolve({ token }) },
  );

let logSpies: Array<ReturnType<typeof vi.spyOn>>;
beforeEach(() => {
  process.env.MPESA_CALLBACK_SECRET = SECRET;
  from.mockClear();
  queryStkStatus.mockReset().mockResolvedValue(SUCCESS);
  logSpies = (["log", "warn", "error", "info"] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation(() => {}),
  );
});
afterEach(() => {
  logSpies.forEach((s) => s.mockRestore());
  vi.useRealTimers();
});

const everythingLogged = () =>
  JSON.stringify([
    ...logSpies.flatMap((s) => s.mock.calls),
    ...logEvent.mock.calls,
  ]);

describe("POST /api/mpesa/callback/[token]", () => {
  it("404 for a wrong token, before any parsing, Daraja call or database work", async () => {
    rpcScript({});
    for (const token of ["wrong", "", SECRET + "x", SECRET.slice(0, -2)]) {
      expect((await call(token, successBody())).status).toBe(404);
    }
    expect(rpc).not.toHaveBeenCalled();
    expect(queryStkStatus).not.toHaveBeenCalled();
  });

  it("404 when the secret is not configured", async () => {
    delete process.env.MPESA_CALLBACK_SECRET;
    expect((await call("", successBody())).status).toBe(404);
    expect((await call("undefined", successBody())).status).toBe(404);
    expect(queryStkStatus).not.toHaveBeenCalled();
  });

  it("a callback is VERIFIED with Daraja before the database is asked to activate", async () => {
    rpcScript({});
    const res = await call(SECRET, successBody());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ResultCode: 0, ResultDesc: "Accepted" });
    expect(queryStkStatus).toHaveBeenCalledTimes(1);
    expect(queryStkStatus.mock.invocationCallOrder[0]).toBeLessThan(
      rpc.mock.calls.findIndex((c) => c[0] === "confirm_mpesa_payment") >= 0
        ? rpc.mock.invocationCallOrder[
            rpc.mock.calls.findIndex((c) => c[0] === "confirm_mpesa_payment")
          ]
        : Infinity,
    );
    expect(confirmCalls()).toHaveLength(1);
    expect(logEvent).not.toHaveBeenCalled();
  });

  it("FORGED success callback: Daraja says the payment failed -> nothing is activated and the contradiction is logged", async () => {
    rpcScript({ outcome: "failed_recorded" });
    queryStkStatus.mockResolvedValue(CANCELLED);
    const res = await call(SECRET, successBody());
    expect(res.status).toBe(200);
    expect(confirmCalls()[0][1].p_verified_result_code).toBe(1032);
    expect(logEvent.mock.calls[0][0]).toMatchObject({
      level: "warning",
      message: expect.stringMatching(/contradicted/),
    });
  });

  it("Daraja unreachable: nothing is confirmed, the callback is acknowledged, reconciliation is promised", async () => {
    rpcScript({});
    queryStkStatus.mockResolvedValue({
      kind: "unavailable",
      reason: "timeout",
    });
    const res = await call(SECRET, successBody());
    expect(res.status).toBe(200);
    expect(confirmCalls()).toHaveLength(0);
    expect(logEvent.mock.calls[0][0]).toMatchObject({
      level: "warning",
      message: expect.stringMatching(/reconciliation will retry/),
    });
  });

  it("Daraja still processing: nothing is confirmed", async () => {
    vi.useFakeTimers();
    rpcScript({});
    queryStkStatus.mockResolvedValue({ kind: "pending" });
    const pending = call(SECRET, successBody());
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await pending).status).toBe(200);
    expect(confirmCalls()).toHaveLength(0);
  });

  it("the route never reads or writes payment or subscription tables itself", async () => {
    rpcScript({});
    await call(SECRET, successBody());
    await call(SECRET, failureBody);
    expect(from).not.toHaveBeenCalled();
  });

  it("an already-settled duplicate is acknowledged quietly, with no Daraja call", async () => {
    rpcScript({ state: "final" });
    const res = await call(SECRET, successBody());
    expect(res.status).toBe(200);
    expect(queryStkStatus).not.toHaveBeenCalled();
    expect(logEvent).not.toHaveBeenCalled();
  });

  it.each([
    "amount_mismatch",
    "phone_mismatch",
    "merchant_mismatch",
    "duplicate_receipt",
    "invalid_callback",
    "subscription_mismatch",
    "plan_not_found",
    "conflicting_result",
    "ambiguous_candidates",
  ])(
    "%s is answered 200 but recorded for an administrator",
    async (outcome) => {
      rpcScript({ outcome });
      const res = await call(SECRET, successBody());
      expect(res.status).toBe(200);
      const entry = logEvent.mock.calls.at(-1)![0];
      expect(entry.level).toBe("error");
      expect(entry.message).toMatch(/RECONCILE REQUIRED/);
      expect(entry.details).toMatchObject({
        outcome,
        checkoutRequestId: "ws_CO_191220191020363925",
      });
    },
  );

  it("an unknown payment is looked for briefly, then recorded; Daraja is not queried", async () => {
    vi.useFakeTimers();
    rpcScript({ state: "unknown" });
    const pending = call(SECRET, successBody());
    await vi.advanceTimersByTimeAsync(5000);
    expect((await pending).status).toBe(200);
    expect(queryStkStatus).not.toHaveBeenCalled();
    expect(logEvent.mock.calls[0][0].details.outcome).toBe("unknown_payment");
  });

  it("a failing database is answered 200 and logged for reconciliation", async () => {
    vi.useFakeTimers();
    rpcScript({ confirmError: true });
    const pending = call(SECRET, successBody());
    await vi.advanceTimersByTimeAsync(10_000);
    const res = await pending;
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ResultCode: 0, ResultDesc: "Accepted" });
    expect(logEvent.mock.calls[0][0].message).toMatch(/RECONCILE REQUIRED/);
  });

  it("malformed bodies are acknowledged and never reach Daraja or the database", async () => {
    for (const raw of ["not json", "{}", '{"Body":{}}', "null"]) {
      expect((await call(SECRET, null, raw)).status).toBe(200);
    }
    expect(rpc).not.toHaveBeenCalled();
    expect(queryStkStatus).not.toHaveBeenCalled();
  });

  it("an unexpected exception is answered 200 and its message is never logged", async () => {
    rpc.mockImplementation(() => {
      throw new Error(`boom with ${SECRET} and 254708374149`);
    });
    const res = await call(SECRET, successBody());
    expect(res.status).toBe(200);
    expect(everythingLogged()).not.toContain(SECRET);
    expect(everythingLogged()).not.toContain("254708374149");
  });

  it("the response never reveals the decision, amount, phone or receipt", async () => {
    rpcScript({ outcome: "amount_mismatch" });
    const text = await (await call(SECRET, successBody())).text();
    for (const leak of [
      "amount_mismatch",
      "1000",
      "254708374149",
      "NLJ7RT61SV",
      "RECONCILE",
    ]) {
      expect(text).not.toContain(leak);
    }
  });

  it("the callback token and the paying phone number never appear in any log or admin event", async () => {
    for (const outcome of [
      "activated",
      "amount_mismatch",
      "phone_mismatch",
      "duplicate_receipt",
    ]) {
      rpcScript({ outcome });
      await call(SECRET, successBody());
    }
    queryStkStatus.mockResolvedValue({
      kind: "unavailable",
      reason: "timeout",
    });
    await call(SECRET, successBody());
    await call("wrong-token-attempt", successBody());
    await call(SECRET, null, "garbage");
    const logged = everythingLogged();
    expect(logged).not.toContain(SECRET);
    expect(logged).not.toContain("wrong-token-attempt");
    expect(logged).not.toContain("254708374149");
  });
});
