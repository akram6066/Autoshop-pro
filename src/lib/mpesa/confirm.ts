import type { adminDb } from "@/lib/admin/db";
import type { ParsedCallback } from "./callback";
import { queryStkStatus, type StkQueryResult } from "./query";

type AdminDb = ReturnType<typeof adminDb>;

/**
 * Outcomes of public.confirm_mpesa_payment (migration 20261114150000) plus the
 * two this layer adds when Daraja could not give a final answer. Stable codes;
 * the database owns the money rules, Daraja owns the proof.
 */
export type ConfirmOutcome =
  | "activated"
  | "failed_recorded"
  | "already_processed"
  | "unknown_payment"
  | "unverified"
  | "invalid_callback"
  | "amount_mismatch"
  | "phone_mismatch"
  | "merchant_mismatch"
  | "duplicate_receipt"
  | "subscription_mismatch"
  | "plan_not_found"
  | "conflicting_result"
  | "ambiguous_candidates"
  | "verification_pending"
  | "verification_unavailable";

/** Outcomes that are normal. Everything else needs an administrator. */
export const SETTLED_OUTCOMES: readonly ConfirmOutcome[] = [
  "activated",
  "failed_recorded",
  "already_processed",
];

const KNOWN = new Set<string>([
  "activated",
  "failed_recorded",
  "already_processed",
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
]);

export interface ConfirmDetail {
  outcome: ConfirmOutcome;
  paymentId?: string;
  userId?: string;
  /** why Daraja could not be asked (verification_unavailable only) */
  reason?: string;
  /** the callback and Daraja disagreed about success; Daraja was believed */
  contradiction?: boolean;
}

export type ConfirmResult =
  | { ok: true; detail: ConfirmDetail }
  | { ok: false; reason: "rpc_failed" | "unexpected_response" };

export interface ConfirmDeps {
  query?: (checkoutRequestId: string) => Promise<StkQueryResult>;
  sleep?: (ms: number) => Promise<void>;
  /** attempts per database call (every call here is safe to repeat) */
  rpcAttempts?: number;
  /** extra looks for a payment row that is not visible yet */
  unknownRetries?: number;
  /** extra asks while Daraja says "still processing" */
  pendingRetries?: number;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((r) => setTimeout(r, ms));

type RpcOutcome =
  | { ok: true; data: unknown }
  | { ok: false; reason: "rpc_failed" };

async function callRpc(
  db: AdminDb,
  name: string,
  args: Record<string, unknown>,
  attempts: number,
  sleep: (ms: number) => Promise<void>,
): Promise<RpcOutcome> {
  for (let i = 1; ; i++) {
    const { data, error } = await db.rpc(name, args);
    if (!error) return { ok: true, data };
    if (i >= attempts) return { ok: false, reason: "rpc_failed" };
    await sleep(800 * i);
  }
}

/**
 * Ask the database to confirm with Daraja's VERIFIED result. The database
 * refuses (`unverified`) if no verified result is passed, so skipping the
 * query is impossible even by mistake.
 */
async function confirmWithDatabase(
  db: AdminDb,
  checkoutRequestId: string,
  verified: { code: number; merchant: string | null; desc: string },
  callback: Pick<ParsedCallback, "receipt" | "amount" | "phone"> | null,
  deps: Required<Pick<ConfirmDeps, "rpcAttempts" | "sleep">>,
): Promise<ConfirmResult> {
  const r = await callRpc(
    db,
    "confirm_mpesa_payment",
    {
      p_checkout_request_id: checkoutRequestId,
      p_verified_result_code: verified.code,
      p_verified_merchant_request_id: verified.merchant,
      p_result_desc: verified.desc,
      p_receipt: callback?.receipt ?? null,
      p_amount: callback?.amount ?? null,
      p_phone: callback?.phone ?? null,
    },
    deps.rpcAttempts,
    deps.sleep,
  );
  if (!r.ok) return { ok: false, reason: "rpc_failed" };

  const d = r.data as {
    outcome?: unknown;
    payment_id?: string;
    user_id?: string;
  } | null;
  if (!d || typeof d.outcome !== "string" || !KNOWN.has(d.outcome)) {
    return { ok: false, reason: "unexpected_response" };
  }
  return {
    ok: true,
    detail: {
      outcome: d.outcome as ConfirmOutcome,
      paymentId: d.payment_id,
      userId: d.user_id,
    },
  };
}

/** Ask Daraja, asking again a little while it says "still processing". */
async function askDaraja(
  checkoutRequestId: string,
  deps: Required<Pick<ConfirmDeps, "query" | "sleep" | "pendingRetries">>,
): Promise<StkQueryResult> {
  let result = await deps.query(checkoutRequestId);
  for (let i = 0; result.kind === "pending" && i < deps.pendingRetries; i++) {
    await deps.sleep(2000);
    result = await deps.query(checkoutRequestId);
  }
  return result;
}

/**
 * Settle one checkout request with Daraja's proof.
 *
 *   1. the database says whether the id is worth asking about;
 *   2. Daraja's STK Query decides what actually happened;
 *   3. the database applies it atomically, checking the callback data (if any)
 *      against what was stored when the push was started.
 *
 * Nothing is activated on the callback's word, and nothing is changed when
 * Daraja cannot answer: the payment stays pending for reconciliation.
 */
export async function verifyAndConfirmMpesaPayment(
  db: AdminDb,
  cb: ParsedCallback,
  deps: ConfirmDeps = {},
): Promise<ConfirmResult> {
  const sleep = deps.sleep ?? defaultSleep;
  const rpcAttempts = deps.rpcAttempts ?? 3;
  const unknownRetries = deps.unknownRetries ?? 2;
  const pendingRetries = deps.pendingRetries ?? 1;
  const query = deps.query ?? queryStkStatus;

  // 1. Is there anything to verify? (A callback can beat the id swap that
  //    /api/subscription/initiate does after the push, so look a few times.)
  let state = "unknown";
  for (let look = 0; ; look++) {
    const loc = await callRpc(
      db,
      "locate_mpesa_payment",
      {
        p_checkout_request_id: cb.checkoutRequestId,
        p_amount: cb.amount,
        p_phone: cb.phone,
      },
      rpcAttempts,
      sleep,
    );
    if (!loc.ok) return { ok: false, reason: "rpc_failed" };
    state = (loc.data as { state?: string } | null)?.state ?? "";
    if (state === "unknown" && look < unknownRetries) {
      await sleep(1000);
      continue;
    }
    break;
  }

  if (state === "final") {
    return { ok: true, detail: { outcome: "already_processed" } };
  }
  if (state === "unknown") {
    return { ok: true, detail: { outcome: "unknown_payment" } };
  }
  if (state !== "verify" && state !== "candidates") {
    return { ok: false, reason: "unexpected_response" };
  }

  // 2. Daraja decides.
  const proof = await askDaraja(cb.checkoutRequestId, {
    query,
    sleep,
    pendingRetries,
  });
  if (proof.kind === "pending") {
    return { ok: true, detail: { outcome: "verification_pending" } };
  }
  if (proof.kind === "unavailable") {
    return {
      ok: true,
      detail: { outcome: "verification_unavailable", reason: proof.reason },
    };
  }

  // 3. The database applies it.
  const verifiedCode = proof.kind === "success" ? 0 : proof.resultCode;
  const result = await confirmWithDatabase(
    db,
    cb.checkoutRequestId,
    {
      code: verifiedCode,
      merchant: proof.kind === "success" ? proof.merchantRequestId : null,
      desc: proof.resultDesc,
    },
    { receipt: cb.receipt, amount: cb.amount, phone: cb.phone },
    { rpcAttempts, sleep },
  );
  if (result.ok && (cb.resultCode === 0) !== (verifiedCode === 0)) {
    result.detail.contradiction = true;
  }
  return result;
}

/**
 * Reconciliation: settle a payment from Daraja's answer alone (no callback was
 * received, or it was held). Used by the reconcile job.
 */
export async function settleMpesaPaymentByQuery(
  db: AdminDb,
  checkoutRequestId: string,
  deps: ConfirmDeps = {},
): Promise<ConfirmResult> {
  const sleep = deps.sleep ?? defaultSleep;
  const rpcAttempts = deps.rpcAttempts ?? 3;
  const query = deps.query ?? queryStkStatus;

  const proof = await askDaraja(checkoutRequestId, {
    query,
    sleep,
    pendingRetries: deps.pendingRetries ?? 0,
  });
  if (proof.kind === "pending") {
    return { ok: true, detail: { outcome: "verification_pending" } };
  }
  if (proof.kind === "unavailable") {
    return {
      ok: true,
      detail: { outcome: "verification_unavailable", reason: proof.reason },
    };
  }
  return confirmWithDatabase(
    db,
    checkoutRequestId,
    {
      code: proof.kind === "success" ? 0 : proof.resultCode,
      merchant: proof.kind === "success" ? proof.merchantRequestId : null,
      desc: proof.resultDesc,
    },
    null,
    { rpcAttempts, sleep },
  );
}
