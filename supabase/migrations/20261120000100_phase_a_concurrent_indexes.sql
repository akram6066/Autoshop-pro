-- =============================================================================
-- 20261120000100_phase_a_concurrent_indexes.sql
--
-- Phase A (Step 2 of 3): Non-blocking constraint validation (SHARE UPDATE
-- EXCLUSIVE) and concurrent indexes on live and new Phase A tables.
--
-- IMPORTANT: Intentionally NOT wrapped in BEGIN/COMMIT because PostgreSQL
-- forbids CREATE INDEX CONCURRENTLY inside an explicit transaction block,
-- and running VALIDATE CONSTRAINT outside the ADD CONSTRAINT transaction
-- guarantees no ACCESS EXCLUSIVE / SHARE ROW EXCLUSIVE lock is held during
-- table scans (H-03).
ALTER TABLE public.subscriptions VALIDATE CONSTRAINT subscriptions_status_check;
ALTER TABLE public.mpesa_payments VALIDATE CONSTRAINT mpesa_payments_status_check;
ALTER TABLE public.mpesa_payments VALIDATE CONSTRAINT mpesa_payments_user_id_fkey;
ALTER TABLE public.mpesa_payments VALIDATE CONSTRAINT mpesa_payments_subscription_id_fkey;
ALTER TABLE public.shops VALIDATE CONSTRAINT shops_billing_owner_id_fkey;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_subscriptions_active_expiry
  ON public.subscriptions (current_period_end)
  WHERE status IN ('active', 'cancelled') AND current_period_end IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_subscriptions_trial_expiry
  ON public.subscriptions (trial_ends_at)
  WHERE status = 'trial' AND trial_ends_at IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_subscriptions_grace_expiry
  ON public.subscriptions (grace_ends_at)
  WHERE status IN ('past_due', 'grace_period') AND grace_ends_at IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_subscriptions_status_updated
  ON public.subscriptions (status, updated_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_mpesa_reconcile_queue
  ON public.mpesa_payments (last_verify_at NULLS FIRST, created_at)
  WHERE status = 'pending' AND push_state = 'accepted';

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_mpesa_held_review
  ON public.mpesa_payments (created_at DESC)
  WHERE status = 'held';

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_mpesa_user_created
  ON public.mpesa_payments (user_id, created_at DESC)
  WHERE user_id IS NOT NULL;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_mpesa_idempotency_key
  ON public.mpesa_payments (idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_shops_billing_owner_id
  ON public.shops (billing_owner_id)
  WHERE billing_owner_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sales_shop_recorded_nonvoid
  ON public.sales (shop_id, recorded_at)
  WHERE status IS DISTINCT FROM 'voided';

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_trial_eligibility_email_hmac
  ON public.trial_eligibility (email_hmac, expires_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_trial_eligibility_phone_created
  ON public.trial_eligibility (phone_hmac, created_at DESC)
  WHERE phone_hmac IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_trial_eligibility_user_id
  ON public.trial_eligibility (user_id)
  WHERE user_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_subscription_events_sub_created
  ON public.subscription_events (subscription_id, created_at DESC)
  WHERE subscription_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_subscription_events_account_created
  ON public.subscription_events (account_ref, created_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_billing_invoices_user_issued
  ON public.billing_invoices (user_id, issued_at DESC)
  WHERE user_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_billing_invoices_account_issued
  ON public.billing_invoices (account_ref, issued_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_billing_refunds_payment_id
  ON public.billing_refunds (payment_id, created_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_billing_credit_ledger_sub_created
  ON public.billing_credit_ledger (subscription_id, created_at DESC)
  WHERE subscription_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_billing_credit_ledger_account_created
  ON public.billing_credit_ledger (account_ref, created_at DESC);
