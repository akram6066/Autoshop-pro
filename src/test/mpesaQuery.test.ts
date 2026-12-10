/**
 * Daraja client: STK Push Query (proof of payment) and STK Push error
 * classification (rejected vs ambiguous). `fetch` is mocked; nothing here
 * talks to Safaricom, so the real request/response shapes are still to be
 * verified in the Daraja sandbox (see docs/mpesa-verification.md).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  StkPushError,
  clearDarajaTokenCache,
  initiateStkPush,
} from "@/lib/mpesa";
import { queryStkStatus } from "@/lib/mpesa/query";

const CONSUMER_SECRET = "consumer-secret-zzz";
const PASSKEY = "passkey-very-secret";
const CHECKOUT = "ws_CO_191220191020363925";

type Reply = { status: number; body: unknown } | "throw" | "badjson";
let routes: {
  token: () => Reply;
  query: () => Reply;
  push: () => Reply;
};
const calls: Array<{ url: string; init?: RequestInit }> = [];

function respond(r: Reply): Response {
  if (r === "throw") throw new Error("network down");
  return {
    ok: r !== "badjson" && r.status >= 200 && r.status < 300,
    status: r === "badjson" ? 200 : r.status,
    json: async () => {
      if (r === "badjson") throw new Error("not json");
      return r.body;
    },
  } as unknown as Response;
}

beforeEach(() => {
  calls.length = 0;
  clearDarajaTokenCache();
  process.env.MPESA_CONSUMER_KEY = "consumer-key-aaa";
  process.env.MPESA_CONSUMER_SECRET = CONSUMER_SECRET;
  process.env.MPESA_SHORTCODE = "174379";
  process.env.MPESA_PASSKEY = PASSKEY;
  process.env.MPESA_ENVIRONMENT = "sandbox";
  process.env.MPESA_CALLBACK_BASE_URL = "https://app.example.com";
  process.env.MPESA_CALLBACK_SECRET = "cb-secret";
  routes = {
    token: () => ({ status: 200, body: { access_token: "tok-1" } }),
    query: () => ({
      status: 200,
      body: {
        ResponseCode: "0",
        ResponseDescription:
          "The service request has been accepted successsfully",
        MerchantRequestID: "mr-1",
        CheckoutRequestID: CHECKOUT,
        ResultCode: "0",
        ResultDesc: "The service request is processed successfully.",
      },
    }),
    push: () => ({
      status: 200,
      body: {
        MerchantRequestID: "mr-1",
        CheckoutRequestID: CHECKOUT,
        ResponseCode: "0",
        CustomerMessage: "Success. Request accepted for processing",
      },
    }),
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.includes("/oauth/")) return respond(routes.token());
      if (url.includes("/stkpushquery/")) return respond(routes.query());
      if (url.includes("/stkpush/")) return respond(routes.push());
      throw new Error(`unexpected url ${url}`);
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const queryCalls = () => calls.filter((c) => c.url.includes("/stkpushquery/"));

describe("queryStkStatus: classification", () => {
  it("success: ResultCode 0 for this checkout id (string or number)", async () => {
    expect(await queryStkStatus(CHECKOUT)).toEqual({
      kind: "success",
      merchantRequestId: "mr-1",
      resultDesc: "The service request is processed successfully.",
    });
    routes.query = () => ({
      status: 200,
      body: { ResponseCode: "0", CheckoutRequestID: CHECKOUT, ResultCode: 0 },
    });
    expect(await queryStkStatus(CHECKOUT)).toMatchObject({
      kind: "success",
      merchantRequestId: null,
    });
  });

  it.each([
    ["1032", "Request cancelled by user"],
    ["1037", "DS timeout user cannot be reached"],
    ["2001", "The initiator information is invalid"],
    ["1", "The balance is insufficient"],
  ])("failed: final ResultCode %s", async (code, desc) => {
    routes.query = () => ({
      status: 200,
      body: {
        ResponseCode: "0",
        CheckoutRequestID: CHECKOUT,
        ResultCode: code,
        ResultDesc: desc,
      },
    });
    expect(await queryStkStatus(CHECKOUT)).toEqual({
      kind: "failed",
      resultCode: Number(code),
      resultDesc: desc,
    });
  });

  it("pending: Daraja's 'being processed' error", async () => {
    routes.query = () => ({
      status: 500,
      body: {
        requestId: "x",
        errorCode: "500.001.1001",
        errorMessage: "The transaction is being processed",
      },
    });
    expect(await queryStkStatus(CHECKOUT)).toEqual({ kind: "pending" });
  });

  it.each([
    [
      "a 500 without the processing error",
      {
        status: 500,
        body: { errorCode: "500.003.02", errorMessage: "System busy" },
      },
      "http_error",
    ],
    ["a 500 with an HTML body", { status: 500, body: null }, "http_error"],
    ["a 503", { status: 503, body: {} }, "http_error"],
    ["a 404", { status: 404, body: {} }, "http_error"],
    [
      "a different errorCode that mentions processing",
      {
        status: 500,
        body: { errorCode: "500.001.9999", errorMessage: "being processed" },
      },
      "http_error",
    ],
  ])("unavailable: %s", async (_n, reply, reason) => {
    routes.query = () => reply as Reply;
    expect(await queryStkStatus(CHECKOUT)).toEqual({
      kind: "unavailable",
      reason,
    });
  });

  it.each([
    ["not JSON", "badjson"],
    ["a JSON string", { status: 200, body: "ok" }],
    ["null", { status: 200, body: null }],
    [
      "ResponseCode not 0",
      {
        status: 200,
        body: {
          ResponseCode: "1",
          ResultCode: "0",
          CheckoutRequestID: CHECKOUT,
        },
      },
    ],
    [
      "no ResponseCode",
      { status: 200, body: { ResultCode: "0", CheckoutRequestID: CHECKOUT } },
    ],
    [
      "a missing ResultCode",
      { status: 200, body: { ResponseCode: "0", CheckoutRequestID: CHECKOUT } },
    ],
    [
      "a non-numeric ResultCode",
      {
        status: 200,
        body: {
          ResponseCode: "0",
          CheckoutRequestID: CHECKOUT,
          ResultCode: "abc",
        },
      },
    ],
    [
      "a fractional ResultCode",
      {
        status: 200,
        body: {
          ResponseCode: "0",
          CheckoutRequestID: CHECKOUT,
          ResultCode: 0.5,
        },
      },
    ],
    [
      "an empty ResultCode",
      {
        status: 200,
        body: {
          ResponseCode: "0",
          CheckoutRequestID: CHECKOUT,
          ResultCode: "",
        },
      },
    ],
  ])("a malformed answer (%s) is NEVER success", async (_n, reply) => {
    routes.query = () => reply as Reply;
    const r = await queryStkStatus(CHECKOUT);
    expect(r.kind).toBe("unavailable");
  });

  it("an answer about a DIFFERENT checkout id is never trusted", async () => {
    routes.query = () => ({
      status: 200,
      body: {
        ResponseCode: "0",
        CheckoutRequestID: "ws_CO_SOMEONE_ELSE",
        ResultCode: "0",
      },
    });
    expect(await queryStkStatus(CHECKOUT)).toEqual({
      kind: "unavailable",
      reason: "id_mismatch",
    });
  });

  it("a timeout or network failure is unavailable, not failed", async () => {
    routes.query = () => "throw";
    expect(await queryStkStatus(CHECKOUT)).toEqual({
      kind: "unavailable",
      reason: "timeout",
    });
  });

  it("a failing token request is unavailable and no query is sent", async () => {
    routes.token = () => ({ status: 401, body: {} });
    expect(await queryStkStatus(CHECKOUT)).toEqual({
      kind: "unavailable",
      reason: "auth_failed",
    });
    expect(queryCalls()).toHaveLength(0);
  });

  it("a stale cached token (401) is refreshed once and the query retried", async () => {
    let n = 0;
    routes.query = () => {
      n++;
      return n === 1
        ? { status: 401, body: {} }
        : {
            status: 200,
            body: {
              ResponseCode: "0",
              CheckoutRequestID: CHECKOUT,
              ResultCode: "0",
            },
          };
    };
    expect((await queryStkStatus(CHECKOUT)).kind).toBe("success");
    expect(queryCalls()).toHaveLength(2);
    expect(calls.filter((c) => c.url.includes("/oauth/"))).toHaveLength(2);
  });

  it("a persistent 401 gives up as auth_failed (no loop)", async () => {
    routes.query = () => ({ status: 401, body: {} });
    expect(await queryStkStatus(CHECKOUT)).toEqual({
      kind: "unavailable",
      reason: "auth_failed",
    });
    expect(queryCalls()).toHaveLength(2);
  });

  it.each(["MPESA_SHORTCODE", "MPESA_PASSKEY"])(
    "missing %s: unavailable without any network call",
    async (name) => {
      delete process.env[name];
      expect(await queryStkStatus(CHECKOUT)).toEqual({
        kind: "unavailable",
        reason: "not_configured",
      });
      expect(calls).toHaveLength(0);
    },
  );
});

describe("queryStkStatus: the request", () => {
  it("asks the sandbox by default, with a timeout, the bearer token and the checkout id", async () => {
    await queryStkStatus(CHECKOUT);
    const q = queryCalls()[0];
    expect(q.url).toBe(
      "https://sandbox.safaricom.co.ke/mpesa/stkpushquery/v1/query",
    );
    expect(q.init?.method).toBe("POST");
    expect(q.init?.signal).toBeDefined();
    const headers = q.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer tok-1");
    const body = JSON.parse(String(q.init?.body));
    expect(body.CheckoutRequestID).toBe(CHECKOUT);
    expect(body.BusinessShortCode).toBe("174379");
    expect(Buffer.from(body.Password, "base64").toString()).toBe(
      `174379${PASSKEY}${body.Timestamp}`,
    );
    expect(body.Timestamp).toMatch(/^\d{14}$/);
  });

  it("uses the live API only when MPESA_ENVIRONMENT is exactly 'production'", async () => {
    process.env.MPESA_ENVIRONMENT = "production";
    await queryStkStatus(CHECKOUT);
    expect(queryCalls()[0].url).toBe(
      "https://api.safaricom.co.ke/mpesa/stkpushquery/v1/query",
    );
    calls.length = 0;
    clearDarajaTokenCache();
    for (const v of ["Production", "prod", "live", "", "staging"]) {
      process.env.MPESA_ENVIRONMENT = v;
      clearDarajaTokenCache();
      await queryStkStatus(CHECKOUT);
    }
    expect(
      queryCalls().every((c) => c.url.startsWith("https://sandbox.")),
    ).toBe(true);
  });

  it("never returns or logs credentials", async () => {
    const spies = (["log", "warn", "error", "info"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    );
    const outputs: unknown[] = [];
    for (const reply of [
      {
        status: 200,
        body: {
          ResponseCode: "0",
          CheckoutRequestID: CHECKOUT,
          ResultCode: "0",
        },
      },
      { status: 500, body: { errorMessage: "boom" } },
      "throw",
    ] as Reply[]) {
      routes.query = () => reply;
      outputs.push(await queryStkStatus(CHECKOUT));
    }
    routes.token = () => ({ status: 401, body: {} });
    clearDarajaTokenCache();
    outputs.push(await queryStkStatus(CHECKOUT));
    const everything = JSON.stringify([
      outputs,
      ...spies.map((s) => s.mock.calls),
    ]);
    for (const secret of [
      CONSUMER_SECRET,
      PASSKEY,
      "consumer-key-aaa",
      "tok-1",
    ]) {
      expect(everything).not.toContain(secret);
    }
    spies.forEach((s) => s.mockRestore());
  });
});

describe("initiateStkPush: rejected vs ambiguous", () => {
  const push = () =>
    initiateStkPush({
      phone: "254700000001",
      amountKes: 1000,
      accountRef: "A",
      description: "d",
    });
  const kindOf = async () => {
    try {
      await push();
    } catch (e) {
      expect(e).toBeInstanceOf(StkPushError);
      return (e as StkPushError).kind;
    }
    return "no error";
  };

  it("returns the ids when Daraja accepts", async () => {
    expect(await push()).toMatchObject({
      checkoutRequestId: CHECKOUT,
      merchantRequestId: "mr-1",
      responseCode: "0",
    });
  });

  it("a non-zero ResponseCode is returned for the caller to treat as a refusal", async () => {
    routes.push = () => ({
      status: 200,
      body: { ResponseCode: "1", ResponseDescription: "no" },
    });
    expect((await push()).responseCode).toBe("1");
  });

  it.each([
    ["a missing env var", () => void delete process.env.MPESA_PASSKEY],
    [
      "a failing token request",
      () => void (routes.token = () => ({ status: 401, body: {} })),
    ],
    [
      "a 4xx answer",
      () => void (routes.push = () => ({ status: 400, body: {} })),
    ],
    [
      "a 500 JSON error with an errorCode",
      () =>
        void (routes.push = () => ({
          status: 500,
          body: {
            errorCode: "500.001.1001",
            errorMessage: "Unable to lock subscriber",
          },
        })),
    ],
  ])("%s -> rejected (nothing was sent)", async (_n, setup) => {
    setup();
    expect(await kindOf()).toBe("rejected");
  });

  it.each([
    ["a timeout / network failure", () => void (routes.push = () => "throw")],
    [
      "a 502 with no JSON body",
      () => void (routes.push = () => ({ status: 502, body: null })),
    ],
    ["a 504", () => void (routes.push = () => ({ status: 504, body: null }))],
    ["an unreadable 200 body", () => void (routes.push = () => "badjson")],
    [
      "an accepted push with no checkout id",
      () =>
        void (routes.push = () => ({
          status: 200,
          body: { ResponseCode: "0" },
        })),
    ],
  ])("%s -> ambiguous (Daraja may have sent a prompt)", async (_n, setup) => {
    setup();
    expect(await kindOf()).toBe("ambiguous");
  });

  it("the token is not requested again for a second push (cached)", async () => {
    await push();
    await push();
    expect(calls.filter((c) => c.url.includes("/oauth/"))).toHaveLength(1);
  });
});
