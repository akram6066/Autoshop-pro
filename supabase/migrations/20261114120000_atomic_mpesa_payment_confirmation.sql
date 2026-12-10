BEGIN;

-- ============================================================
-- 20261114120000_atomic_mpesa_payment_confirmation.sql
--
-- Before this migration the M-Pesa callback route confirmed a payment in three
-- separate network calls: (1) mark the payment 'completed', (2) update the
-- subscription, (3) update the shops. Step 1 was committed before step 2, so a
-- failure in 2 or 3 left a completed payment with an inactive subscription,
-- and Daraja's retry was ignored because the payment was no longer 'pending'.
-- The callback also never compared the paid amount or phone with the stored
-- payment, and mpesa_receipt_number had no uniqueness.
--
-- This migration adds ONE server-side function that does the whole
-- confirmation in a single transaction, and a unique index on the receipt.
--
-- Shop plans are updated by the EXISTING trigger trg_sync_shops_plan
-- (058 / 20260607181000), which fires inside this same transaction when the
-- subscription row changes. This function does not duplicate that logic.
--
-- Outcomes (stable codes, returned in jsonb ->> 'outcome'):
--   activated            payment completed, subscription active, period extended
--   failed_recorded      Daraja reported a failure; pending payment marked failed
--   already_processed    payment already completed (duplicate callback): no change
--   unknown_payment      no payment with this checkout_request_id
--   invalid_callback     success callback without receipt / amount / phone
--   amount_mismatch      paid amount differs from the stored amount
--   phone_mismatch       paying phone differs from the stored phone
--   duplicate_receipt    receipt number already belongs to another payment
--   subscription_mismatch  payment has no subscription, or it belongs to another user
--   plan_not_found       target plan does not exist
--   conflicting_result   Daraja already reported a failure for this payment
-- A rejected success callback leaves the payment 'pending' (the customer may
-- have paid): only result_desc is annotated so an admin can reconcile it.
-- Unexpected errors RAISE, which rolls the whole confirmation back.
-- ============================================================

-- The shop-plan sync trigger is a hard dependency: without it a payment would
-- activate the subscription but leave the shops on the free plan.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
     WHERE tgname = 'trg_sync_shops_plan'
       AND tgrelid = 'public.subscriptions'::regclass
       AND NOT tgisinternal
  ) THEN
    RAISE EXCEPTION 'Precondition failed: trigger trg_sync_shops_plan is missing on public.subscriptions (apply 058 / 20260607181000 first)';
  END IF;
END $$;

-- One M-Pesa receipt can belong to at most one payment. Partial: pending and
-- failed payments have no receipt. If this fails, two rows already share a
-- receipt and must be reconciled by hand before the migration can apply.
CREATE UNIQUE INDEX IF NOT EXISTS uq_mpesa_payments_receipt
  ON public.mpesa_payments (mpesa_receipt_number)
  WHERE mpesa_receipt_number IS NOT NULL;

CREATE OR REPLACE FUNCTION public.process_mpesa_callback(
  p_checkout_request_id text,
  p_result_code         integer,
  p_result_desc         text,
  p_receipt             text,
  p_amount              numeric,
  p_phone               text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_pay        public.mpesa_payments%ROWTYPE;
  v_sub        public.subscriptions%ROWTYPE;
  v_plan_id    uuid;
  v_receipt    text := NULLIF(btrim(COALESCE(p_receipt, '')), '');
  v_cb_phone   text := regexp_replace(COALESCE(p_phone, ''), '\D', '', 'g');
  v_st_phone   text;
  v_days       integer;
  v_base       timestamptz;
  v_new_end    timestamptz;
  v_hold       text;
BEGIN
  IF p_checkout_request_id IS NULL OR btrim(p_checkout_request_id) = '' THEN
    RETURN jsonb_build_object('outcome', 'unknown_payment');
  END IF;

  -- A callback without a numeric result code is malformed: change nothing.
  IF p_result_code IS NULL THEN
    RETURN jsonb_build_object('outcome', 'invalid_callback');
  END IF;

  -- 1. Serialise on the payment row. A concurrent callback for the same
  --    payment waits here and then re-reads the committed row.
  SELECT * INTO v_pay
    FROM public.mpesa_payments
   WHERE checkout_request_id = p_checkout_request_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'unknown_payment');
  END IF;

  -- 2. Daraja reported a failure (cancelled, insufficient funds, timeout...).
  IF p_result_code <> 0 THEN
    IF v_pay.status = 'pending' THEN
      UPDATE public.mpesa_payments
         SET status      = 'failed',
             result_code = p_result_code,
             result_desc = left(COALESCE(p_result_desc, ''), 500)
       WHERE id = v_pay.id;
      RETURN jsonb_build_object('outcome', 'failed_recorded', 'payment_id', v_pay.id);
    END IF;
    -- a completed payment is never downgraded; a failed one stays as it is
    RETURN jsonb_build_object('outcome', 'already_processed', 'payment_id', v_pay.id);
  END IF;

  -- 3. Success callback.
  -- 3a. Duplicate delivery: already confirmed. No second activation.
  IF v_pay.status = 'completed' THEN
    RETURN jsonb_build_object('outcome', 'already_processed', 'payment_id', v_pay.id);
  END IF;

  -- 3b. Daraja already told us this payment FAILED; a later "success" for the
  --     same checkout id contradicts it. Do not activate; an admin must look.
  --     (A payment our own side marked failed has no result_code and may still
  --     be completed by a genuine success callback.)
  IF v_pay.status IN ('failed', 'cancelled') AND v_pay.result_code IS NOT NULL THEN
    RETURN jsonb_build_object('outcome', 'conflicting_result', 'payment_id', v_pay.id);
  END IF;

  -- Anything below that rejects the callback leaves the payment pending.
  -- 3c. A real success callback carries receipt, amount and phone.
  IF v_receipt IS NULL OR p_amount IS NULL OR v_cb_phone = '' THEN
    v_hold := 'invalid_callback';
  -- 3d. The callback must match what WE stored when the STK push was started.
  ELSIF p_amount <> v_pay.amount_kes::numeric THEN
    v_hold := 'amount_mismatch';
  ELSE
    v_st_phone := regexp_replace(COALESCE(v_pay.phone_number, ''), '\D', '', 'g');
    IF v_cb_phone <> v_st_phone THEN
      v_hold := 'phone_mismatch';
    -- 3e. A receipt number can belong to one payment only.
    ELSIF EXISTS (
      SELECT 1 FROM public.mpesa_payments
       WHERE mpesa_receipt_number = v_receipt AND id <> v_pay.id
    ) THEN
      v_hold := 'duplicate_receipt';
    END IF;
  END IF;

  IF v_hold IS NOT NULL THEN
    UPDATE public.mpesa_payments
       SET result_desc = left('held: ' || v_hold, 500)
     WHERE id = v_pay.id;
    RETURN jsonb_build_object('outcome', v_hold, 'payment_id', v_pay.id, 'user_id', v_pay.user_id);
  END IF;

  -- 3f. The subscription must exist and belong to the paying user. (Older rows
  --     may have no subscription_id: fall back to the user's own subscription.)
  IF v_pay.subscription_id IS NOT NULL THEN
    SELECT * INTO v_sub
      FROM public.subscriptions
     WHERE id = v_pay.subscription_id
     FOR UPDATE;
  ELSE
    SELECT * INTO v_sub
      FROM public.subscriptions
     WHERE user_id = v_pay.user_id
     FOR UPDATE;
  END IF;

  IF NOT FOUND OR v_sub.user_id IS DISTINCT FROM v_pay.user_id THEN
    UPDATE public.mpesa_payments
       SET result_desc = 'held: subscription_mismatch'
     WHERE id = v_pay.id;
    RETURN jsonb_build_object('outcome', 'subscription_mismatch', 'payment_id', v_pay.id, 'user_id', v_pay.user_id);
  END IF;

  SELECT id INTO v_plan_id
    FROM public.subscription_plans
   WHERE name = CASE WHEN v_pay.target_plan_name = 'ultra_pro' THEN 'ultra_pro' ELSE 'pro' END
     AND is_active = true;

  IF v_plan_id IS NULL THEN
    UPDATE public.mpesa_payments
       SET result_desc = 'held: plan_not_found'
     WHERE id = v_pay.id;
    RETURN jsonb_build_object('outcome', 'plan_not_found', 'payment_id', v_pay.id, 'user_id', v_pay.user_id);
  END IF;

  -- 4. Confirm. Both writes below are in this function's transaction; if either
  --    (or the shop-plan trigger it fires) fails, everything rolls back and the
  --    payment is still 'pending'.
  v_days := CASE WHEN v_pay.billing_cycle = 'annual' THEN 365 ELSE 30 END;
  v_base := CASE
              WHEN v_sub.current_period_end IS NOT NULL AND v_sub.current_period_end > now()
              THEN v_sub.current_period_end
              ELSE now()
            END;
  v_new_end := v_base + make_interval(days => v_days);

  -- Only this statement can hit the receipt unique index, so only it is
  -- guarded: two different payments racing for one receipt number is reported
  -- as duplicate_receipt. Every other error propagates and rolls back all.
  BEGIN
    UPDATE public.mpesa_payments
       SET status               = 'completed',
           mpesa_receipt_number = v_receipt,
           result_code          = 0,
           result_desc          = left(COALESCE(p_result_desc, ''), 500),
           completed_at         = now()
     WHERE id = v_pay.id;
  EXCEPTION
    WHEN unique_violation THEN
      RETURN jsonb_build_object('outcome', 'duplicate_receipt', 'payment_id', v_pay.id, 'user_id', v_pay.user_id);
  END;

  UPDATE public.subscriptions
     SET plan_id            = v_plan_id,
         status             = 'active',
         current_period_end = v_new_end,
         billing_cycle      = v_pay.billing_cycle,
         updated_at         = now()
   WHERE id = v_sub.id;

  RETURN jsonb_build_object(
    'outcome',            'activated',
    'payment_id',         v_pay.id,
    'subscription_id',    v_sub.id,
    'user_id',            v_pay.user_id,
    'current_period_end', v_new_end
  );
END;
$$;

REVOKE ALL ON FUNCTION public.process_mpesa_callback(text, integer, text, text, numeric, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.process_mpesa_callback(text, integer, text, text, numeric, text)
  TO service_role;

COMMIT;
