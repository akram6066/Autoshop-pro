-- record_received_purchase: save a purchase AND receive all of it, in ONE transaction.
--
-- Why
--   When an owner adds a product and says "I just bought it", the app must record a purchase
--   that is already received (stock + cost + what is owed). Doing that as two client calls
--   (save_purchase, then receive_purchase) can leave a half-recorded purchase if the second
--   call fails. This function does both inside a single transaction: either the purchase is
--   saved AND received, or nothing is written.
--
-- Rules
--   * It adds no new accounting logic: it calls the existing save_purchase and receive_purchase
--     (so every check in them applies: owner-only, shop/room/product scoping, limits, costs).
--   * Idempotent: the purchase id and receipt id come from the client. A retry of a call that
--     already completed returns the same purchase id and changes nothing (stock is not added twice).
--   * The status in p_purchase is ignored: it is always saved as 'ordered' and then received.
--
-- Rollback: DROP FUNCTION public.record_received_purchase(jsonb, jsonb, uuid);

BEGIN;

CREATE OR REPLACE FUNCTION public.record_received_purchase(p_purchase jsonb, p_items jsonb, p_receipt_id uuid)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_shop   uuid;
  v_id     uuid;
  v_status public.po_status;
  v_lines  jsonb;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501'; END IF;
  IF p_purchase IS NULL OR jsonb_typeof(p_purchase) <> 'object' THEN RAISE EXCEPTION 'Invalid purchase'; END IF;
  v_shop := public._parse_uuid(p_purchase->>'shop_id', 'Shop');
  IF v_shop IS NULL OR NOT public.is_shop_owner(v_shop) THEN
    RAISE EXCEPTION 'Only owners can record purchases' USING ERRCODE = '42501';
  END IF;
  v_id := public._parse_uuid(p_purchase->>'id', 'Purchase id');
  IF v_id IS NULL THEN RAISE EXCEPTION 'A purchase id is required'; END IF;
  IF p_receipt_id IS NULL THEN RAISE EXCEPTION 'A receipt id is required'; END IF;

  -- A previous attempt already finished: nothing more to do, and stock must not be added twice.
  SELECT status INTO v_status FROM public.purchase_orders WHERE id = v_id AND shop_id = v_shop;
  IF FOUND AND v_status = 'received' THEN RETURN v_id; END IF;

  v_id := public.save_purchase(jsonb_set(p_purchase, '{status}', '"ordered"'), p_items);

  SELECT COALESCE(jsonb_agg(jsonb_build_object('item_id', i.id, 'quantity', i.qty_expected - i.qty_received)
                            ORDER BY i.id), '[]'::jsonb)
    INTO v_lines
    FROM public.po_items i
   WHERE i.po_id = v_id AND i.qty_expected - i.qty_received > 0;
  IF jsonb_array_length(v_lines) = 0 THEN RAISE EXCEPTION 'There is nothing to receive on this purchase'; END IF;

  PERFORM public.receive_purchase(v_shop, v_id, p_receipt_id, v_lines);
  RETURN v_id;
END $$;

REVOKE ALL ON FUNCTION public.record_received_purchase(jsonb, jsonb, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_received_purchase(jsonb, jsonb, uuid) TO authenticated, service_role;

DO $$
BEGIN
  IF has_function_privilege('anon', 'public.record_received_purchase(jsonb, jsonb, uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'record_received_purchase is executable by anon';
  END IF;
END $$;

COMMIT;
