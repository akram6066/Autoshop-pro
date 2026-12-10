-- Per-shop switch: "I buy from suppliers and want to track purchases, costs and what I owe".
--
-- Why
--   Many shops only want Inventory + POS. Purchases, suppliers, supplier payments and costs are
--   noise for them. The owner can now turn the whole purchasing area off (and on again).
--
-- Rollout safety
--   * EXISTING shops keep purchasing ON (column added with DEFAULT true), so no current user
--     loses a screen or sees their menu change.
--   * NEW shops start OFF (the default is then switched to false), i.e. the simple mode.
--   * Turning it off HIDES the screens only. No purchase, supplier, payment or stock row is ever
--     deleted or changed, and turning it back on restores everything.
--
-- Server rules (the UI hides things, the database is what enforces them)
--   * Only an owner of the shop can change it (SECURITY DEFINER RPC; clients get no UPDATE
--     privilege on shops at all).
--   * It cannot be turned off while orders are still waiting for delivery (ordered / partial),
--     so a shop cannot hide an order it still has to receive.
--   * The RPC returns what is still owed to suppliers, so the UI can warn before hiding it.

BEGIN;

ALTER TABLE public.shops ADD COLUMN purchasing_enabled boolean NOT NULL DEFAULT true;
ALTER TABLE public.shops ALTER COLUMN purchasing_enabled SET DEFAULT false;

CREATE OR REPLACE FUNCTION public.set_shop_purchasing_enabled(p_shop_id uuid, p_enabled boolean)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_owed numeric;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501'; END IF;
  IF p_shop_id IS NULL OR p_enabled IS NULL OR NOT public.is_shop_owner(p_shop_id) THEN
    RAISE EXCEPTION 'Only owners can change this setting' USING ERRCODE = '42501';
  END IF;

  -- Serialise with anything else changing this shop's setting.
  PERFORM 1 FROM public.shops WHERE id = p_shop_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Shop not found' USING ERRCODE = '42501'; END IF;

  IF NOT p_enabled AND EXISTS (
       SELECT 1 FROM public.purchase_orders
        WHERE shop_id = p_shop_id AND status IN ('ordered', 'partial')) THEN
    RAISE EXCEPTION 'You still have orders waiting for delivery. Receive or cancel them before turning purchasing off.';
  END IF;

  -- What suppliers are still owed (same rule as get_supplier_summaries, never below zero per supplier).
  SELECT COALESCE(sum(GREATEST(0, x.bal)), 0) INTO v_owed
    FROM (
      SELECT COALESCE((SELECT sum(o.grand_total) FROM public.purchase_orders o
                        WHERE o.supplier_id = s.id AND o.status IN ('partial', 'received')), 0)
           + COALESCE((SELECT sum(b.amount) FROM public.supplier_opening_balances b
                        WHERE b.supplier_id = s.id AND b.voided_at IS NULL), 0)
           - COALESCE((SELECT sum(p.amount) FROM public.supplier_payments p WHERE p.supplier_id = s.id), 0) AS bal
        FROM public.suppliers s WHERE s.shop_id = p_shop_id
    ) x;

  UPDATE public.shops SET purchasing_enabled = p_enabled WHERE id = p_shop_id;
  RETURN jsonb_build_object('enabled', p_enabled, 'owed', v_owed);
END $$;

REVOKE ALL ON FUNCTION public.set_shop_purchasing_enabled(uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_shop_purchasing_enabled(uuid, boolean) TO authenticated, service_role;

-- Fail closed: clients still cannot write shops, and anon cannot call the function.
DO $$
BEGIN
  IF has_table_privilege('authenticated', 'public.shops', 'UPDATE')
     OR has_table_privilege('anon', 'public.shops', 'UPDATE')
     OR has_column_privilege('authenticated', 'public.shops', 'purchasing_enabled', 'UPDATE')
     OR has_column_privilege('anon', 'public.shops', 'purchasing_enabled', 'UPDATE') THEN
    RAISE EXCEPTION 'purchasing_enabled is writable from a client role';
  END IF;
  IF has_function_privilege('anon', 'public.set_shop_purchasing_enabled(uuid, boolean)', 'EXECUTE') THEN
    RAISE EXCEPTION 'set_shop_purchasing_enabled is executable by anon';
  END IF;
END $$;

COMMIT;

-- Rollback (manual): ALTER TABLE public.shops DROP COLUMN purchasing_enabled;
--                    DROP FUNCTION public.set_shop_purchasing_enabled(uuid, boolean);
