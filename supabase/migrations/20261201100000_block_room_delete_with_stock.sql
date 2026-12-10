-- ─────────────────────────────────────────────────────────────────────────────
-- 20261201100000_block_room_delete_with_stock.sql
--
-- A location (room) that still holds stock can no longer be deleted.
--
-- PROBLEM: inventory_levels.room_id references rooms ON DELETE CASCADE. Deleting
-- a room silently deleted every stock row in it, while products.quantity /
-- product_variants.quantity (the totals) stayed unchanged, so the stock vanished
-- from the location view and total <> SUM(location rows) from then on. The only
-- check was in the browser (it counted non-archived products by default room and
-- ignored stock held through transfers and archived products).
--
-- RULE (database level, so no client can skip it): a BEFORE DELETE trigger on
-- rooms refuses the delete while ANY inventory_levels row of the room has
-- quantity > 0. Rooms whose rows are all 0 (or that have none) can still be
-- deleted; the zero rows go with the cascade, as before. Nothing is moved,
-- deleted or reconciled by this migration or by the trigger.
--
-- WHY LOCKING THE ROOM ROW IS NOT ENOUGH: a writer that changes an EXISTING level
-- row (stock in/out, transfer, sale, return) updates quantity only; room_id is
-- unchanged, so the foreign key takes no lock on the room. Sequence that loses
-- stock with a check-only trigger: the delete's trigger reads 0 and passes; a
-- writer raises that row 0 -> 5 (uncommitted); the cascade DELETE blocks on the
-- writer's row lock; the writer commits; the cascade re-reads room_id = R and
-- deletes the row, now holding 5. (Reproduced on PostgreSQL 17, see the report.)
-- A writer that INSERTS a new level row is different: its foreign key check takes
-- a KEY SHARE lock on the room row, which conflicts with the delete's lock, so it
-- serializes with the delete in both orders.
--
-- THE FIX: the trigger locks EVERY level row of the room (zero rows included,
-- they are the ones that can grow) with FOR UPDATE NOWAIT, then sums them.
--   * a writer that already holds one of the rows  -> the delete fails at once
--     with "busy, try again" (SQLSTATE 55P03); nothing is lost;
--   * a writer that arrives after the lock          -> waits for the delete; when
--     the delete commits its row is gone, it re-inserts, the foreign key on
--     room_id fails and its whole transaction (stock total included) rolls back;
--     when the delete is refused or rolled back it simply proceeds.
-- NOWAIT is deliberate: the delete never WAITS on a level row, so it can never be
-- one side of a lock cycle. (A waiting delete would deadlock with a writer that
-- holds a level row and then needs KEY SHARE on the room, for example a multi-item
-- restore that inserts a second row in the same room.) The lock order of every
-- existing stock writer (product -> variant -> level) is unchanged and no existing
-- function is redefined.
--
-- SHOP DELETION: deleting a shop cascades into its rooms and fires this trigger.
-- When the room's shop row is already gone (same transaction) the room is being
-- removed with its shop and the guard steps aside, before taking any lock.
--
-- UNCHANGED: RLS ("owners can delete rooms"), products.room_id ON DELETE RESTRICT
-- (a room that is a product's default location still cannot be deleted), the
-- SET NULL references from transfers / ledger / returns / sale items.
--
-- The function is SECURITY DEFINER because FOR UPDATE needs UPDATE privilege on
-- inventory_levels, which authenticated does not have. It is a trigger function,
-- not callable by any API role (EXECUTE revoked).
-- Forward-only; atomic.
-- ─────────────────────────────────────────────────────────────────────────────

BEGIN;

-- ─── 0. Preconditions: fail closed, change nothing ────────────────────────────
DO $pre$
BEGIN
  IF to_regclass('public.rooms') IS NULL
     OR to_regclass('public.inventory_levels') IS NULL
     OR to_regclass('public.shops') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: rooms / inventory_levels / shops are required (nothing changed)';
  END IF;
END
$pre$;

-- ─── 1. The guard ─────────────────────────────────────────────────────────────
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

  RETURN OLD;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_room_delete_with_stock() FROM PUBLIC, anon, authenticated, service_role;

-- ─── 2. The trigger ───────────────────────────────────────────────────────────
DROP TRIGGER IF EXISTS trg_guard_room_delete_with_stock ON public.rooms;
CREATE TRIGGER trg_guard_room_delete_with_stock
  BEFORE DELETE ON public.rooms
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_room_delete_with_stock();

COMMIT;
