-- =============================================================================
-- 20261120000000_phase_a_subscription_expand.sql
--
-- Phase A (Step 1 of 3): Strictly additive, backward-compatible schema expansion
-- for the centralized subscription, entitlements, billing ledger, and credit
-- architecture.
--
-- Compatibility guarantees:
--   * No existing columns are dropped or renamed.
--   * No cross-column CHECK constraints that would reject in-flight old app
--     lambdas (e.g. legacy status='free' + is_admin_override=true or legacy
--     'trial' plan rows) are added yet — those are validated in Phase E.
--   * Existing 'trial' plan row remains active for legacy callers until Phase F.
--   * Uses lock_timeout = '5s' to prevent long metadata waits on busy tables.
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

-- ─── 1. Expand public.subscription_plans ─────────────────────────────────────

ALTER TABLE public.subscription_plans
  ADD COLUMN IF NOT EXISTS tier_rank                integer     NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS max_rooms_per_shop       integer     NOT NULL DEFAULT 5,
  ADD COLUMN IF NOT EXISTS max_categories_per_owner integer     NOT NULL DEFAULT 10,
  ADD COLUMN IF NOT EXISTS features                 jsonb       NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS is_self_service          boolean     NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS archived_at              timestamptz,
  ADD COLUMN IF NOT EXISTS updated_at               timestamptz NOT NULL DEFAULT now();

CREATE OR REPLACE FUNCTION public.touch_subscription_plans_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_subscription_plans_updated_at ON public.subscription_plans;
CREATE TRIGGER trg_subscription_plans_updated_at
  BEFORE UPDATE ON public.subscription_plans
  FOR EACH ROW
  EXECUTE FUNCTION public.touch_subscription_plans_updated_at();

-- Seed canonical 'free' plan by copying live limits from the existing legacy
-- 'trial' row so canonical Free matches production configuration with zero drift.
-- (Preserves legacy 'trial' row for old code until Phase F.)
INSERT INTO public.subscription_plans (
  name,
  display_name,
  price_kes,
  annual_discount_pct,
  trial_days,
  tier_rank,
  max_shops,
  max_products_per_shop,
  max_staff_per_shop,
  max_sales_per_month,
  max_rooms_per_shop,
  max_categories_per_owner,
  features,
  is_self_service,
  is_active
)
SELECT
  'free',
  COALESCE(t.display_name, 'Free'),
  0,
  0,
  0,
  0,
  COALESCE(t.max_shops, 1),
  COALESCE(t.max_products_per_shop, 50),
  COALESCE(t.max_staff_per_shop, 2),
  COALESCE(t.max_sales_per_month, 100),
  5,
  10,
  '{"reports":false,"activity_log":false,"customer_debt_tracking":false,"data_export":false,"multi_shop":false,"priority_support":false}'::jsonb,
  true,
  true
FROM (SELECT 1) AS _one
LEFT JOIN public.subscription_plans t ON t.name = 'trial'
ON CONFLICT (name) DO UPDATE SET
  tier_rank                = EXCLUDED.tier_rank,
  max_rooms_per_shop       = EXCLUDED.max_rooms_per_shop,
  max_categories_per_owner = EXCLUDED.max_categories_per_owner,
  features                 = CASE
                               WHEN public.subscription_plans.features = '{}'::jsonb
                               THEN EXCLUDED.features
                               ELSE public.subscription_plans.features
                             END,
  is_self_service          = true;

-- Transitional Phase A–D sync: if an admin edits the legacy 'trial' Free card
-- in /admin/subscriptions, keep the canonical 'free' row's limits aligned.
CREATE OR REPLACE FUNCTION public.sync_legacy_trial_plan_to_free()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  UPDATE public.subscription_plans
     SET display_name             = NEW.display_name,
         max_shops                = NEW.max_shops,
         max_products_per_shop    = NEW.max_products_per_shop,
         max_staff_per_shop       = NEW.max_staff_per_shop,
         max_sales_per_month      = NEW.max_sales_per_month,
         max_rooms_per_shop       = NEW.max_rooms_per_shop,
         max_categories_per_owner = NEW.max_categories_per_owner
   WHERE name = 'free';
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_sync_legacy_trial_to_free_plan ON public.subscription_plans;
CREATE TRIGGER trg_sync_legacy_trial_to_free_plan
  AFTER UPDATE ON public.subscription_plans
  FOR EACH ROW
  WHEN (NEW.name = 'trial')
  EXECUTE FUNCTION public.sync_legacy_trial_plan_to_free();

-- Populate metadata on existing plans without overwriting admin-edited prices/limits
UPDATE public.subscription_plans
   SET tier_rank                = 0,
       max_rooms_per_shop       = 5,
       max_categories_per_owner = 10,
       features                 = CASE WHEN features = '{}'::jsonb
                                       THEN '{"reports":false,"activity_log":false,"customer_debt_tracking":false,"data_export":false,"multi_shop":false,"priority_support":false}'::jsonb
                                       ELSE features END,
       is_self_service          = true
 WHERE name = 'trial';

UPDATE public.subscription_plans
   SET tier_rank                = 10,
       max_rooms_per_shop       = 999999,
       max_categories_per_owner = 999999,
       features                 = CASE WHEN features = '{}'::jsonb
                                       THEN '{"reports":true,"activity_log":true,"customer_debt_tracking":true,"data_export":true,"multi_shop":true,"priority_support":false}'::jsonb
                                       ELSE features END,
       is_self_service          = true
 WHERE name = 'pro';

UPDATE public.subscription_plans
   SET tier_rank                = 20,
       max_rooms_per_shop       = 999999,
       max_categories_per_owner = 999999,
       features                 = CASE WHEN features = '{}'::jsonb
                                       THEN '{"reports":true,"activity_log":true,"customer_debt_tracking":true,"data_export":true,"multi_shop":true,"priority_support":true}'::jsonb
                                       ELSE features END,
       is_self_service          = true
 WHERE name = 'ultra_pro';

UPDATE public.subscription_plans
   SET tier_rank                = 100,
       max_rooms_per_shop       = 999999,
       max_categories_per_owner = 999999,
       features                 = CASE WHEN features = '{}'::jsonb
                                       THEN '{"reports":true,"activity_log":true,"customer_debt_tracking":true,"data_export":true,"multi_shop":true,"priority_support":true}'::jsonb
                                       ELSE features END,
       is_self_service          = false
 WHERE name = 'free_forever';

-- Ensure authenticated users can also read their own assigned plan even if archived
DROP POLICY IF EXISTS "users can view own assigned plan" ON public.subscription_plans;
CREATE POLICY "users can view own assigned plan"
  ON public.subscription_plans FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.subscriptions s
      WHERE s.plan_id = public.subscription_plans.id
        AND s.user_id = auth.uid()
    )
  );

-- ─── 2. Expand public.subscriptions ──────────────────────────────────────────

ALTER TABLE public.subscriptions
  ADD COLUMN IF NOT EXISTS pending_plan_id       uuid        REFERENCES public.subscription_plans(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS pending_billing_cycle text        CHECK (pending_billing_cycle IS NULL OR pending_billing_cycle IN ('monthly', 'annual')),
  ADD COLUMN IF NOT EXISTS trial_started_at      timestamptz,
  ADD COLUMN IF NOT EXISTS current_period_start  timestamptz,
  ADD COLUMN IF NOT EXISTS grace_ends_at         timestamptz,
  ADD COLUMN IF NOT EXISTS cancel_at_period_end  boolean     NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS cancelled_at          timestamptz,
  ADD COLUMN IF NOT EXISTS suspended_at          timestamptz,
  ADD COLUMN IF NOT EXISTS suspension_reason     text,
  ADD COLUMN IF NOT EXISTS period_paid_kes       integer     NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS credit_balance_kes    integer     NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS custom_limits         jsonb,
  ADD COLUMN IF NOT EXISTS version               integer     NOT NULL DEFAULT 1;

-- Widen subscriptions.status CHECK constraint to support all lifecycle states
-- while keeping legacy values valid during rolling deploy.
DO $$
DECLARE
  v_con text;
BEGIN
  FOR v_con IN
    SELECT c.conname
      FROM pg_constraint c
     WHERE c.conrelid = 'public.subscriptions'::regclass
       AND c.contype = 'c'
       AND pg_get_constraintdef(c.oid) ILIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE public.subscriptions DROP CONSTRAINT %I', v_con);
  END LOOP;
END $$;

ALTER TABLE public.subscriptions
  ADD CONSTRAINT subscriptions_status_check
  CHECK (status IN (
    'free',
    'trial',
    'active',
    'cancelled',
    'past_due',
    'grace_period',
    'expired',
    'suspended',
    'admin_override'
  )) NOT VALID;
-- Validated non-blockingly in 20261120000100_phase_a_concurrent_indexes.sql (SHARE UPDATE EXCLUSIVE)

-- ─── 3. Expand public.mpesa_payments & decouple FK deletion ──────────────────

ALTER TABLE public.mpesa_payments
  ADD COLUMN IF NOT EXISTS account_ref          uuid,
  ADD COLUMN IF NOT EXISTS idempotency_key      uuid,
  ADD COLUMN IF NOT EXISTS target_plan_id       uuid        REFERENCES public.subscription_plans(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS intent_type          text        NOT NULL DEFAULT 'new'
    CHECK (intent_type IN ('new','renewal','upgrade','downgrade_renewal','trial_conversion')),
  ADD COLUMN IF NOT EXISTS list_price_kes       integer,
  ADD COLUMN IF NOT EXISTS proration_credit_kes integer     NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS phone_sha256         text,
  ADD COLUMN IF NOT EXISTS hold_reason          text,
  ADD COLUMN IF NOT EXISTS verification_source  text
    CHECK (verification_source IS NULL OR verification_source IN ('daraja_stk_query','admin_manual_verified')),
  ADD COLUMN IF NOT EXISTS verify_attempts      integer     NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS callback_payload     jsonb;

-- Widen mpesa_payments.status CHECK to include 'held' and 'refunded'
DO $$
DECLARE
  v_con text;
BEGIN
  FOR v_con IN
    SELECT c.conname
      FROM pg_constraint c
     WHERE c.conrelid = 'public.mpesa_payments'::regclass
       AND c.contype = 'c'
       AND pg_get_constraintdef(c.oid) ILIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE public.mpesa_payments DROP CONSTRAINT %I', v_con);
  END LOOP;
END $$;

ALTER TABLE public.mpesa_payments
  ADD CONSTRAINT mpesa_payments_status_check
  CHECK (status IN ('pending','completed','failed','cancelled','held','refunded'))
  NOT VALID;
-- Validated non-blockingly in 20261120000100_phase_a_concurrent_indexes.sql

-- Make user_id nullable and switch user_id / subscription_id FKs to ON DELETE SET NULL
-- so financial payment records survive auth.users deletion (preserved via account_ref).
ALTER TABLE public.mpesa_payments
  ALTER COLUMN user_id DROP NOT NULL;

DO $$
DECLARE
  v_con text;
BEGIN
  FOR v_con IN
    SELECT c.conname
      FROM pg_constraint c
     WHERE c.conrelid = 'public.mpesa_payments'::regclass
       AND c.contype = 'f'
       AND (
         c.confrelid = 'auth.users'::regclass
         OR c.confrelid = 'public.subscriptions'::regclass
       )
  LOOP
    EXECUTE format('ALTER TABLE public.mpesa_payments DROP CONSTRAINT %I', v_con);
  END LOOP;
END $$;

ALTER TABLE public.mpesa_payments
  ADD CONSTRAINT mpesa_payments_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE SET NULL NOT VALID,
  ADD CONSTRAINT mpesa_payments_subscription_id_fkey
    FOREIGN KEY (subscription_id) REFERENCES public.subscriptions(id) ON DELETE SET NULL NOT VALID;
-- Validated non-blockingly in 20261120000100_phase_a_concurrent_indexes.sql

-- Unconditional DELETE protection on mpesa_payments (H-02): payment history
-- must never be erased even by service_role or admin cleanup scripts.
CREATE OR REPLACE FUNCTION public.prevent_mpesa_payments_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'mpesa_payments financial records are append-only and cannot be deleted'
    USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_mpesa_payments_delete ON public.mpesa_payments;
CREATE TRIGGER trg_prevent_mpesa_payments_delete
  BEFORE DELETE ON public.mpesa_payments
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_mpesa_payments_delete();

-- Auto-populate account_ref on new inserts if caller omits it (legacy code compat)
CREATE OR REPLACE FUNCTION public.mpesa_payments_default_account_ref()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW.account_ref IS NULL AND NEW.user_id IS NOT NULL THEN
    NEW.account_ref := NEW.user_id;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_mpesa_payments_default_account_ref ON public.mpesa_payments;
CREATE TRIGGER trg_mpesa_payments_default_account_ref
  BEFORE INSERT ON public.mpesa_payments
  FOR EACH ROW
  EXECUTE FUNCTION public.mpesa_payments_default_account_ref();

-- ─── 4. Expand public.shops and public.sales (additive only) ─────────────────

-- C-01: Use ON DELETE SET NULL during Phase A so existing DELETE /api/account/delete
-- and admin deleteUser() continue working without FK violations before Phase B
-- deploys prepare_account_closure().
ALTER TABLE public.shops
  ADD COLUMN IF NOT EXISTS billing_owner_id uuid;

ALTER TABLE public.shops
  DROP CONSTRAINT IF EXISTS shops_billing_owner_id_fkey;

ALTER TABLE public.shops
  ADD CONSTRAINT shops_billing_owner_id_fkey
  FOREIGN KEY (billing_owner_id) REFERENCES auth.users(id) ON DELETE SET NULL NOT VALID;
-- Validated non-blockingly in 20261120000100_phase_a_concurrent_indexes.sql

ALTER TABLE public.sales
  ADD COLUMN IF NOT EXISTS recorded_at timestamptz DEFAULT now();

-- ─── 5. New Ledger & Eligibility Tables ──────────────────────────────────────

-- 5a. Trial eligibility tombstones (HMAC-SHA256 with server-only pepper)
CREATE TABLE IF NOT EXISTS public.trial_eligibility (
  id                    uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id               uuid        REFERENCES auth.users(id) ON DELETE SET NULL,
  email_hmac            text        NOT NULL,
  phone_hmac            text,
  pepper_version        smallint    NOT NULL DEFAULT 1,
  first_trial_plan_name text        NOT NULL,
  trial_started_at      timestamptz NOT NULL DEFAULT now(),
  trial_ends_at         timestamptz NOT NULL,
  expires_at            timestamptz NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.trial_eligibility ENABLE ROW LEVEL SECURITY;
-- No client SELECT/WRITE policies; accessed exclusively by service_role RPCs.

-- 5b. Immutable subscription lifecycle audit ledger
CREATE TABLE IF NOT EXISTS public.subscription_events (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_ref     uuid        NOT NULL,
  subscription_id uuid        REFERENCES public.subscriptions(id) ON DELETE SET NULL,
  user_id         uuid        REFERENCES auth.users(id) ON DELETE SET NULL,
  event_type      text        NOT NULL CHECK (event_type IN (
    'created',
    'trial_started',
    'payment_activated',
    'renewed',
    'credit_renewed',
    'upgraded',
    'downgrade_scheduled',
    'downgrade_applied',
    'cancelled',
    'reactivated',
    'entered_past_due',
    'entered_grace',
    'expired',
    'suspended',
    'unsuspended',
    'admin_override_granted',
    'admin_override_revoked',
    'admin_extended',
    'custom_limits_updated',
    'refund_recorded',
    'held_payment_reconciled',
    'billing_owner_transferred',
    'account_closed'
  )),
  from_status     text,
  to_status       text        NOT NULL,
  from_plan_id    uuid        REFERENCES public.subscription_plans(id) ON DELETE RESTRICT,
  to_plan_id      uuid        REFERENCES public.subscription_plans(id) ON DELETE RESTRICT,
  actor_type      text        NOT NULL CHECK (actor_type IN ('user','system','mpesa','admin')),
  actor_id        uuid,
  payment_id      uuid        REFERENCES public.mpesa_payments(id) ON DELETE RESTRICT,
  idempotency_key text        UNIQUE,
  metadata        jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.subscription_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "users can view own subscription events" ON public.subscription_events;
CREATE POLICY "users can view own subscription events"
  ON public.subscription_events FOR SELECT
  TO authenticated
  USING (user_id = auth.uid());

CREATE OR REPLACE FUNCTION public.prevent_subscription_events_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'subscription_events is append-only and cannot be deleted'
      USING ERRCODE = '42501';
  END IF;

  -- Permit ONLY PostgreSQL ON DELETE SET NULL nullification of user_id / subscription_id
  IF TG_OP = 'UPDATE'
     AND NEW.id              IS NOT DISTINCT FROM OLD.id
     AND NEW.account_ref     IS NOT DISTINCT FROM OLD.account_ref
     AND NEW.event_type      IS NOT DISTINCT FROM OLD.event_type
     AND NEW.from_status     IS NOT DISTINCT FROM OLD.from_status
     AND NEW.to_status       IS NOT DISTINCT FROM OLD.to_status
     AND NEW.from_plan_id    IS NOT DISTINCT FROM OLD.from_plan_id
     AND NEW.to_plan_id      IS NOT DISTINCT FROM OLD.to_plan_id
     AND NEW.actor_type      IS NOT DISTINCT FROM OLD.actor_type
     AND NEW.actor_id        IS NOT DISTINCT FROM OLD.actor_id
     AND NEW.payment_id      IS NOT DISTINCT FROM OLD.payment_id
     AND NEW.idempotency_key IS NOT DISTINCT FROM OLD.idempotency_key
     AND NEW.metadata        IS NOT DISTINCT FROM OLD.metadata
     AND NEW.created_at      IS NOT DISTINCT FROM OLD.created_at
     AND (NEW.user_id IS NULL OR NEW.user_id IS NOT DISTINCT FROM OLD.user_id)
     AND (NEW.subscription_id IS NULL OR NEW.subscription_id IS NOT DISTINCT FROM OLD.subscription_id)
     AND (
       (OLD.user_id IS NOT NULL AND NEW.user_id IS NULL)
       OR (OLD.subscription_id IS NOT NULL AND NEW.subscription_id IS NULL)
     )
  THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'subscription_events is append-only and cannot be modified'
    USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_subscription_events_mutation ON public.subscription_events;
CREATE TRIGGER trg_prevent_subscription_events_mutation
  BEFORE UPDATE OR DELETE ON public.subscription_events
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_subscription_events_mutation();

-- 5c. Billing invoices & receipts
CREATE SEQUENCE IF NOT EXISTS public.billing_invoice_seq START 1;

CREATE TABLE IF NOT EXISTS public.billing_invoices (
  id                   uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_number       text        NOT NULL UNIQUE,
  account_ref          uuid        NOT NULL,
  user_id              uuid        REFERENCES auth.users(id) ON DELETE SET NULL,
  subscription_id      uuid        REFERENCES public.subscriptions(id) ON DELETE SET NULL,
  payment_id           uuid        UNIQUE REFERENCES public.mpesa_payments(id) ON DELETE RESTRICT,
  plan_name            text        NOT NULL,
  plan_display_name    text        NOT NULL,
  billing_cycle        text        NOT NULL CHECK (billing_cycle IN ('monthly','annual')),
  period_start         timestamptz NOT NULL,
  period_end           timestamptz NOT NULL,
  subtotal_kes         integer     NOT NULL CHECK (subtotal_kes >= 0),
  credit_applied_kes   integer     NOT NULL DEFAULT 0 CHECK (credit_applied_kes >= 0),
  total_paid_kes       integer     NOT NULL CHECK (total_paid_kes >= 0),
  mpesa_receipt_number text,
  status               text        NOT NULL DEFAULT 'paid'
    CHECK (status IN ('paid','void','refunded','partially_refunded')),
  issued_at            timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.billing_invoices ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "users can view own billing invoices" ON public.billing_invoices;
CREATE POLICY "users can view own billing invoices"
  ON public.billing_invoices FOR SELECT
  TO authenticated
  USING (user_id = auth.uid());

CREATE OR REPLACE FUNCTION public.prevent_billing_invoices_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'billing_invoices is immutable and cannot be deleted'
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'UPDATE'
     AND NEW.id                 IS NOT DISTINCT FROM OLD.id
     AND NEW.invoice_number     IS NOT DISTINCT FROM OLD.invoice_number
     AND NEW.account_ref        IS NOT DISTINCT FROM OLD.account_ref
     AND NEW.payment_id         IS NOT DISTINCT FROM OLD.payment_id
     AND NEW.plan_name          IS NOT DISTINCT FROM OLD.plan_name
     AND NEW.plan_display_name  IS NOT DISTINCT FROM OLD.plan_display_name
     AND NEW.billing_cycle      IS NOT DISTINCT FROM OLD.billing_cycle
     AND NEW.period_start       IS NOT DISTINCT FROM OLD.period_start
     AND NEW.period_end         IS NOT DISTINCT FROM OLD.period_end
     AND NEW.subtotal_kes       IS NOT DISTINCT FROM OLD.subtotal_kes
     AND NEW.credit_applied_kes IS NOT DISTINCT FROM OLD.credit_applied_kes
     AND NEW.total_paid_kes     IS NOT DISTINCT FROM OLD.total_paid_kes
     AND NEW.issued_at          IS NOT DISTINCT FROM OLD.issued_at
     -- FKs may only transition NON-NULL -> NULL (ON DELETE SET NULL)
     AND (NEW.user_id IS NULL OR NEW.user_id IS NOT DISTINCT FROM OLD.user_id)
     AND (NEW.subscription_id IS NULL OR NEW.subscription_id IS NOT DISTINCT FROM OLD.subscription_id)
     -- Receipt number may only be backfilled from NULL -> non-NULL
     AND (
       NEW.mpesa_receipt_number IS NOT DISTINCT FROM OLD.mpesa_receipt_number
       OR (OLD.mpesa_receipt_number IS NULL AND NEW.mpesa_receipt_number IS NOT NULL)
     )
     -- Status may only progress from paid/partially_refunded
     AND (
       NEW.status = OLD.status
       OR (OLD.status = 'paid' AND NEW.status IN ('partially_refunded','refunded','void'))
       OR (OLD.status = 'partially_refunded' AND NEW.status = 'refunded')
     )
  THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'billing_invoices immutable fields cannot be modified'
    USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_billing_invoices_mutation ON public.billing_invoices;
CREATE TRIGGER trg_prevent_billing_invoices_mutation
  BEFORE UPDATE OR DELETE ON public.billing_invoices
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_billing_invoices_mutation();

-- 5d. Billing refunds ledger
CREATE TABLE IF NOT EXISTS public.billing_refunds (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_ref        uuid        NOT NULL,
  payment_id         uuid        NOT NULL REFERENCES public.mpesa_payments(id) ON DELETE RESTRICT,
  invoice_id         uuid        REFERENCES public.billing_invoices(id) ON DELETE RESTRICT,
  user_id            uuid        REFERENCES auth.users(id) ON DELETE SET NULL,
  amount_kes         integer     NOT NULL CHECK (amount_kes > 0),
  reason             text        NOT NULL,
  mpesa_reversal_ref text        UNIQUE,
  status             text        NOT NULL DEFAULT 'requested'
    CHECK (status IN ('requested','approved','completed','rejected')),
  entitlement_action text        NOT NULL
    CHECK (entitlement_action IN ('none','revoke_period','shorten_period')),
  requested_by       uuid        REFERENCES auth.users(id) ON DELETE SET NULL,
  approved_by        uuid        REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  completed_at       timestamptz
);

ALTER TABLE public.billing_refunds ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "users can view own billing refunds" ON public.billing_refunds;
CREATE POLICY "users can view own billing refunds"
  ON public.billing_refunds FOR SELECT
  TO authenticated
  USING (user_id = auth.uid());

CREATE OR REPLACE FUNCTION public.prevent_billing_refunds_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'billing_refunds is immutable and cannot be deleted'
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'UPDATE'
     AND NEW.id                 IS NOT DISTINCT FROM OLD.id
     AND NEW.account_ref        IS NOT DISTINCT FROM OLD.account_ref
     AND NEW.payment_id         IS NOT DISTINCT FROM OLD.payment_id
     AND NEW.invoice_id         IS NOT DISTINCT FROM OLD.invoice_id
     AND NEW.amount_kes         IS NOT DISTINCT FROM OLD.amount_kes
     AND NEW.reason             IS NOT DISTINCT FROM OLD.reason
     AND NEW.entitlement_action IS NOT DISTINCT FROM OLD.entitlement_action
     AND NEW.created_at         IS NOT DISTINCT FROM OLD.created_at
     AND (NEW.user_id IS NULL OR NEW.user_id IS NOT DISTINCT FROM OLD.user_id)
     AND (NEW.requested_by IS NULL OR NEW.requested_by IS NOT DISTINCT FROM OLD.requested_by)
     -- approved_by may be nullified via ON DELETE SET NULL, or set once when not rejected
     AND (
       NEW.approved_by IS NULL
       OR NEW.approved_by IS NOT DISTINCT FROM OLD.approved_by
       OR (OLD.approved_by IS NULL AND OLD.status <> 'rejected')
     )
     -- Reversal reference & completion timestamp may NEVER be populated on rejected refunds (M-04)
     AND (
       NEW.mpesa_reversal_ref IS NOT DISTINCT FROM OLD.mpesa_reversal_ref
       OR (
         OLD.mpesa_reversal_ref IS NULL
         AND NEW.mpesa_reversal_ref IS NOT NULL
         AND OLD.status <> 'rejected'
         AND NEW.status IN ('approved','completed')
       )
     )
     AND (
       NEW.completed_at IS NOT DISTINCT FROM OLD.completed_at
       OR (
         OLD.completed_at IS NULL
         AND NEW.completed_at IS NOT NULL
         AND OLD.status <> 'rejected'
         AND NEW.status = 'completed'
       )
     )
     AND (
       NEW.status = OLD.status
       OR (OLD.status = 'requested' AND NEW.status IN ('approved','rejected','completed'))
       OR (OLD.status = 'approved'  AND NEW.status IN ('completed','rejected'))
     )
  THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'billing_refunds immutable fields cannot be modified'
    USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_billing_refunds_mutation ON public.billing_refunds;
CREATE TRIGGER trg_prevent_billing_refunds_mutation
  BEFORE UPDATE OR DELETE ON public.billing_refunds
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_billing_refunds_mutation();

-- 5e. Append-only double-entry billing credit ledger
--     INVARIANT: subscriptions.credit_balance_kes = SUM(delta_kes)
CREATE TABLE IF NOT EXISTS public.billing_credit_ledger (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_ref       uuid        NOT NULL,
  user_id           uuid        REFERENCES auth.users(id) ON DELETE SET NULL,
  subscription_id   uuid        REFERENCES public.subscriptions(id) ON DELETE SET NULL,
  delta_kes         integer     NOT NULL CHECK (delta_kes <> 0),
  balance_after_kes integer     NOT NULL CHECK (balance_after_kes >= 0),
  entry_type        text        NOT NULL CHECK (entry_type IN (
    'proration_credit',
    'upgrade_debit',
    'renewal_debit',
    'overpayment_credit',
    'late_reconciled_credit',
    'refund_debit',
    'admin_adjustment'
  )),
  payment_id        uuid        REFERENCES public.mpesa_payments(id) ON DELETE RESTRICT,
  invoice_id        uuid        REFERENCES public.billing_invoices(id) ON DELETE RESTRICT,
  refund_id         uuid        REFERENCES public.billing_refunds(id) ON DELETE RESTRICT,
  idempotency_key   text        NOT NULL UNIQUE,
  reason            text        NOT NULL,
  metadata          jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at        timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.billing_credit_ledger ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "users can view own billing credit ledger" ON public.billing_credit_ledger;
CREATE POLICY "users can view own billing credit ledger"
  ON public.billing_credit_ledger FOR SELECT
  TO authenticated
  USING (user_id = auth.uid());

CREATE OR REPLACE FUNCTION public.prevent_billing_credit_ledger_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'billing_credit_ledger is append-only and cannot be deleted'
      USING ERRCODE = '42501';
  END IF;

  -- Strictly permit ONLY ON DELETE SET NULL nullification of user_id / subscription_id;
  -- every financial and audit column must remain byte-for-byte identical.
  IF TG_OP = 'UPDATE'
     AND NEW.id                IS NOT DISTINCT FROM OLD.id
     AND NEW.account_ref       IS NOT DISTINCT FROM OLD.account_ref
     AND NEW.delta_kes         IS NOT DISTINCT FROM OLD.delta_kes
     AND NEW.balance_after_kes IS NOT DISTINCT FROM OLD.balance_after_kes
     AND NEW.entry_type        IS NOT DISTINCT FROM OLD.entry_type
     AND NEW.payment_id        IS NOT DISTINCT FROM OLD.payment_id
     AND NEW.invoice_id        IS NOT DISTINCT FROM OLD.invoice_id
     AND NEW.refund_id         IS NOT DISTINCT FROM OLD.refund_id
     AND NEW.idempotency_key   IS NOT DISTINCT FROM OLD.idempotency_key
     AND NEW.reason            IS NOT DISTINCT FROM OLD.reason
     AND NEW.metadata          IS NOT DISTINCT FROM OLD.metadata
     AND NEW.created_at        IS NOT DISTINCT FROM OLD.created_at
     AND (NEW.user_id IS NULL OR NEW.user_id IS NOT DISTINCT FROM OLD.user_id)
     AND (NEW.subscription_id IS NULL OR NEW.subscription_id IS NOT DISTINCT FROM OLD.subscription_id)
     AND (
       (OLD.user_id IS NOT NULL AND NEW.user_id IS NULL)
       OR (OLD.subscription_id IS NOT NULL AND NEW.subscription_id IS NULL)
     )
  THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'billing_credit_ledger is append-only and cannot be modified'
    USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_billing_credit_ledger_mutation ON public.billing_credit_ledger;
CREATE TRIGGER trg_prevent_billing_credit_ledger_mutation
  BEFORE UPDATE OR DELETE ON public.billing_credit_ledger
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_billing_credit_ledger_mutation();

-- ─── 6. Parameterized Retention Policy (pending Kenyan legal/tax validation) ─

CREATE TABLE IF NOT EXISTS public.app_settings (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.app_settings ENABLE ROW LEVEL SECURITY;

INSERT INTO public.app_settings (key, value)
VALUES (
  'retention_policy',
  '{
    "trial_email_months": 24,
    "trial_phone_days": 90,
    "trial_phone_max_per_12m": 2,
    "financial_records_years": 7,
    "pii_mask_on_closure": true,
    "block_closure_with_credit": true,
    "legal_review_status": "pending_kenyan_counsel_validation"
  }'::jsonb
)
ON CONFLICT (key) DO NOTHING;

-- ─── 7. Explicit Privilege Lockdown (Defense-in-Depth Alongside RLS) ─────────

REVOKE INSERT, UPDATE, DELETE ON public.subscriptions         FROM PUBLIC, anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.subscription_plans    FROM PUBLIC, anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.mpesa_payments        FROM PUBLIC, anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.subscription_events   FROM PUBLIC, anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.billing_invoices      FROM PUBLIC, anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.billing_refunds       FROM PUBLIC, anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.billing_credit_ledger FROM PUBLIC, anon, authenticated;
REVOKE ALL                    ON public.trial_eligibility     FROM PUBLIC, anon, authenticated;
REVOKE ALL                    ON SEQUENCE public.billing_invoice_seq FROM PUBLIC, anon, authenticated;

GRANT SELECT ON public.subscriptions         TO authenticated;
GRANT SELECT ON public.subscription_plans    TO anon, authenticated;
GRANT SELECT ON public.mpesa_payments        TO authenticated;
GRANT SELECT ON public.subscription_events   TO authenticated;
GRANT SELECT ON public.billing_invoices      TO authenticated;
GRANT SELECT ON public.billing_refunds       TO authenticated;
GRANT SELECT ON public.billing_credit_ledger TO authenticated;

GRANT ALL ON public.trial_eligibility,
             public.subscription_events,
             public.billing_invoices,
             public.billing_refunds,
             public.billing_credit_ledger
  TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.billing_invoice_seq TO service_role;

COMMIT;
