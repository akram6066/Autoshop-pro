-- Supplier opening balances ("old debt").
--
-- Problem
--   A supplier is only ever owed money through a purchase that has been received. A shop that
--   joins the app owing a supplier for earlier deliveries had no honest way to record it (the
--   only workaround was a fake purchase that also creates fake stock).
--
-- Change
--   1. public.supplier_opening_balances: dated, append-only entries. Corrections are a VOID
--      (voided_at / voided_by / void_reason), never an edit or a delete, so the history stays.
--   2. add_supplier_opening_balance(jsonb) / void_supplier_opening_balance(uuid, uuid, text):
--      owner-only SECURITY DEFINER RPCs. Add is idempotent (client id + payload fingerprint,
--      same contract as record_supplier_payment). Void refuses if payments already recorded
--      would leave the supplier overpaid.
--   3. Every function that computes a supplier balance now includes ACTIVE opening balances:
--        get_supplier_summaries   outstanding = purchases + opening - payments
--        record_supplier_payment  both overpayment caps (so old debt CAN be paid off)
--        save_purchase            the "would leave the supplier overpaid" check
--        delete_supplier          a supplier with opening balances cannot be deleted
--        admin_permanently_delete_shop  deletes the new table explicitly (like supplier_payments)
--      The three existing functions are patched in place from their LIVE definition, and each
--      patch asserts it replaced exactly the expected number of places: if a function has been
--      redefined differently, the migration aborts instead of silently skipping it.
--
-- No existing data is read or changed. No stock is touched. Reversible: see the bottom.

BEGIN;

-- ─── 1. Table ────────────────────────────────────────────────────────────────
CREATE TABLE public.supplier_opening_balances (
  id           uuid PRIMARY KEY,                -- client-supplied: the idempotency key
  shop_id      uuid NOT NULL REFERENCES public.shops(id) ON DELETE CASCADE,
  supplier_id  uuid NOT NULL REFERENCES public.suppliers(id) ON DELETE CASCADE,
  amount       numeric(14,2) NOT NULL CHECK (amount > 0 AND amount <= 999999999999.99),
  as_of        date NOT NULL DEFAULT current_date,
  note         text CHECK (char_length(note) <= 1000),
  created_by   uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  payload_hash text,
  voided_at    timestamptz,
  voided_by    uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  void_reason  text CHECK (char_length(void_reason) <= 500),
  CONSTRAINT chk_supplier_opening_finite CHECK (amount <> 'NaN'::numeric),
  CONSTRAINT chk_supplier_opening_void_reason CHECK (void_reason IS NULL OR voided_at IS NOT NULL)
);
CREATE INDEX idx_supplier_opening_supplier
  ON public.supplier_opening_balances (supplier_id) WHERE voided_at IS NULL;
CREATE INDEX idx_supplier_opening_shop ON public.supplier_opening_balances (shop_id);

ALTER TABLE public.supplier_opening_balances ENABLE ROW LEVEL SECURITY;
CREATE POLICY "owners read supplier opening balances" ON public.supplier_opening_balances
  FOR SELECT USING (public.is_shop_owner(shop_id));
REVOKE ALL ON public.supplier_opening_balances FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.supplier_opening_balances TO authenticated;
GRANT ALL ON public.supplier_opening_balances TO service_role;

-- ─── 2. add_supplier_opening_balance ─────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.add_supplier_opening_balance(p_entry jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  c_max      CONSTANT numeric := 999999999999.99;
  v_id       uuid;
  v_shop     uuid;
  v_supplier uuid;
  v_amount   numeric;
  v_as_of    date;
  v_note     text;
  v_hash     text;
  v_prev     record;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501'; END IF;
  IF p_entry IS NULL OR jsonb_typeof(p_entry) <> 'object' THEN RAISE EXCEPTION 'Invalid opening balance'; END IF;
  v_shop := public._parse_uuid(p_entry->>'shop_id', 'Shop');
  IF v_shop IS NULL OR NOT public.is_shop_owner(v_shop) THEN
    RAISE EXCEPTION 'Only owners can record what a supplier is owed' USING ERRCODE = '42501';
  END IF;
  v_id := public._parse_uuid(p_entry->>'id', 'Entry id');
  IF v_id IS NULL THEN RAISE EXCEPTION 'An entry id is required'; END IF;
  v_supplier := public._parse_uuid(p_entry->>'supplier_id', 'Supplier');
  v_amount := public._parse_money(p_entry->>'amount', 'Amount owed', 2, c_max, true);
  IF v_amount <= 0 THEN RAISE EXCEPTION 'The amount owed must be greater than zero'; END IF;
  BEGIN
    v_as_of := COALESCE(NULLIF(p_entry->>'as_of', '')::date, current_date);
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'The date is not valid';
  END;
  IF v_as_of > current_date THEN RAISE EXCEPTION 'The date cannot be in the future'; END IF;
  v_note := NULLIF(btrim(p_entry->>'note'), '');
  IF char_length(v_note) > 1000 THEN RAISE EXCEPTION 'Note is too long (max 1000 characters)'; END IF;
  v_hash := md5(concat_ws('|', v_supplier::text, v_amount::text,
                          COALESCE(NULLIF(p_entry->>'as_of', ''), ''), COALESCE(v_note, '')));

  -- Same lock as record_supplier_payment: serialise everything that moves one supplier's balance.
  PERFORM 1 FROM public.suppliers WHERE id = v_supplier AND shop_id = v_shop FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Supplier not found'; END IF;

  SELECT shop_id, supplier_id, payload_hash INTO v_prev
    FROM public.supplier_opening_balances WHERE id = v_id;
  IF FOUND THEN
    IF v_prev.shop_id = v_shop AND v_prev.supplier_id = v_supplier THEN
      IF v_prev.payload_hash IS NULL OR v_prev.payload_hash = v_hash THEN RETURN v_id; END IF;
      RAISE EXCEPTION 'This entry id was already used for a different amount. Reload to see what was recorded.'
        USING ERRCODE = '23505', DETAIL = 'idempotency_mismatch';
    END IF;
    RAISE EXCEPTION 'Sync conflict: this entry id is already used.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
  END IF;

  INSERT INTO public.supplier_opening_balances (id, shop_id, supplier_id, amount, as_of, note, created_by, payload_hash)
  VALUES (v_id, v_shop, v_supplier, v_amount, v_as_of, v_note, auth.uid(), v_hash);
  RETURN v_id;
END $$;

-- ─── 3. void_supplier_opening_balance ────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.void_supplier_opening_balance(
  p_shop_id uuid, p_entry_id uuid, p_reason text DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_e       record;
  v_reason  text := NULLIF(btrim(p_reason), '');
  v_balance numeric;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501'; END IF;
  IF p_shop_id IS NULL OR NOT public.is_shop_owner(p_shop_id) THEN
    RAISE EXCEPTION 'Only owners can change what a supplier is owed' USING ERRCODE = '42501';
  END IF;
  IF char_length(v_reason) > 500 THEN RAISE EXCEPTION 'Reason is too long (max 500 characters)'; END IF;

  SELECT supplier_id INTO v_e FROM public.supplier_opening_balances
   WHERE id = p_entry_id AND shop_id = p_shop_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Entry not found' USING ERRCODE = '42501'; END IF;

  PERFORM 1 FROM public.suppliers WHERE id = v_e.supplier_id AND shop_id = p_shop_id FOR UPDATE;

  -- Re-read under the lock (a concurrent void must not be applied twice).
  SELECT supplier_id, amount, voided_at INTO v_e FROM public.supplier_opening_balances
   WHERE id = p_entry_id AND shop_id = p_shop_id FOR UPDATE;
  IF v_e.voided_at IS NOT NULL THEN RETURN; END IF;  -- already voided: idempotent

  -- Same pool as save_purchase's overpayment check. Removing the entry must not leave the
  -- supplier overpaid by payments that were already recorded against it.
  SELECT COALESCE((SELECT sum(grand_total) FROM public.purchase_orders
                    WHERE supplier_id = v_e.supplier_id AND shop_id = p_shop_id
                      AND status IN ('ordered', 'partial', 'received')), 0)
       + COALESCE((SELECT sum(amount) FROM public.supplier_opening_balances
                    WHERE supplier_id = v_e.supplier_id AND voided_at IS NULL), 0)
       - v_e.amount
       - COALESCE((SELECT sum(amount) FROM public.supplier_payments WHERE supplier_id = v_e.supplier_id), 0)
    INTO v_balance;
  IF v_balance < 0 THEN
    RAISE EXCEPTION 'Payments already recorded for this supplier are more than what would remain owed. Reduce the payments first.';
  END IF;

  UPDATE public.supplier_opening_balances
     SET voided_at = now(), voided_by = auth.uid(), void_reason = v_reason
   WHERE id = p_entry_id AND shop_id = p_shop_id;
END $$;

REVOKE ALL ON FUNCTION public.add_supplier_opening_balance(jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.void_supplier_opening_balance(uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.add_supplier_opening_balance(jsonb) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.void_supplier_opening_balance(uuid, uuid, text) TO authenticated, service_role;

-- ─── 4. Balance now includes opening balances ───────────────────────────────
-- Same signature, so CREATE OR REPLACE keeps the grants. total_purchases stays "purchases
-- only"; the old debt is visible separately (the table) and counted in outstanding.
CREATE OR REPLACE FUNCTION public.get_supplier_summaries(p_shop_id uuid)
RETURNS TABLE(supplier_id uuid, total_purchases numeric, total_payments numeric, outstanding numeric, unpriced_lines integer)
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_shop_owner(p_shop_id) THEN
    RAISE EXCEPTION 'Only owners can view suppliers' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT s.id,
         COALESCE((SELECT sum(o.grand_total) FROM public.purchase_orders o
                    WHERE o.supplier_id = s.id AND o.status IN ('partial', 'received')), 0),
         COALESCE((SELECT sum(p.amount) FROM public.supplier_payments p WHERE p.supplier_id = s.id), 0),
         COALESCE((SELECT sum(o.grand_total) FROM public.purchase_orders o
                    WHERE o.supplier_id = s.id AND o.status IN ('partial', 'received')), 0)
         + COALESCE((SELECT sum(b.amount) FROM public.supplier_opening_balances b
                      WHERE b.supplier_id = s.id AND b.voided_at IS NULL), 0)
         - COALESCE((SELECT sum(p.amount) FROM public.supplier_payments p WHERE p.supplier_id = s.id), 0),
         COALESCE((SELECT count(*) FROM public.po_items i JOIN public.purchase_orders o ON o.id = i.po_id
                    WHERE o.supplier_id = s.id AND o.status IN ('partial', 'received') AND i.unit_cost IS NULL), 0)::integer
    FROM public.suppliers s WHERE s.shop_id = p_shop_id;
END $$;

-- Patch the other three functions from their live definition.
CREATE FUNCTION pg_temp.patch_fn(p_sig regprocedure, p_old text, p_new text, p_expected integer)
RETURNS void LANGUAGE plpgsql AS $f$
DECLARE
  v_def text := pg_get_functiondef(p_sig);
  v_n   integer := (length(v_def) - length(replace(v_def, p_old, ''))) / length(p_old);
BEGIN
  IF v_n <> p_expected THEN
    RAISE EXCEPTION 'patch % aborted: expected % occurrence(s) of the pattern, found %', p_sig, p_expected, v_n;
  END IF;
  EXECUTE replace(v_def, p_old, p_new);
END $f$;

-- record_supplier_payment: both overpayment caps (purchase-linked and general).
SELECT pg_temp.patch_fn(
  'public.record_supplier_payment(jsonb)'::regprocedure,
  '- COALESCE((SELECT sum(amount) FROM public.supplier_payments WHERE supplier_id = v_supplier), 0)',
  '+ COALESCE((SELECT sum(amount) FROM public.supplier_opening_balances WHERE supplier_id = v_supplier AND voided_at IS NULL), 0)
         - COALESCE((SELECT sum(amount) FROM public.supplier_payments WHERE supplier_id = v_supplier), 0)',
  2);

-- save_purchase: the "would leave the supplier overpaid" check.
SELECT pg_temp.patch_fn(
  'public.save_purchase(jsonb, jsonb)'::regprocedure,
  '- COALESCE((SELECT sum(amount) FROM public.supplier_payments WHERE supplier_id = v_supplier), 0)',
  '+ COALESCE((SELECT sum(amount) FROM public.supplier_opening_balances WHERE supplier_id = v_supplier AND voided_at IS NULL), 0)
         - COALESCE((SELECT sum(amount) FROM public.supplier_payments WHERE supplier_id = v_supplier), 0)',
  1);

-- delete_supplier: a supplier with an opening balance (even a voided one) has history.
SELECT pg_temp.patch_fn(
  'public.delete_supplier(uuid, uuid)'::regprocedure,
  'OR EXISTS (SELECT 1 FROM public.supplier_payments WHERE supplier_id = p_supplier_id)',
  'OR EXISTS (SELECT 1 FROM public.supplier_payments WHERE supplier_id = p_supplier_id)
     OR EXISTS (SELECT 1 FROM public.supplier_opening_balances WHERE supplier_id = p_supplier_id)',
  1);

-- admin_permanently_delete_shop deletes every shop-owned table explicitly (the cascade would
-- also work, but tests/db/adminShopDeleteFullChain pins "every FK into shops is handled").
SELECT pg_temp.patch_fn(
  'public.admin_permanently_delete_shop(uuid, uuid)'::regprocedure,
  'DELETE FROM public.supplier_payments WHERE shop_id = p_shop_id;',
  'DELETE FROM public.supplier_opening_balances WHERE shop_id = p_shop_id;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_counts := v_counts || jsonb_build_object(''supplier_opening_balances'', v_n);

  DELETE FROM public.supplier_payments WHERE shop_id = p_shop_id;',
  1);

-- ─── 5. Fail closed: the end state must be what we meant ─────────────────────
DO $$
DECLARE
  v_fn text;
BEGIN
  -- Table: no client writes of any kind.
  IF has_table_privilege('anon', 'public.supplier_opening_balances', 'SELECT')
     OR has_table_privilege('anon', 'public.supplier_opening_balances', 'INSERT')
     OR has_table_privilege('authenticated', 'public.supplier_opening_balances', 'INSERT')
     OR has_table_privilege('authenticated', 'public.supplier_opening_balances', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.supplier_opening_balances', 'DELETE')
     OR has_table_privilege('authenticated', 'public.supplier_opening_balances', 'TRUNCATE') THEN
    RAISE EXCEPTION 'supplier_opening_balances is writable (or readable by anon) from a client role';
  END IF;
  -- Functions: callable by signed-in users only, and every balance function sees the new table.
  IF has_function_privilege('anon', 'public.add_supplier_opening_balance(jsonb)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.void_supplier_opening_balance(uuid, uuid, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'opening balance functions are executable by anon';
  END IF;
  FOREACH v_fn IN ARRAY ARRAY['record_supplier_payment', 'save_purchase', 'get_supplier_summaries', 'delete_supplier', 'admin_permanently_delete_shop'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace
                      AND proname = v_fn AND prosrc LIKE '%supplier_opening_balances%') THEN
      RAISE EXCEPTION '% does not include supplier_opening_balances', v_fn;
    END IF;
  END LOOP;
END $$;

COMMIT;

-- Rollback (manual; only while no opening balances exist, otherwise the debt would vanish):
--   re-apply the previous definitions of get_supplier_summaries, record_supplier_payment,
--   save_purchase, delete_supplier and admin_permanently_delete_shop (earlier migrations), then
--   DROP FUNCTION add_supplier_opening_balance(jsonb), void_supplier_opening_balance(uuid, uuid, text);
--   DROP TABLE public.supplier_opening_balances;
