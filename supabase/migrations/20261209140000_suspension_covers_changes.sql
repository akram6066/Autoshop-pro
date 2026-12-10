-- =============================================================================
-- 20261209140000_suspension_covers_changes.sql
--
-- Business suspension used to block only NEW records on nine tables. A suspended business
-- could still edit or delete products and customers, void sales, send staff invites and use
-- the supplier / purchasing / returns tables. This extends it:
--
--   * INSERT guard (existing trg_zz_suspended_guard) on the ten remaining tenant data tables.
--   * UPDATE / DELETE guard (trg_zz_suspended_change_guard) on every tenant data table that has
--     an INSERT guard, except shop_members (people must still be able to leave or be removed).
--   * product_variants (sizes), which has no shop_id, guarded through its product.
--
-- UPDATE / DELETE are refused only for END-USER sessions (auth.uid() is set). Server-side work
-- (service role: admin soft/permanent delete, restore, cron jobs, FK cascades) has no uid and
-- is never blocked, so an admin can still operate on a suspended business.
-- Not guarded on purpose: admin_logs, audit_logs (logging must continue), contact_inquiries
-- (support), profiles (user-level state), shop_notifications (system generated), sync_queue
-- (client queue; its replays hit the guarded tables).
--
-- Rollback: DROP TRIGGER trg_zz_suspended_change_guard / trg_zz_suspended_guard on the tables
--           below, then DROP the two new functions.
-- =============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.block_changes_when_shop_suspended()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_shop uuid;
BEGIN
  -- Server-side work (service role, cron, cascades) carries no end-user identity.
  IF auth.uid() IS NULL THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;

  v_shop := (to_jsonb(CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END) ->> 'shop_id')::uuid;
  IF v_shop IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.shops s WHERE s.id = v_shop AND s.suspended_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'shop_suspended: this business is suspended. Contact support.'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.block_changes_when_shop_suspended() FROM PUBLIC, anon, authenticated;

-- product_variants has no shop_id: resolve it through the product.
CREATE OR REPLACE FUNCTION public.block_variant_writes_when_shop_suspended()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_product uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.product_id ELSE NEW.product_id END;
BEGIN
  IF TG_OP <> 'INSERT' AND auth.uid() IS NULL THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.products p JOIN public.shops s ON s.id = p.shop_id
     WHERE p.id = v_product AND s.suspended_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'shop_suspended: this business is suspended. Contact support.'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.block_variant_writes_when_shop_suspended() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER trg_zz_suspended_guard BEFORE INSERT ON public.customer_returns
  FOR EACH ROW EXECUTE FUNCTION public.block_writes_when_shop_suspended();
CREATE TRIGGER trg_zz_suspended_guard BEFORE INSERT ON public.inventory_costs
  FOR EACH ROW EXECUTE FUNCTION public.block_writes_when_shop_suspended();
CREATE TRIGGER trg_zz_suspended_guard BEFORE INSERT ON public.inventory_levels
  FOR EACH ROW EXECUTE FUNCTION public.block_writes_when_shop_suspended();
CREATE TRIGGER trg_zz_suspended_guard BEFORE INSERT ON public.purchase_receipts
  FOR EACH ROW EXECUTE FUNCTION public.block_writes_when_shop_suspended();
CREATE TRIGGER trg_zz_suspended_guard BEFORE INSERT ON public.shop_invites
  FOR EACH ROW EXECUTE FUNCTION public.block_writes_when_shop_suspended();
CREATE TRIGGER trg_zz_suspended_guard BEFORE INSERT ON public.stock_targets
  FOR EACH ROW EXECUTE FUNCTION public.block_writes_when_shop_suspended();
CREATE TRIGGER trg_zz_suspended_guard BEFORE INSERT ON public.supplier_opening_balances
  FOR EACH ROW EXECUTE FUNCTION public.block_writes_when_shop_suspended();
CREATE TRIGGER trg_zz_suspended_guard BEFORE INSERT ON public.supplier_payments
  FOR EACH ROW EXECUTE FUNCTION public.block_writes_when_shop_suspended();
CREATE TRIGGER trg_zz_suspended_guard BEFORE INSERT ON public.supplier_products
  FOR EACH ROW EXECUTE FUNCTION public.block_writes_when_shop_suspended();
CREATE TRIGGER trg_zz_suspended_guard BEFORE INSERT ON public.suppliers
  FOR EACH ROW EXECUTE FUNCTION public.block_writes_when_shop_suspended();

CREATE TRIGGER trg_zz_suspended_change_guard BEFORE UPDATE OR DELETE ON public.sales
  FOR EACH ROW EXECUTE FUNCTION public.block_changes_when_shop_suspended();
CREATE TRIGGER trg_zz_suspended_change_guard BEFORE UPDATE OR DELETE ON public.products
  FOR EACH ROW EXECUTE FUNCTION public.block_changes_when_shop_suspended();
CREATE TRIGGER trg_zz_suspended_change_guard BEFORE UPDATE OR DELETE ON public.customers
  FOR EACH ROW EXECUTE FUNCTION public.block_changes_when_shop_suspended();
CREATE TRIGGER trg_zz_suspended_change_guard BEFORE UPDATE OR DELETE ON public.stock_movements
  FOR EACH ROW EXECUTE FUNCTION public.block_changes_when_shop_suspended();
CREATE TRIGGER trg_zz_suspended_change_guard BEFORE UPDATE OR DELETE ON public.inventory_movements
  FOR EACH ROW EXECUTE FUNCTION public.block_changes_when_shop_suspended();
CREATE TRIGGER trg_zz_suspended_change_guard BEFORE UPDATE OR DELETE ON public.purchase_orders
  FOR EACH ROW EXECUTE FUNCTION public.block_changes_when_shop_suspended();
CREATE TRIGGER trg_zz_suspended_change_guard BEFORE UPDATE OR DELETE ON public.rooms
  FOR EACH ROW EXECUTE FUNCTION public.block_changes_when_shop_suspended();
CREATE TRIGGER trg_zz_suspended_change_guard BEFORE UPDATE OR DELETE ON public.customer_payments
  FOR EACH ROW EXECUTE FUNCTION public.block_changes_when_shop_suspended();
CREATE TRIGGER trg_zz_suspended_change_guard BEFORE UPDATE OR DELETE ON public.customer_returns
  FOR EACH ROW EXECUTE FUNCTION public.block_changes_when_shop_suspended();
CREATE TRIGGER trg_zz_suspended_change_guard BEFORE UPDATE OR DELETE ON public.inventory_costs
  FOR EACH ROW EXECUTE FUNCTION public.block_changes_when_shop_suspended();
CREATE TRIGGER trg_zz_suspended_change_guard BEFORE UPDATE OR DELETE ON public.inventory_levels
  FOR EACH ROW EXECUTE FUNCTION public.block_changes_when_shop_suspended();
CREATE TRIGGER trg_zz_suspended_change_guard BEFORE UPDATE OR DELETE ON public.purchase_receipts
  FOR EACH ROW EXECUTE FUNCTION public.block_changes_when_shop_suspended();
CREATE TRIGGER trg_zz_suspended_change_guard BEFORE UPDATE OR DELETE ON public.shop_invites
  FOR EACH ROW EXECUTE FUNCTION public.block_changes_when_shop_suspended();
CREATE TRIGGER trg_zz_suspended_change_guard BEFORE UPDATE OR DELETE ON public.stock_targets
  FOR EACH ROW EXECUTE FUNCTION public.block_changes_when_shop_suspended();
CREATE TRIGGER trg_zz_suspended_change_guard BEFORE UPDATE OR DELETE ON public.supplier_opening_balances
  FOR EACH ROW EXECUTE FUNCTION public.block_changes_when_shop_suspended();
CREATE TRIGGER trg_zz_suspended_change_guard BEFORE UPDATE OR DELETE ON public.supplier_payments
  FOR EACH ROW EXECUTE FUNCTION public.block_changes_when_shop_suspended();
CREATE TRIGGER trg_zz_suspended_change_guard BEFORE UPDATE OR DELETE ON public.supplier_products
  FOR EACH ROW EXECUTE FUNCTION public.block_changes_when_shop_suspended();
CREATE TRIGGER trg_zz_suspended_change_guard BEFORE UPDATE OR DELETE ON public.suppliers
  FOR EACH ROW EXECUTE FUNCTION public.block_changes_when_shop_suspended();

CREATE TRIGGER trg_zz_suspended_variant_guard BEFORE INSERT OR UPDATE OR DELETE ON public.product_variants
  FOR EACH ROW EXECUTE FUNCTION public.block_variant_writes_when_shop_suspended();

COMMIT;
