-- =============================================================================
-- 20261208110000_billing_ledger_on_payment.sql
--
-- Every confirmed M-Pesa payment now writes one immutable invoice
-- (billing_invoices) and one ledger event (subscription_events), inside
-- confirm_mpesa_payment. Both are idempotent (unique payment_id / idempotency
-- key), so a repeated callback cannot create duplicates.
--
-- The ledger writes sit in their own exception block: the customer has already
-- paid and been activated, so a ledger failure only logs a warning; it never
-- rolls back or blocks the activation.
--
-- Only this function body changes (CREATE OR REPLACE keeps its privileges).
-- =============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.confirm_mpesa_payment(p_checkout_request_id text, p_verified_result_code integer, p_verified_merchant_request_id text, p_result_desc text, p_receipt text, p_amount numeric, p_phone text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_pay        public.mpesa_payments%ROWTYPE;
  r            public.mpesa_payments%ROWTYPE;
  v_sub        public.subscriptions%ROWTYPE;
  v_plan_id    uuid;
  v_receipt    text := NULLIF(btrim(COALESCE(p_receipt, '')), '');
  v_cb_phone   text := regexp_replace(COALESCE(p_phone, ''), '\D', '', 'g');
  v_st_phone   text;
  v_has_cb     boolean;
  v_days       integer;
  v_base       timestamptz;
  v_new_end    timestamptz;
  v_hold       text;
  v_n          integer := 0;
BEGIN
  IF p_checkout_request_id IS NULL OR btrim(p_checkout_request_id) = '' THEN
    RETURN jsonb_build_object('outcome', 'unknown_payment');
  END IF;

  -- The gate: no verified Daraja result, no change.
  IF p_verified_result_code IS NULL THEN
    RETURN jsonb_build_object('outcome', 'unverified');
  END IF;

  -- 1. Serialise on the payment row.
  SELECT * INTO v_pay
    FROM public.mpesa_payments
   WHERE checkout_request_id = p_checkout_request_id
   FOR UPDATE;

  IF NOT FOUND THEN
    -- Unknown id. Only a VERIFIED success can be matched, and only to the one
    -- unresolved push with the same amount and phone (a lost or late id swap).
    IF p_verified_result_code <> 0 OR p_amount IS NULL OR v_cb_phone = '' THEN
      RETURN jsonb_build_object('outcome', 'unknown_payment');
    END IF;

    FOR r IN
      SELECT * FROM public.mpesa_payments
       WHERE push_state IN ('initiating', 'ambiguous')
         AND (status = 'pending' OR (status = 'failed' AND result_code IS NULL))
         AND created_at > now() - interval '2 hours'
         AND amount_kes::numeric = p_amount
         AND regexp_replace(COALESCE(phone_number, ''), '\D', '', 'g') = v_cb_phone
       ORDER BY created_at
         FOR UPDATE
    LOOP
      v_n := v_n + 1;
      v_pay := r;
    END LOOP;

    IF v_n = 0 THEN
      RETURN jsonb_build_object('outcome', 'unknown_payment');
    ELSIF v_n > 1 THEN
      RETURN jsonb_build_object('outcome', 'ambiguous_candidates');
    END IF;

    BEGIN
      UPDATE public.mpesa_payments
         SET checkout_request_id = p_checkout_request_id,
             merchant_request_id = COALESCE(p_verified_merchant_request_id, merchant_request_id),
             push_state          = 'accepted'
       WHERE id = v_pay.id;
    EXCEPTION
      WHEN unique_violation THEN
        RETURN jsonb_build_object('outcome', 'unknown_payment');
    END;

    SELECT * INTO v_pay FROM public.mpesa_payments WHERE id = v_pay.id;
  END IF;

  -- 2. Daraja says the payment did NOT succeed.
  IF p_verified_result_code <> 0 THEN
    IF v_pay.status = 'pending' OR (v_pay.status = 'failed' AND v_pay.result_code IS NULL) THEN
      UPDATE public.mpesa_payments
         SET status               = 'failed',
             result_code          = p_verified_result_code,
             result_desc          = left(COALESCE(p_result_desc, ''), 500),
             verified_at          = now(),
             verified_result_code = p_verified_result_code
       WHERE id = v_pay.id;
      RETURN jsonb_build_object('outcome', 'failed_recorded', 'payment_id', v_pay.id);
    END IF;
    -- a completed payment is never downgraded
    RETURN jsonb_build_object('outcome', 'already_processed', 'payment_id', v_pay.id);
  END IF;

  -- 3. Daraja confirms SUCCESS.
  IF v_pay.status = 'completed' THEN
    RETURN jsonb_build_object('outcome', 'already_processed', 'payment_id', v_pay.id);
  END IF;

  -- A failure Daraja itself reported earlier contradicts this success: hold.
  IF v_pay.status IN ('failed', 'cancelled') AND v_pay.result_code IS NOT NULL THEN
    RETURN jsonb_build_object('outcome', 'conflicting_result', 'payment_id', v_pay.id);
  END IF;

  v_has_cb := (v_receipt IS NOT NULL OR p_amount IS NOT NULL OR v_cb_phone <> '');

  IF p_verified_merchant_request_id IS NOT NULL
     AND v_pay.merchant_request_id IS NOT NULL
     AND p_verified_merchant_request_id <> v_pay.merchant_request_id THEN
    v_hold := 'merchant_mismatch';
  ELSIF v_has_cb THEN
    -- A callback was received: it must be complete and agree with what WE stored.
    IF v_receipt IS NULL OR p_amount IS NULL OR v_cb_phone = '' THEN
      v_hold := 'invalid_callback';
    ELSIF p_amount <> v_pay.amount_kes::numeric THEN
      v_hold := 'amount_mismatch';
    ELSE
      v_st_phone := regexp_replace(COALESCE(v_pay.phone_number, ''), '\D', '', 'g');
      IF v_cb_phone <> v_st_phone THEN
        v_hold := 'phone_mismatch';
      ELSIF EXISTS (
        SELECT 1 FROM public.mpesa_payments
         WHERE mpesa_receipt_number = v_receipt AND id <> v_pay.id
      ) THEN
        v_hold := 'duplicate_receipt';
      END IF;
    END IF;
  END IF;

  IF v_hold IS NOT NULL THEN
    UPDATE public.mpesa_payments
       SET result_desc = left('held: ' || v_hold, 500)
     WHERE id = v_pay.id;
    RETURN jsonb_build_object('outcome', v_hold, 'payment_id', v_pay.id, 'user_id', v_pay.user_id);
  END IF;

  -- The subscription must exist and belong to the paying user.
  IF v_pay.subscription_id IS NOT NULL THEN
    SELECT * INTO v_sub FROM public.subscriptions WHERE id = v_pay.subscription_id FOR UPDATE;
  ELSE
    SELECT * INTO v_sub FROM public.subscriptions WHERE user_id = v_pay.user_id FOR UPDATE;
  END IF;

  IF NOT FOUND OR v_sub.user_id IS DISTINCT FROM v_pay.user_id THEN
    UPDATE public.mpesa_payments SET result_desc = 'held: subscription_mismatch' WHERE id = v_pay.id;
    RETURN jsonb_build_object('outcome', 'subscription_mismatch', 'payment_id', v_pay.id, 'user_id', v_pay.user_id);
  END IF;

  SELECT id INTO v_plan_id
    FROM public.subscription_plans
   WHERE name = CASE WHEN v_pay.target_plan_name = 'ultra_pro' THEN 'ultra_pro' ELSE 'pro' END
     AND is_active = true;

  IF v_plan_id IS NULL THEN
    UPDATE public.mpesa_payments SET result_desc = 'held: plan_not_found' WHERE id = v_pay.id;
    RETURN jsonb_build_object('outcome', 'plan_not_found', 'payment_id', v_pay.id, 'user_id', v_pay.user_id);
  END IF;

  -- 4. Confirm: payment, subscription and (through trg_sync_shops_plan) the
  --    shop plans change together or not at all.
  v_days := CASE WHEN v_pay.billing_cycle = 'annual' THEN 365 ELSE 30 END;
  v_base := CASE
              WHEN v_sub.current_period_end IS NOT NULL AND v_sub.current_period_end > now()
              THEN v_sub.current_period_end
              ELSE now()
            END;
  v_new_end := v_base + make_interval(days => v_days);

  BEGIN
    UPDATE public.mpesa_payments
       SET status               = 'completed',
           mpesa_receipt_number = v_receipt,
           result_code          = 0,
           result_desc          = left(COALESCE(p_result_desc, ''), 500),
           completed_at         = now(),
           verified_at          = now(),
           verified_result_code = 0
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

  -- Ledger: one immutable invoice and one event per confirmed payment. This runs
  -- in its own sub-transaction: the customer has ALREADY paid and the plan is
  -- already activated above, so a ledger problem must never undo or block that.
  BEGIN
    INSERT INTO public.billing_invoices (
      invoice_number, account_ref, user_id, subscription_id, payment_id,
      plan_name, plan_display_name, billing_cycle, period_start, period_end,
      subtotal_kes, credit_applied_kes, total_paid_kes, mpesa_receipt_number, status
    )
    SELECT
      'KZV-' || to_char(now() AT TIME ZONE 'Africa/Nairobi', 'YYYY') || '-'
             || lpad(nextval('public.billing_invoice_seq')::text, 6, '0'),
      COALESCE(v_pay.account_ref, v_pay.user_id), v_pay.user_id, v_sub.id, v_pay.id,
      sp.name, sp.display_name,
      CASE WHEN v_pay.billing_cycle = 'annual' THEN 'annual' ELSE 'monthly' END,
      v_base, v_new_end,
      v_pay.amount_kes, 0, v_pay.amount_kes, v_receipt, 'paid'
    FROM public.subscription_plans sp
    WHERE sp.id = v_plan_id
    ON CONFLICT (payment_id) DO NOTHING;

    INSERT INTO public.subscription_events (
      account_ref, subscription_id, user_id, event_type, from_status, to_status,
      from_plan_id, to_plan_id, actor_type, payment_id, idempotency_key, metadata
    ) VALUES (
      COALESCE(v_pay.account_ref, v_pay.user_id), v_sub.id, v_pay.user_id,
      'payment_activated', v_sub.status, 'active',
      v_sub.plan_id, v_plan_id, 'mpesa', v_pay.id, 'pay:' || v_pay.id::text,
      jsonb_build_object(
        'billing_cycle', v_pay.billing_cycle,
        'amount_kes', v_pay.amount_kes,
        'period_end', v_new_end
      )
    )
    ON CONFLICT (idempotency_key) DO NOTHING;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'billing ledger write failed for payment %: %', v_pay.id, SQLERRM;
  END;

  RETURN jsonb_build_object(
    'outcome',            'activated',
    'payment_id',         v_pay.id,
    'subscription_id',    v_sub.id,
    'user_id',            v_pay.user_id,
    'current_period_end', v_new_end
  );
END;
$function$;

COMMIT;
