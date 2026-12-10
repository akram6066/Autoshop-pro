import {
  apiBase,
  clearDarajaTokenCache,
  getDarajaToken,
  stkCredentials,
} from "./index";

/**
 * Daraja STK Push Query: ask Safaricom itself what happened to a checkout
 * request. This is the proof of payment; the callback is only a hint to ask.
 *
 *   POST {base}/mpesa/stkpushquery/v1/query
 *   { BusinessShortCode, Password, Timestamp, CheckoutRequestID }
 *
 * Every answer is classified into exactly one of:
 *   success      Daraja says ResultCode 0 for THIS checkout id
 *   failed       Daraja gave a final non-zero ResultCode (cancelled, timeout, ...)
 *   pending      Daraja says the transaction is still being processed
 *   unavailable  no usable answer (timeout, auth failure, 5xx, unknown shape...)
 *
 * Only `success` can lead to activation. `pending` and `unavailable` change
 * nothing and are retried by the reconciliation job. Credentials, tokens and
 * response bodies are never logged or returned; reasons are short fixed codes.
 *
 * NOT YET VERIFIED against the real Daraja sandbox: the exact shape of the
 * "still processing" answer and of the failure ResultCodes. Unknown shapes are
 * treated as `unavailable`, which is the safe direction.
 */

export type StkQueryResult =
  | { kind: "success"; merchantRequestId: string | null; resultDesc: string }
  | { kind: "failed"; resultCode: number; resultDesc: string }
  | { kind: "pending" }
  | { kind: "unavailable"; reason: UnavailableReason };

export type UnavailableReason =
  | "not_configured"
  | "auth_failed"
  | "timeout"
  | "http_error"
  | "bad_response"
  | "id_mismatch";

const TIMEOUT_MS = 8000;

/** HTTP 500 {"errorCode":"500.001.1001","errorMessage":"The transaction is being processed"} */
function looksLikeProcessing(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  const b = body as Record<string, unknown>;
  const code = String(b.errorCode ?? "");
  const msg = String(b.errorMessage ?? "").toLowerCase();
  return code === "500.001.1001" && msg.includes("being processed");
}

async function post(
  token: string,
  body: Record<string, string>,
): Promise<Response> {
  return fetch(`${apiBase()}/mpesa/stkpushquery/v1/query`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
    cache: "no-store",
  });
}

export async function queryStkStatus(
  checkoutRequestId: string,
): Promise<StkQueryResult> {
  let creds: ReturnType<typeof stkCredentials>;
  try {
    creds = stkCredentials();
  } catch {
    return { kind: "unavailable", reason: "not_configured" };
  }

  const payload = {
    BusinessShortCode: creds.shortCode,
    Password: creds.password,
    Timestamp: creds.timestamp,
    CheckoutRequestID: checkoutRequestId,
  };

  let res: Response | null = null;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      let token: string;
      try {
        token = await getDarajaToken();
      } catch {
        return { kind: "unavailable", reason: "auth_failed" };
      }
      res = await post(token, payload);
      // A cached token Daraja no longer accepts: refresh once and try again.
      if (res.status === 401 && attempt === 0) {
        clearDarajaTokenCache();
        continue;
      }
      break;
    }
  } catch {
    return { kind: "unavailable", reason: "timeout" };
  }
  if (!res) return { kind: "unavailable", reason: "http_error" };

  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }

  if (!res.ok) {
    if (looksLikeProcessing(body)) return { kind: "pending" };
    return {
      kind: "unavailable",
      reason:
        res.status === 401 || res.status === 403 ? "auth_failed" : "http_error",
    };
  }

  if (!body || typeof body !== "object") {
    return { kind: "unavailable", reason: "bad_response" };
  }
  const b = body as Record<string, unknown>;

  // The request itself must have been accepted by the query service.
  if (String(b.ResponseCode ?? "") !== "0") {
    return looksLikeProcessing(b)
      ? { kind: "pending" }
      : { kind: "unavailable", reason: "bad_response" };
  }

  // The answer must be about the checkout id we asked for.
  if (
    b.CheckoutRequestID !== undefined &&
    b.CheckoutRequestID !== checkoutRequestId
  ) {
    return { kind: "unavailable", reason: "id_mismatch" };
  }

  const raw = b.ResultCode;
  const code =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim() !== ""
        ? Number(raw)
        : NaN;
  if (!Number.isInteger(code)) {
    return { kind: "unavailable", reason: "bad_response" };
  }

  const resultDesc = String(b.ResultDesc ?? "").slice(0, 500);
  if (code === 0) {
    return {
      kind: "success",
      merchantRequestId:
        typeof b.MerchantRequestID === "string" ? b.MerchantRequestID : null,
      resultDesc,
    };
  }
  return { kind: "failed", resultCode: code, resultDesc };
}
