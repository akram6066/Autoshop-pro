-- ==============================================================================
-- 20261113143000_sales_history_search.sql
--
-- Adds server-side search (invoice number, product/variant SKU, product/variant
-- size) to public.get_sales_with_staff while keeping date filtering, shop
-- isolation, and pagination intact.
--
-- Prior definition: 20260808100000_add_sales_date_filters.sql
-- ==============================================================================

BEGIN;

-- Supporting indexes for shop-scoped sales pagination, invoice lookup, and
-- sale_items lookups from EXISTS predicates.
CREATE INDEX IF NOT EXISTS idx_sales_shop_created
  ON public.sales (shop_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_sales_shop_invoice_number
  ON public.sales (shop_id, invoice_number)
  WHERE invoice_number IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_sale_items_sale_id
  ON public.sale_items (sale_id);

-- Drop prior signatures so parameter defaults remain unambiguous.
DROP FUNCTION IF EXISTS public.get_sales_with_staff(uuid, int, int);
DROP FUNCTION IF EXISTS public.get_sales_with_staff(uuid, int, int, timestamptz, timestamptz);

CREATE OR REPLACE FUNCTION public.get_sales_with_staff(
  p_shop_id    uuid,
  p_offset     int DEFAULT 0,
  p_limit      int DEFAULT 25,
  p_start_date timestamptz DEFAULT NULL,
  p_end_date   timestamptz DEFAULT NULL,
  p_search     text DEFAULT NULL
)
RETURNS TABLE (
  id               uuid,
  total_amount     numeric,
  payment_method   text,
  created_at       timestamptz,
  staff_name       text,
  total_count      bigint,
  status           text,
  amount_paid      numeric,
  delivery_address text,
  invoice_number   text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_raw     text;
  v_like    text;
  v_id_raw  text;
  v_id_like text;
  v_offset  int;
  v_limit   int;
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.shop_members
    WHERE shop_id = p_shop_id AND user_id = auth.uid()
  ) THEN
    RAISE EXCEPTION 'Not authorized' USING ERRCODE = '42501';
  END IF;

  v_offset := GREATEST(0, COALESCE(p_offset, 0));
  v_limit  := LEAST(200, GREATEST(1, COALESCE(p_limit, 25)));
  v_raw    := NULLIF(btrim(COALESCE(p_search, '')), '');

  IF v_raw IS NOT NULL THEN
    -- Escape LIKE metacharacters so SKUs/sizes containing '_' or '%' match literally.
    v_like := '%' || replace(replace(replace(v_raw, '\', '\\'), '%', '\%'), '_', '\_') || '%';

    -- Match the fallback #XXXXXXXX invoice code only when explicitly prefixed with '#'
    -- or when the input looks like an 8+ character UUID prefix, preventing short
    -- numeric sizes (e.g. "14") from matching arbitrary UUIDs.
    IF v_raw LIKE '#%' THEN
      v_id_raw := NULLIF(ltrim(v_raw, '#'), '');
    ELSIF v_raw ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){0,4}$' THEN
      v_id_raw := v_raw;
    ELSE
      v_id_raw := NULL;
    END IF;

    IF v_id_raw IS NOT NULL THEN
      v_id_like := replace(replace(replace(v_id_raw, '\', '\\'), '%', '\%'), '_', '\_') || '%';
    END IF;
  END IF;

  RETURN QUERY
  SELECT
    s.id,
    s.total_amount,
    s.payment_method::text,
    s.created_at,
    COALESCE(p.full_name, 'Unknown') AS staff_name,
    COUNT(*) OVER ()                 AS total_count,
    s.status,
    s.amount_paid,
    s.delivery_address,
    s.invoice_number
  FROM public.sales s
  LEFT JOIN public.profiles p ON p.id = s.user_id
  WHERE s.shop_id = p_shop_id
    AND (p_start_date IS NULL OR s.created_at >= p_start_date)
    AND (p_end_date IS NULL OR s.created_at <= p_end_date)
    AND (
      v_raw IS NULL
      OR s.invoice_number ILIKE v_like ESCAPE '\'
      OR (v_id_like IS NOT NULL AND s.id::text ILIKE v_id_like ESCAPE '\')
      OR EXISTS (
        SELECT 1
        FROM public.sale_items si
        LEFT JOIN public.products pr ON pr.id = si.product_id
        LEFT JOIN public.product_variants pv ON pv.id = si.variant_id
        WHERE si.sale_id = s.id
          AND (
            pr.sku ILIKE v_like ESCAPE '\'
            OR pv.sku ILIKE v_like ESCAPE '\'
            OR pr.size ILIKE v_like ESCAPE '\'
            OR pv.size ILIKE v_like ESCAPE '\'
          )
      )
    )
  ORDER BY s.created_at DESC
  LIMIT  v_limit
  OFFSET v_offset;
END;
$$;

REVOKE ALL ON FUNCTION public.get_sales_with_staff(uuid, int, int, timestamptz, timestamptz, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_sales_with_staff(uuid, int, int, timestamptz, timestamptz, text) TO authenticated, service_role;

COMMIT;
