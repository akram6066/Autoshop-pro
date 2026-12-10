-- ─────────────────────────────────────────────────────────────────────────────
-- 20261201140000_room_delete_guard_prelock_return_rows.sql
--
-- Removes a deadlock between DELETE FROM rooms and process_customer_return
-- (also record_sale / void_sale, which lock rows the same way).
--
-- THE CYCLE (reproduced on PostgreSQL 17.6 with separate sessions):
--   process_customer_return locks  sale -> sale_item -> product -> variant  (FOR UPDATE)
--   and only THEN inserts customer_returns, whose foreign key needs a KEY SHARE
--   lock on the room row.
--   DELETE FROM rooms locks the room row first and, after the 20261201100000 guard,
--   runs the foreign-key actions: SET NULL on sale_items.room_id (an UPDATE) and the
--   RESTRICT check on products.room_id (a FOR KEY SHARE). Both WAIT for a row the
--   return already holds, while the return waits for the room row the delete holds.
--   Needs an empty room plus (A) a sale line sold from that room, with the return
--   going back into it, or (B) a product whose default room is that room.
--   Postgres aborts one side with 40P01: usually the delete, in about 1 run in 7 the
--   customer's return. No data is damaged (the aborted transaction rolls back).
--
-- THE FIX (this guard only; no writer function is touched): after the existing
-- stock check passes, take - with NOWAIT - the very row locks the delete's own
-- foreign-key actions would otherwise WAIT for:
--     sale_items  WHERE room_id = this room   FOR NO KEY UPDATE NOWAIT   (the SET NULL cascade)
--     products    WHERE room_id = this room   FOR KEY SHARE     NOWAIT   (the RESTRICT check)
-- Same design rule as the level-row lock: the delete never WAITS on a row a writer
-- holds, so it can never be one side of a lock cycle. A writer already holding one
-- of those rows makes the delete fail at once with the existing "busy, try again"
-- message (SQLSTATE 55P03); nothing is lost and the delete can simply be retried.
-- A writer that arrives later waits for the delete; when the delete commits the
-- row it wanted was updated or the room is gone, and it fails cleanly ("Selected
-- location does not belong to this shop") or proceeds - never a deadlock.
--
-- Lock modes were measured, not assumed (PostgreSQL 17.6):
--   FOR NO KEY UPDATE conflicts with FOR UPDATE, FOR NO KEY UPDATE and FOR SHARE,
--     NOT with FOR KEY SHARE (what a foreign-key insert such as customer_returns
--     -> sale_items takes), so ordinary inserts are not made to fail;
--   FOR KEY SHARE conflicts ONLY with FOR UPDATE, exactly like the RESTRICT check.
--
-- PLACEMENT: after the stock check. A room that still holds stock keeps its clear
-- "still holds N unit(s)" refusal (that path rolls back, so nothing would wait) and
-- is never reported as merely "busy".
--
-- UNCHANGED: the shop-cascade step-aside, the level-row lock and stock check, every
-- error code and message, the trigger itself, privileges. The delete's outcome when
-- nobody else is working (including the RESTRICT refusal for a product's home room)
-- is the same as before.
--
-- Forward-only; atomic; redefines the function only (CREATE OR REPLACE).
-- ─────────────────────────────────────────────────────────────────────────────

BEGIN;

DO $pre$
BEGIN
  IF to_regprocedure('public.guard_room_delete_with_stock()') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_guard_room_delete_with_stock'
                      AND tgrelid = 'public.rooms'::regclass AND NOT tgisinternal) THEN
    RAISE EXCEPTION 'Precondition failed: apply 20261201100000_block_room_delete_with_stock.sql first (nothing changed)';
  END IF;
  IF to_regclass('public.sale_items') IS NULL OR to_regclass('public.products') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: sale_items / products are required (nothing changed)';
  END IF;
END
$pre$;

CREATE OR REPLACE FUNCTION public.guard_room_delete_with_stock()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_units bigint;
BEGIN
  -- The shop is being deleted (this delete is the shop's own cascade): its rooms
  -- and stock go with it. Checked first, before any lock is taken.
  IF NOT EXISTS (SELECT 1 FROM public.shops s WHERE s.id = OLD.shop_id) THEN
    RETURN OLD;
  END IF;

  -- The room row itself is already locked by the DELETE that fired this trigger.
  -- Lock every level row of the room (zero rows too), then sum what is there NOW.
  -- Under READ COMMITTED a locked row is returned in its latest committed version.
  BEGIN
    SELECT COALESCE(sum(t.quantity), 0)
      INTO v_units
      FROM (
        SELECT l.quantity
          FROM public.inventory_levels l
         WHERE l.room_id = OLD.id
         ORDER BY l.id
           FOR UPDATE NOWAIT
      ) t;
  EXCEPTION WHEN lock_not_available THEN
    RAISE EXCEPTION 'This location is busy with another stock update. Wait a moment and try again.'
      USING ERRCODE = '55P03';
  END;

  IF v_units > 0 THEN
    RAISE EXCEPTION 'Cannot delete this location: it still holds % unit(s) of stock. Move or adjust that stock to 0 first.', v_units
      USING ERRCODE = '23001',
            HINT = 'Transfer the stock to another location or adjust it to 0, then delete the location.';
  END IF;

  -- The delete will go ahead: take, without waiting, the rows its own foreign-key
  -- actions (SET NULL on sale_items.room_id, RESTRICT check on products.room_id)
  -- would otherwise WAIT for. A return / sale holding one of them while it needs
  -- this room row is the lock cycle this migration removes.
  BEGIN
    PERFORM 1 FROM public.sale_items si WHERE si.room_id = OLD.id ORDER BY si.id FOR NO KEY UPDATE NOWAIT;
    PERFORM 1 FROM public.products   pr WHERE pr.room_id = OLD.id ORDER BY pr.id FOR KEY SHARE     NOWAIT;
  EXCEPTION WHEN lock_not_available THEN
    RAISE EXCEPTION 'This location is busy with another stock update. Wait a moment and try again.'
      USING ERRCODE = '55P03';
  END;

  RETURN OLD;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_room_delete_with_stock() FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
