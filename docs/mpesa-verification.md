# M-Pesa payment verification and reconciliation

## How a payment is confirmed

```
initiate ──► payment row (pending, push_state = initiating)
         ──► Daraja STK push
              accepted  ─► real checkout id stored, push_state = accepted
              refused   ─► failed (rejected)            nothing was sent
              no answer ─► pending, push_state = ambiguous   a prompt MAY exist

callback ──► token check ──► locate payment ──► Daraja STK Push QUERY
         ──► confirm_mpesa_payment()  (one database transaction)
```

- The callback is only a hint. **Nothing is activated on the callback's word.**
  The application asks Daraja's STK Push Query for the checkout id; only
  `ResultCode 0` for that exact id counts as success.
- The database function `confirm_mpesa_payment` refuses to change anything
  without that verified result (outcome `unverified`), then checks the stored
  amount and phone, the merchant request id and receipt uniqueness, and
  completes the payment, activates the subscription and updates the shop plans
  in one transaction.
- If Daraja cannot answer (timeout, still processing, error), **nothing
  changes**. The payment stays pending and `/api/admin/reconcile-mpesa` settles
  it later by querying Daraja again.
- A push with no usable answer is **ambiguous**, never "failed". A later,
  verified success callback is matched to the user's single unresolved push by
  amount and phone. A user can have only one unresolved push, so a retry cannot
  send a second prompt. An unresolved push older than 15 minutes is expired.

## Configuration

No new environment variables. The query uses the same Daraja credentials as the
push:

| Variable                                           | Used for                                                        |
| -------------------------------------------------- | --------------------------------------------------------------- |
| `MPESA_CONSUMER_KEY`, `MPESA_CONSUMER_SECRET`      | OAuth token for push and query                                  |
| `MPESA_SHORTCODE`, `MPESA_PASSKEY`                 | STK password for push and query                                 |
| `MPESA_ENVIRONMENT`                                | `production` selects the live API; anything else is the sandbox |
| `MPESA_CALLBACK_BASE_URL`, `MPESA_CALLBACK_SECRET` | callback URL and its path secret                                |
| `CRON_SECRET`                                      | protects `/api/admin/reconcile-mpesa` (like the other jobs)     |

Credentials, tokens and Daraja response bodies are never logged or returned.

## Scheduling the reconcile job

`GET` or `POST /api/admin/reconcile-mpesa` with the usual `CRON_SECRET`.
Suggested: every 10 minutes. It only queries Daraja; it never prompts a
customer and is safe to run repeatedly or concurrently.

`vercel.json` is **not** changed by this work. On Vercel's Hobby plan a cron
that runs more often than once a day fails the deployment, so choose the
schedule for your plan (or use a host timer, see `docs/scheduled-jobs.md`).
For example, once a day on any plan:

```json
{ "path": "/api/admin/reconcile-mpesa", "schedule": "0 7 * * *" }
```

Until it is scheduled, payments Daraja could not verify at callback time stay
pending until someone calls the endpoint.

## What is NOT yet verified against the real Daraja

The query was written from the documented endpoint and third-party
descriptions, not from a live sandbox. Verify in the Daraja sandbox before
trusting it:

1. `POST /mpesa/stkpushquery/v1/query` request body and password format.
2. The success answer: `ResponseCode "0"`, `ResultCode "0"`, echoed
   `CheckoutRequestID`, `MerchantRequestID`.
3. The "still processing" answer. The code treats HTTP 500 with
   `errorCode "500.001.1001"` and "being processed" as pending, and treats every
   other unrecognised shape as unavailable (safe).
4. Failure `ResultCode`s for cancel (1032), timeout (1037), wrong PIN, no funds.
5. Whether the callback `PhoneNumber` is the full number or masked (a masked
   number is held as `phone_mismatch`, and is then settled by reconciliation,
   which does not need it).
6. How soon after the callback the query returns a final result.
7. Query rate limits (the job paces itself at 400 ms per payment).

## Operations

- `RECONCILE REQUIRED` admin-log entries mean a payment is held and needs a
  person: amount/phone/merchant mismatch, duplicate receipt, ambiguous
  candidates, a contradiction with an earlier Daraja failure, or a database
  error.
- "M-Pesa request(s) were never confirmed and were expired": a push got no
  answer and no callback within 15 minutes. If a customer says they paid, check
  the Daraja portal; a very late verified callback is still matched
  automatically within two hours.
- `M-Pesa callback ... contradicted Daraja's own answer` may indicate forged
  callbacks (Daraja's answer is always the one believed).
