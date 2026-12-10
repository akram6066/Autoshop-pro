-- get_supplier_product_summary: "what have I bought from this supplier?"
--
-- One row per product (or per size) that has appeared on this supplier's purchases:
--   qty_received  units that actually ARRIVED (not just ordered)
--   spent         what those units cost, net of the line discount (proportional if only part arrived)
--   on_order      units still expected (ordered / partly received)
--   orders        how many purchases brought at least one unit
--   last_unit_cost / last_bought   the most recent received price and date
--   cost_unknown_qty   received units that were saved with no cost (they add 0 to `spent`)
--
-- Read-only and owner-only (SECURITY DEFINER because purchase tables have no client write
-- access and the product join must not leak other shops). Cancelled and draft purchases never
-- count as bought. A product that was later deleted is shown as "Removed product".
-- Rollback: DROP FUNCTION public.get_supplier_product_summary(uuid, uuid);

BEGIN;

CREATE OR REPLACE FUNCTION public.get_supplier_product_summary(p_shop_id uuid, p_supplier_id uuid)
RETURNS TABLE (
  product_id uuid,
  variant_id uuid,
  product_name text,
  size text,
  sku text,
  qty_received bigint,
  spent numeric,
  on_order bigint,
  orders bigint,
  last_unit_cost numeric,
  last_bought date,
  cost_unknown_qty bigint
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501'; END IF;
  IF p_shop_id IS NULL OR p_supplier_id IS NULL OR NOT public.is_shop_owner(p_shop_id) THEN
    RAISE EXCEPTION 'Only owners can view supplier purchases' USING ERRCODE = '42501';
  END IF;
  -- The supplier must belong to the shop that was checked above.
  IF NOT EXISTS (SELECT 1 FROM public.suppliers s WHERE s.id = p_supplier_id AND s.shop_id = p_shop_id) THEN
    RAISE EXCEPTION 'Supplier not found' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  WITH lines AS (
    SELECT i.product_id, i.variant_id, i.qty_expected, i.qty_received, i.unit_cost, i.line_total,
           o.id AS po_id, o.status,
           COALESCE(o.purchase_date, o.created_at::date) AS bought_on,
           o.created_at
      FROM public.po_items i
      JOIN public.purchase_orders o ON o.id = i.po_id
     WHERE o.shop_id = p_shop_id
       AND o.supplier_id = p_supplier_id
       AND o.status IN ('ordered', 'partial', 'received')
  ),
  agg AS (
    SELECT l.product_id, l.variant_id,
           COALESCE(sum(l.qty_received), 0)::bigint AS qty_received,
           COALESCE(sum(round(l.line_total * l.qty_received / l.qty_expected, 2)), 0) AS spent,
           COALESCE(sum(CASE WHEN l.status IN ('ordered', 'partial') THEN l.qty_expected - l.qty_received ELSE 0 END), 0)::bigint AS on_order,
           count(DISTINCT l.po_id) FILTER (WHERE l.qty_received > 0)::bigint AS orders,
           COALESCE(sum(l.qty_received) FILTER (WHERE l.unit_cost IS NULL), 0)::bigint AS cost_unknown_qty
      FROM lines l
     GROUP BY l.product_id, l.variant_id
  ),
  last_paid AS (
    SELECT DISTINCT ON (l.product_id, l.variant_id)
           l.product_id, l.variant_id, l.unit_cost, l.bought_on
      FROM lines l
     WHERE l.qty_received > 0
     ORDER BY l.product_id, l.variant_id, l.bought_on DESC, l.created_at DESC
  )
  SELECT a.product_id,
         a.variant_id,
         COALESCE(p.name, 'Removed product'),
         COALESCE(v.size, p.size),
         COALESCE(v.sku, p.sku),
         a.qty_received,
         a.spent,
         a.on_order,
         a.orders,
         lp.unit_cost,
         lp.bought_on,
         a.cost_unknown_qty
    FROM agg a
    LEFT JOIN public.products p ON p.id = a.product_id AND p.shop_id = p_shop_id
    LEFT JOIN public.product_variants v ON v.id = a.variant_id
    LEFT JOIN last_paid lp ON lp.product_id IS NOT DISTINCT FROM a.product_id
                          AND lp.variant_id IS NOT DISTINCT FROM a.variant_id
   ORDER BY a.qty_received DESC, COALESCE(p.name, 'Removed product');
END $$;

REVOKE ALL ON FUNCTION public.get_supplier_product_summary(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_supplier_product_summary(uuid, uuid) TO authenticated, service_role;

DO $$
BEGIN
  IF has_function_privilege('anon', 'public.get_supplier_product_summary(uuid, uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'get_supplier_product_summary is executable by anon';
  END IF;
END $$;

COMMIT;
