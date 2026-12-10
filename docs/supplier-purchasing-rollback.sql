-- Rollback for 20261207100000 (opening balances) + 20261203090000 + 100000 + 110000 + 120000 (suppliers / purchases / cost / hardening / restock workflow).
-- Export supplier, purchase and payment data first: this deletes it.
-- Stock already received stays in inventory_levels / inventory_movements (the
-- ledger is immutable by design). The po_status values 'ordered' and 'cancelled'
-- cannot be removed from an enum and are harmless. Verified by
-- tests/db/supplierPurchasingRollback.db.test.ts (grants, policies, constraints and
-- columns of purchase_orders / po_items return to their previous state).
BEGIN;

-- 20261208100000 (supplier product summary).
DROP FUNCTION IF EXISTS public.get_supplier_product_summary(uuid, uuid);

-- 20261207120000 (atomic save+receive) and 20261207110000 (per-shop purchasing switch).
DROP FUNCTION IF EXISTS public.record_received_purchase(jsonb, jsonb, uuid);
DROP FUNCTION IF EXISTS public.set_shop_purchasing_enabled(uuid, boolean);
ALTER TABLE public.shops DROP COLUMN IF EXISTS purchasing_enabled;

-- 20261207100000 (supplier opening balances). DESTROYS every "old debt" entry: export them first.
-- Must come before suppliers is dropped (the table has a foreign key to it).
DROP FUNCTION IF EXISTS public.add_supplier_opening_balance(jsonb);
DROP FUNCTION IF EXISTS public.void_supplier_opening_balance(uuid, uuid, text);
DROP TABLE IF EXISTS public.supplier_opening_balances;

-- 20261203140000 (restock corrections). DESTROYS every per-location / per-size stock target.
DROP FUNCTION IF EXISTS public.update_purchase_invoice(uuid, uuid, jsonb);
DROP FUNCTION IF EXISTS public.set_stock_target(uuid, uuid, uuid, uuid, integer);
DROP TABLE IF EXISTS public.stock_targets;

-- 20261203130000 (invoice lifecycle). DESTROYS invoice_status (lost / pending / not issued).
DROP TRIGGER IF EXISTS trg_purchase_invoice_lifecycle ON public.purchase_orders;
DROP FUNCTION IF EXISTS public.trg_purchase_invoice_lifecycle();
DROP FUNCTION IF EXISTS public.set_purchase_invoice(uuid, uuid, text, date, text, text);
ALTER TABLE public.purchase_orders
  DROP CONSTRAINT IF EXISTS chk_purchase_invoice_not_issued_empty,
  DROP CONSTRAINT IF EXISTS chk_purchase_invoice_status,
  DROP COLUMN IF EXISTS invoice_status;

-- 20261203120000 (restock workflow)
DROP FUNCTION IF EXISTS public.save_restock_workspace(uuid, jsonb);
DROP FUNCTION IF EXISTS public.get_restock_context(uuid, jsonb);
DROP FUNCTION IF EXISTS public.set_product_target_stock(uuid, uuid, integer);
DROP FUNCTION IF EXISTS public.set_preferred_supplier(uuid, uuid, uuid, uuid);
DROP FUNCTION IF EXISTS public.set_purchase_invoice(uuid, uuid, text, date, text);
DROP FUNCTION IF EXISTS public.set_purchase_item_cost(uuid, uuid, numeric, text);
DROP FUNCTION IF EXISTS public._do_set_preferred(uuid, uuid, uuid, uuid);
DROP FUNCTION IF EXISTS public._touch_supplier_products(uuid);
DROP FUNCTION IF EXISTS public._purchase_audit(uuid, text, uuid, jsonb, text);
DROP TABLE IF EXISTS public.supplier_products;
ALTER TABLE public.products DROP COLUMN IF EXISTS target_stock;
-- Lines whose cost was "not known yet" become 0 here ONLY because the legacy column was NOT NULL.
-- (Rolling back deletes purchasing data anyway; never roll back once real purchases exist.)
-- The unknown-cost CHECKs must go first, otherwise this UPDATE violates them (found by the rollback data test).
ALTER TABLE public.po_items
  DROP CONSTRAINT IF EXISTS chk_po_items_unknown_cost,
  DROP CONSTRAINT IF EXISTS chk_po_items_cost_source,
  DROP CONSTRAINT IF EXISTS chk_po_items_line_total;
UPDATE public.po_items SET unit_cost = 0 WHERE unit_cost IS NULL;

DROP TRIGGER IF EXISTS trg_block_delete_room_with_purchases ON public.rooms;
DROP FUNCTION IF EXISTS public.trg_block_delete_room_with_purchases();
DROP FUNCTION IF EXISTS public.set_inventory_cost_if_unknown(uuid, uuid, uuid, uuid, numeric);
DROP FUNCTION IF EXISTS public._parse_money(text, text, integer, numeric, boolean);
DROP FUNCTION IF EXISTS public._parse_qty(text, text);
DROP FUNCTION IF EXISTS public._parse_uuid(text, text);
DROP TRIGGER IF EXISTS trg_transfer_in_cost ON public.inventory_movements;
DROP TRIGGER IF EXISTS trg_block_delete_purchased_product ON public.products;
DROP TRIGGER IF EXISTS trg_block_delete_purchased_variant ON public.product_variants;

DROP FUNCTION IF EXISTS public.get_supplier_summaries(uuid);
DROP FUNCTION IF EXISTS public.record_supplier_payment(jsonb);
DROP FUNCTION IF EXISTS public.receive_purchase(uuid, uuid, uuid, jsonb);
DROP FUNCTION IF EXISTS public.set_purchase_status(uuid, uuid, text);
DROP FUNCTION IF EXISTS public.save_purchase(jsonb, jsonb);
DROP FUNCTION IF EXISTS public.delete_supplier(uuid, uuid);
DROP FUNCTION IF EXISTS public.save_supplier(jsonb);
DROP FUNCTION IF EXISTS public.set_inventory_cost(uuid, uuid, uuid, uuid, numeric);
DROP FUNCTION IF EXISTS public.trg_transfer_in_cost();
DROP FUNCTION IF EXISTS public.trg_block_delete_purchased_product();
DROP FUNCTION IF EXISTS public.trg_block_delete_purchased_variant();
DROP FUNCTION IF EXISTS public._put_inventory_cost(uuid, uuid, uuid, uuid, numeric);
DROP FUNCTION IF EXISTS public.blend_average_cost(integer, numeric, integer, numeric);

DROP TABLE IF EXISTS public.inventory_costs;
DROP TABLE IF EXISTS public.supplier_payments;
DROP TABLE IF EXISTS public.purchase_receipt_items;
DROP TABLE IF EXISTS public.purchase_receipts;

ALTER TABLE public.po_items
  DROP CONSTRAINT IF EXISTS chk_po_items_received_within_expected,
  DROP COLUMN IF EXISTS variant_id,
  DROP COLUMN IF EXISTS discount,
  DROP COLUMN IF EXISTS line_total,
  DROP COLUMN IF EXISTS cost_source;
ALTER TABLE public.po_items ALTER COLUMN unit_cost TYPE numeric(12,2);
ALTER TABLE public.po_items ALTER COLUMN unit_cost SET DEFAULT 0;
ALTER TABLE public.po_items ALTER COLUMN unit_cost SET NOT NULL;
ALTER TABLE public.purchase_orders
  DROP COLUMN IF EXISTS supplier_id, DROP COLUMN IF EXISTS reference, DROP COLUMN IF EXISTS purchase_date,
  DROP COLUMN IF EXISTS location_id, DROP COLUMN IF EXISTS notes, DROP COLUMN IF EXISTS subtotal,
  DROP COLUMN IF EXISTS discount, DROP COLUMN IF EXISTS tax, DROP COLUMN IF EXISTS other_charges,
  DROP COLUMN IF EXISTS grand_total, DROP COLUMN IF EXISTS created_by, DROP COLUMN IF EXISTS updated_at,
  DROP COLUMN IF EXISTS cancelled_at, DROP COLUMN IF EXISTS location_name,
  DROP COLUMN IF EXISTS invoice_reference, DROP COLUMN IF EXISTS invoice_date,
  DROP COLUMN IF EXISTS invoice_attachment_path, DROP COLUMN IF EXISTS batch_id;
DROP TABLE IF EXISTS public.suppliers;

-- Policies as they were (006_staff_and_fixes.sql / 027_db_audit_fix.sql).
DROP POLICY IF EXISTS "owners read purchase orders" ON public.purchase_orders;
DROP POLICY IF EXISTS "owners read po items" ON public.po_items;
CREATE POLICY "shop members can view purchase orders" ON public.purchase_orders FOR SELECT
  USING (EXISTS (SELECT 1 FROM public.shop_members WHERE shop_id = purchase_orders.shop_id AND user_id = auth.uid()));
CREATE POLICY "owners can manage purchase orders" ON public.purchase_orders FOR INSERT
  WITH CHECK (EXISTS (SELECT 1 FROM public.shop_members WHERE shop_id = purchase_orders.shop_id AND user_id = auth.uid() AND role = 'owner'));
CREATE POLICY "owners can update purchase orders" ON public.purchase_orders FOR UPDATE
  USING (EXISTS (SELECT 1 FROM public.shop_members WHERE shop_id = purchase_orders.shop_id AND user_id = auth.uid() AND role = 'owner'));
CREATE POLICY "shop members can view po items" ON public.po_items FOR SELECT
  USING (EXISTS (SELECT 1 FROM public.purchase_orders po JOIN public.shop_members sm ON sm.shop_id = po.shop_id
                  WHERE po.id = po_items.po_id AND sm.user_id = auth.uid()));
CREATE POLICY "owners can manage po items" ON public.po_items FOR INSERT
  WITH CHECK (EXISTS (SELECT 1 FROM public.purchase_orders po JOIN public.shop_members sm ON sm.shop_id = po.shop_id
                       WHERE po.id = po_items.po_id AND sm.user_id = auth.uid() AND sm.role = 'owner'));

-- Table grants as they were.
GRANT SELECT ON public.purchase_orders, public.po_items TO anon;
GRANT SELECT, INSERT, UPDATE ON public.purchase_orders TO authenticated;
GRANT SELECT, INSERT ON public.po_items TO authenticated;

COMMIT;
