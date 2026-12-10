BEGIN;

-- ============================================================
-- 20261114150000_mpesa_verification_and_expiry_race.sql
--
-- Follow-up to 20261114120000 (atomic payment confirmation). Three problems:
--
-- H1  Payment authenticity. process_mpesa_callback() trusted the callback
--     (authenticated only by a URL secret). Activation now requires proof from
--     Daraja itself: the application asks Daraja's STK Push Query for the
--     checkout request and passes the verified result to
--     confirm_mpesa_payment(). The database refuses to complete a payment
--     without a verified result code (outcome 'unverified'), so the gate is
--     enforced here, not only in application code. process_mpesa_callback()
--     is DROPPED so no ungated path remains.
--
-- M1  Expiry race. expire_stale_subscriptions() selected stale rows and then
--     updated each by user id without re-checking the row. A payment confirmed
--     between the two steps was overwritten with 'expired'. Every UPDATE now
--     repeats the staleness conditions, so a row renewed in the meantime no
--     longer matches and is skipped.
--
-- M2  Checkout-id correlation. A push whose response was lost (timeout, 5xx)
--     used to be marked 'failed' although Daraja may have accepted it, and a
--     lost checkout-id update left the payment unmatchable. mpesa_payments now
--     records how far the push got (push_state):
--       initiating  row written, push not answered yet (placeholder id)
--       accepted    Daraja answered and the real checkout id is stored
--       ambiguous   no usable answer: Daraja may or may not have sent a prompt
--       rejected    Daraja refused the request (nothing was sent)
--     An 'initiating' / 'ambiguous' payment stays 'pending'. If a VERIFIED
--     successful callback arrives for an id we do not know, it is matched to
--     the single unresolved payment with the same amount and phone.
--     At most one unresolved push per user is allowed, which stops duplicate
--     pushes on retry; stale ones are expired by expire_unresolved_mpesa_pushes().
--
-- Production impact: adds 4 nullable/defaulted columns (existing rows get
-- push_state = 'accepted'), one partial unique index, replaces one function,
-- adds three, drops one. No data is rewritten.
-- ============================================================

-- 20261114120000 must be applied first (receipt index and shop-plan trigger).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = 'uq_mpesa_payments_receipt') THEN
    RAISE EXCEPTION 'Precondition failed: apply 20261114120000_atomic_mpesa_payment_confirmation.sql first';
  END IF;
END $$;

-- ─── columns ─────────────────────────────────────────────────────────────────

ALTER TABLE public.mpesa_payments
  ADD COLUMN IF NOT EXISTS push_state text NOT NULL DEFAULT 'accepted'
    CHECK (push_state IN ('initiating', 'accepted', 'ambiguous', 'rejected')),
  ADD COLUMN IF NOT EXISTS verified_at          timestamptz,
  ADD COLUMN IF NOT EXISTS verified_result_code integer,
  ADD COLUMN IF NOT EXISTS last_verify_at       timestamptz;

-- One unresolved push per user: a retry cannot start a second STK push while
-- the first one may still be live. (Not time-based: expiry is explicit.)
CREATE UNIQUE INDEX IF NOT EXISTS uq_mpesa_one_unresolved_push_per_user
  ON public.mpesa_payments (user_id)
  WHERE status = 'pending' AND push_state IN ('initiating', 'ambiguous');

-- ─── no ungated confirmation path may remain ─────────────────────────────────

DROP FUNCTION IF EXISTS public.process_mpesa_callback(text, integer, text, text, numeric, text);

-- ─── confirm_mpesa_payment ───────────────────────────────────────────────────
--
-- p_verified_result_code  Daraja's STK Query ResultCode for this checkout id.
--                         NULL means "not verified": nothing is changed.
-- p_verified_merchant_request_id  MerchantRequestID from the same query.
-- p_receipt / p_amount / p_phone  From the callback, if there was one. They are
--                         NOT proof: they are only compared with what we
--                         stored. When all three are NULL (reconciliation
--                         without a callback) activation relies on the verified
--                         result alone; amount and phone are then the ones we
--                         sent in the push.
--
-- Outcomes: activated, failed_recorded, already_processed, unknown_payment,
--   unverified, invalid_callback, amount_mismatch, phone_mismatch,
--   merchant_mismatch, duplicate_receipt, subscription_mismatch,
--   plan_not_found, conflicting_result, ambiguous_candidates.
-- A rejected success leaves the payment 'pending' and annotates result_desc.
-- Unexpected errors RAISE and roll the whole confirmation back.

CREATE OR REPLACE FUNCTION public.confirm_mpesa_payment(
  p_checkout_request_id          text,
  p_verified_result_code         integer,
  p_verified_merchant_request_id text,
  p_result_desc                  text,
  p_receipt                      text,
  p_amount                       numeric,
  p_phone                        text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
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

  RETURN jsonb_build_object(
    'outcome',            'activated',
    'payment_id',         v_pay.id,
    'subscription_id',    v_sub.id,
    'user_id',            v_pay.user_id,
    'current_period_end', v_new_end
  );
END;
$$;

REVOKE ALL ON FUNCTION public.confirm_mpesa_payment(text, integer, text, text, text, numeric, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_mpesa_payment(text, integer, text, text, text, numeric, text)
  TO service_role;

-- ─── locate_mpesa_payment ────────────────────────────────────────────────────
-- Read-only: lets the application decide whether it is worth asking Daraja.
--   final       payment already decided: nothing to verify
--   verify      payment known and still open
--   candidates  id unknown, but an unresolved push with this amount and phone exists
--   unknown     nothing to match: do not call Daraja

CREATE OR REPLACE FUNCTION public.locate_mpesa_payment(
  p_checkout_request_id text,
  p_amount              numeric,
  p_phone               text
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_pay      public.mpesa_payments%ROWTYPE;
  v_cb_phone text := regexp_replace(COALESCE(p_phone, ''), '\D', '', 'g');
BEGIN
  SELECT * INTO v_pay
    FROM public.mpesa_payments
   WHERE checkout_request_id = p_checkout_request_id;

  IF FOUND THEN
    IF v_pay.status = 'completed'
       OR (v_pay.status IN ('failed', 'cancelled') AND v_pay.result_code IS NOT NULL) THEN
      RETURN jsonb_build_object('state', 'final', 'payment_id', v_pay.id);
    END IF;
    RETURN jsonb_build_object('state', 'verify', 'payment_id', v_pay.id);
  END IF;

  IF p_amount IS NOT NULL AND v_cb_phone <> '' AND EXISTS (
    SELECT 1 FROM public.mpesa_payments
     WHERE push_state IN ('initiating', 'ambiguous')
       AND (status = 'pending' OR (status = 'failed' AND result_code IS NULL))
       AND created_at > now() - interval '2 hours'
       AND amount_kes::numeric = p_amount
       AND regexp_replace(COALESCE(phone_number, ''), '\D', '', 'g') = v_cb_phone
  ) THEN
    RETURN jsonb_build_object('state', 'candidates');
  END IF;

  RETURN jsonb_build_object('state', 'unknown');
END;
$$;

REVOKE ALL ON FUNCTION public.locate_mpesa_payment(text, numeric, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.locate_mpesa_payment(text, numeric, text)
  TO service_role;

-- ─── expire_unresolved_mpesa_pushes ──────────────────────────────────────────
-- A push that never got an answer or a callback must not block a user forever.
-- It is marked failed LOCALLY (result_code stays NULL), so a very late, verified
-- callback can still be matched to it (see confirm_mpesa_payment).

CREATE OR REPLACE FUNCTION public.expire_unresolved_mpesa_pushes(
  p_user_id uuid    DEFAULT NULL,
  p_minutes integer DEFAULT 15
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_n integer;
BEGIN
  UPDATE public.mpesa_payments
     SET status      = 'failed',
         result_desc = 'expired: the M-Pesa request was never confirmed'
   WHERE status = 'pending'
     AND push_state IN ('initiating', 'ambiguous')
     AND created_at < now() - make_interval(mins => GREATEST(COALESCE(p_minutes, 15), 1))
     AND (p_user_id IS NULL OR user_id = p_user_id);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$$;

REVOKE ALL ON FUNCTION public.expire_unresolved_mpesa_pushes(uuid, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.expire_unresolved_mpesa_pushes(uuid, integer)
  TO service_role;

-- ─── M1: expire_stale_subscriptions without the lost-update race ─────────────
-- Same three rules as 064. The difference: each UPDATE repeats its conditions.
-- A subscription renewed by a payment after the candidate list was read no
-- longer matches (status 'active' and a future period end) and is left alone;
-- if the payment commits while this UPDATE waits on the row lock, PostgreSQL
-- re-checks the conditions against the new row version in READ COMMITTED.
-- Also pins search_path and revokes execution from public roles (the cron route
-- uses the service role; pg_cron runs as the owner).

CREATE OR REPLACE FUNCTION public.expire_stale_subscriptions()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_count integer := 0;
  r       RECORD;
BEGIN
  -- 1. Active subscriptions past current_period_end
  FOR r IN
    SELECT id FROM public.subscriptions
     WHERE status = 'active'
       AND current_period_end IS NOT NULL
       AND current_period_end < now()
       AND is_admin_override = false
  LOOP
    UPDATE public.subscriptions
       SET status = 'expired', updated_at = now()
     WHERE id = r.id
       AND status = 'active'
       AND current_period_end IS NOT NULL
       AND current_period_end < now()
       AND is_admin_override = false;
    IF FOUND THEN v_count := v_count + 1; END IF;
  END LOOP;

  -- 2. Paid-plan trials that ended more than 24 hours ago without payment
  FOR r IN
    SELECT s.id FROM public.subscriptions s
      JOIN public.subscription_plans sp ON sp.id = s.plan_id
     WHERE s.status = 'trial'
       AND s.trial_ends_at IS NOT NULL
       AND s.trial_ends_at < now() - INTERVAL '24 hours'
       AND sp.price_kes > 0
       AND s.is_admin_override = false
  LOOP
    UPDATE public.subscriptions AS s
       SET status = 'expired', updated_at = now()
      FROM public.subscription_plans sp
     WHERE s.id = r.id
       AND sp.id = s.plan_id
       AND s.status = 'trial'
       AND s.trial_ends_at IS NOT NULL
       AND s.trial_ends_at < now() - INTERVAL '24 hours'
       AND sp.price_kes > 0
       AND s.is_admin_override = false;
    IF FOUND THEN v_count := v_count + 1; END IF;
  END LOOP;

  -- 3. Cancelled subscriptions past current_period_end
  FOR r IN
    SELECT id FROM public.subscriptions
     WHERE status = 'cancelled'
       AND current_period_end IS NOT NULL
       AND current_period_end < now()
       AND is_admin_override = false
  LOOP
    UPDATE public.subscriptions
       SET status = 'expired', updated_at = now()
     WHERE id = r.id
       AND status = 'cancelled'
       AND current_period_end IS NOT NULL
       AND current_period_end < now()
       AND is_admin_override = false;
    IF FOUND THEN v_count := v_count + 1; END IF;
  END LOOP;

  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.expire_stale_subscriptions()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.expire_stale_subscriptions()
  TO service_role;

COMMIT;
