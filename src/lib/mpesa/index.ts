const BASE = {
  sandbox: "https://sandbox.safaricom.co.ke",
  production: "https://api.safaricom.co.ke",
} as const;

export function apiBase() {
  // Only the exact value "production" selects the live API.
  return process.env.MPESA_ENVIRONMENT === "production"
    ? BASE.production
    : BASE.sandbox;
}

// Cache the token and its expiry — Daraja tokens expire in 60 min, refresh at 55 min
let _tokenCache: { token: string; expiresAt: number } | null = null;

/** Forget the cached token (e.g. after Daraja answered 401 for it). */
export function clearDarajaTokenCache() {
  _tokenCache = null;
}

export async function getDarajaToken(): Promise<string> {
  if (_tokenCache && Date.now() < _tokenCache.expiresAt) {
    return _tokenCache.token;
  }

  const key = process.env.MPESA_CONSUMER_KEY;
  const secret = process.env.MPESA_CONSUMER_SECRET;
  if (!key || !secret) {
    const missing = [
      !key && "MPESA_CONSUMER_KEY",
      !secret && "MPESA_CONSUMER_SECRET",
    ].filter(Boolean);
    throw new Error(`Missing env vars: ${missing.join(", ")}`);
  }

  const credentials = Buffer.from(`${key}:${secret}`).toString("base64");
  const res = await fetch(
    `${apiBase()}/oauth/v1/generate?grant_type=client_credentials`,
    {
      headers: { Authorization: `Basic ${credentials}` },
      signal: AbortSignal.timeout(8000),
      cache: "no-store",
    },
  );

  if (!res.ok) throw new Error(`Daraja token error: ${res.status}`);
  const data = await res.json();

  _tokenCache = {
    token: data.access_token as string,
    expiresAt: Date.now() + 55 * 60 * 1000,
  };

  return _tokenCache.token;
}

/** The shortcode, timestamp and password Daraja expects on STK requests. */
export function stkCredentials(): {
  shortCode: string;
  timestamp: string;
  password: string;
} {
  const shortCode = process.env.MPESA_SHORTCODE;
  const passkey = process.env.MPESA_PASSKEY;
  const missing = [
    !shortCode && "MPESA_SHORTCODE",
    !passkey && "MPESA_PASSKEY",
  ].filter(Boolean);
  if (!shortCode || !passkey) {
    throw new Error(`Missing env vars: ${missing.join(", ")}`);
  }
  const timestamp = new Date()
    .toISOString()
    .replace(/[^0-9]/g, "")
    .slice(0, 14);
  const password = Buffer.from(`${shortCode}${passkey}${timestamp}`).toString(
    "base64",
  );
  return { shortCode, timestamp, password };
}

export interface StkPushResult {
  checkoutRequestId: string;
  merchantRequestId: string;
  responseCode: string;
  customerMessage: string;
}

/**
 * A failed STK push, classified by what we can KNOW:
 *   rejected  Daraja refused the request (or we never sent it): no prompt exists.
 *   ambiguous we got no usable answer (timeout, network, 5xx, unreadable body):
 *             Daraja may have sent a prompt we know nothing about.
 * Callers must not treat "ambiguous" as a failed payment.
 */
export class StkPushError extends Error {
  constructor(
    message: string,
    readonly kind: "rejected" | "ambiguous",
  ) {
    super(message);
    this.name = "StkPushError";
  }
}

export async function initiateStkPush(params: {
  phone: string; // 254XXXXXXXXX
  amountKes: number;
  accountRef: string;
  description: string;
}): Promise<StkPushResult> {
  const callbackBase = process.env.MPESA_CALLBACK_BASE_URL;
  const callbackSecret = process.env.MPESA_CALLBACK_SECRET;
  const missing = [
    !process.env.MPESA_SHORTCODE && "MPESA_SHORTCODE",
    !process.env.MPESA_PASSKEY && "MPESA_PASSKEY",
    !callbackBase && "MPESA_CALLBACK_BASE_URL",
    !callbackSecret && "MPESA_CALLBACK_SECRET",
  ].filter(Boolean);
  if (missing.length > 0) {
    throw new StkPushError(
      `Missing env vars: ${missing.join(", ")}`,
      "rejected",
    );
  }

  const { shortCode, timestamp, password } = stkCredentials();

  // Nothing has been sent yet, so a failure here is a clean rejection.
  let token: string;
  try {
    token = await getDarajaToken();
  } catch (err) {
    throw new StkPushError(
      err instanceof Error ? err.message : "Could not authenticate with M-Pesa",
      "rejected",
    );
  }

  let res: Response;
  try {
    res = await fetch(`${apiBase()}/mpesa/stkpush/v1/processrequest`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        BusinessShortCode: shortCode,
        Password: password,
        Timestamp: timestamp,
        TransactionType: "CustomerPayBillOnline",
        Amount: params.amountKes,
        PartyA: params.phone,
        PartyB: shortCode,
        PhoneNumber: params.phone,
        CallBackURL: `${callbackBase}/api/mpesa/callback/${callbackSecret}`,
        AccountReference: params.accountRef,
        TransactionDesc: params.description,
      }),
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    // Timeout or network failure AFTER the request may have left: unknown.
    throw new StkPushError(
      "M-Pesa did not answer in time. The request may still reach your phone.",
      "ambiguous",
    );
  }

  if (!res.ok) {
    // A JSON error with an errorCode is Daraja's gateway refusing the request.
    // Anything else on a 5xx (HTML, empty) cannot tell us whether it was sent.
    const body = await res.json().catch(() => null);
    const refused =
      (body && typeof body === "object" && "errorCode" in body) ||
      (res.status >= 400 && res.status < 500);
    throw new StkPushError(
      `STK push error: ${res.status}`,
      refused ? "rejected" : "ambiguous",
    );
  }

  let data: Record<string, unknown>;
  try {
    data = (await res.json()) as Record<string, unknown>;
  } catch {
    throw new StkPushError(
      "M-Pesa answered with an unreadable response.",
      "ambiguous",
    );
  }

  const responseCode = String(data.ResponseCode ?? "");
  if (responseCode === "0" && typeof data.CheckoutRequestID !== "string") {
    // Accepted, but we were not told the id we need to match the payment.
    throw new StkPushError(
      "M-Pesa accepted the request without a checkout id.",
      "ambiguous",
    );
  }

  return {
    checkoutRequestId: data.CheckoutRequestID as string,
    merchantRequestId: data.MerchantRequestID as string,
    responseCode,
    customerMessage: data.CustomerMessage as string,
  };
}

/** Normalize a Kenyan phone number to 254XXXXXXXXX format */
export function normalizePhone(raw: string): string | null {
  const digits = raw.replace(/\D/g, "");
  if (digits.startsWith("254") && digits.length === 12) return digits;
  if (digits.startsWith("0") && digits.length === 10)
    return `254${digits.slice(1)}`;
  if (digits.length === 9) return `254${digits}`;
  return null;
}
