-- ─────────────────────────────────────────────────────────────────────────────
-- 20261205100000_idempotency_payload_fingerprints.sql
--
-- Idempotency by REQUEST CONTENT, not by id alone, for the four offline-queue RPCs:
--   record_sale, record_inventory_movement, record_customer_payment, process_customer_return.
-- receive_purchase and record_supplier_payment already do this (20261203110000); they are NOT touched.
--
-- PROBLEM (measured on PostgreSQL 17.6 with real concurrent sessions; see
-- tests/docker/saleIdempotencyCharacterization.docker.test.ts):
--   * the same id (or key) sent again with a DIFFERENT payload was answered as a plain success
--     with the original id: the caller believed the different request had been recorded;
--   * record_sale and record_customer_payment have no lock before their replay checks, so a
--     concurrent duplicate of a legitimate request waited on the first one's row and then died
--     on a raw unique violation (no sync_conflict detail), which the client turned into
--     "This already exists. Please use a different name or SKU".
--
-- RULE. Every request has a FINGERPRINT: sha256 of a canonical jsonb text of what it MEANS, built by
-- one internal helper per RPC (so the hash stored at insert time and the hash compared at replay time
-- come from the same code). A new nullable column payload_hash stores it. For a request whose id (or
-- key) already exists for the SAME shop and the SAME creator:
--     stored hash NULL (a row written before this migration)   -> replay, success, exactly as before
--     stored hash = this request's hash                         -> replay, success, the original result
--     stored hash <> this request's hash (or this one is malformed) ->
--         23505, DETAIL 'idempotency_mismatch', message 'Idempotency conflict: ...'
--     another shop or another user                             -> 'Sync conflict:' (unchanged)
-- The mismatch is raised in EVERY place a replay is decided: the fast paths, the re-checks under the
-- locks (record_inventory_movement, process_customer_return) and, for record_sale and
-- record_customer_payment, the unique-violation handler that now stands where a lock re-check would.
--
-- WHAT A FINGERPRINT CONTAINS. Business content only:
--   * excluded (transport / bookkeeping): idempotency_key, created_at, user_id, device_id, synced,
--     metadata (the approved list);
--   * also excluded: the operation's OWN id and the per-line ids (sale item ids, the sale_id repeated
--     on each line). Today "same key, new id, same content" returns the original, and the app relies
--     on it; hashing the ids would turn that into a conflict. With the ids out, the same content under
--     a new id is still the same request, and different content under a reused id or key is the
--     conflict. This changes nothing that worked.
--   * each field is read EXACTLY as its RPC reads it, so two payloads agree only when the RPC would
--     store the same thing: text the RPC stores raw is hashed raw (delivery_address, invoice_number,
--     override_reason, a payment note, a movement reason: '  Gate 4 ' and 'Gate 4' differ); numerics
--     go through the RPC's own cast (numeric: 200, 200.0 and "200.00" agree; integer / bigint:
--     "2.0" is not a valid quantity); uuids go through the uuid type (case-insensitive) with the
--     RPC's own trim / blank rule; defaults the function applies are applied first
--     (amount_paid = total, payment_method = 'cash', refund_method = 'credit'); sale lines are
--     ordered canonically; values the server ignores (a return's unit_price) are left out.
--   * deliberately STRICTER than the stored row in a few places (a spurious conflict, never a silent
--     replay): an absent refund_amount differs from an explicit one equal to the computed value; a
--     sale total of 100.001 differs from 100.00 although numeric(12,2) stores both as 100.00.
--   * malformed input never yields NULL for a request that can be recorded: each RPC refuses to
--     insert when its fingerprint is NULL (see "fingerprint guard"), and an incoming NULL never
--     equals a stored hash (IS NOT DISTINCT FROM), so it is a mismatch, not a replay.
--   * a version prefix ('v1:') lets a later change of these rules be told apart from this one.
--
-- NOT CHANGED: what a sale, payment, return or movement DOES; every validation and its message; every
-- sync_conflict; the ledger and stock writes; signatures, SECURITY DEFINER, search_path, owners, grants.
-- Rows written before this migration keep a NULL hash and replay exactly as before.
--
-- The helpers are internal: EXECUTE is revoked from everyone but their owner, which is the owner
-- of the SECURITY DEFINER RPCs that call them.
--
-- Forward-only; atomic. Recovery: forward-fix only (the column is nullable and unused by readers).
-- ─────────────────────────────────────────────────────────────────────────────

BEGIN;

-- ─── 0. Preconditions: fail closed, change nothing ────────────────────────────
DO $$
DECLARE
  v_rel text;
BEGIN
  IF position('[delivery-fee:begin]' IN pg_get_functiondef('public.record_sale(jsonb, jsonb)'::regprocedure)) = 0 THEN
    RAISE EXCEPTION 'Precondition failed: record_sale is not the 20261125110000 definition (nothing changed)';
  END IF;
  IF position('[sales-integrity:begin]' IN pg_get_functiondef('public.record_customer_payment(jsonb)'::regprocedure)) = 0 THEN
    RAISE EXCEPTION 'Precondition failed: record_customer_payment is not the 20261125100000 definition (nothing changed)';
  END IF;
  IF position('[sales-integrity:begin]' IN pg_get_functiondef('public.process_customer_return(jsonb)'::regprocedure)) = 0 THEN
    RAISE EXCEPTION 'Precondition failed: process_customer_return is not the 20261125100000 definition (nothing changed)';
  END IF;
  IF position('[qty-positive:negative:begin]' IN pg_get_functiondef('public.record_inventory_movement(jsonb)'::regprocedure)) = 0 THEN
    RAISE EXCEPTION 'Precondition failed: record_inventory_movement is not the 20261204110000 definition (nothing changed)';
  END IF;
  FOREACH v_rel IN ARRAY ARRAY['public.sales', 'public.inventory_movements', 'public.customer_payments', 'public.customer_returns'] LOOP
    IF to_regclass(v_rel) IS NULL THEN
      RAISE EXCEPTION 'Precondition failed: % does not exist (nothing changed)', v_rel;
    END IF;
  END LOOP;
END $$;

-- ─── 1. The fingerprint column (nullable: NULL = written before fingerprints) ──
ALTER TABLE public.sales              ADD COLUMN IF NOT EXISTS payload_hash text;
ALTER TABLE public.inventory_movements ADD COLUMN IF NOT EXISTS payload_hash text;
ALTER TABLE public.customer_payments  ADD COLUMN IF NOT EXISTS payload_hash text;
ALTER TABLE public.customer_returns   ADD COLUMN IF NOT EXISTS payload_hash text;

-- ─── 2. Internal helpers (EXECUTE revoked below) ───────────────────────────────
-- Every helper mirrors, field by field, the EXACT expression the RPC uses to read that field, so
-- two payloads get the same fingerprint only when the RPC would store the same thing for them:
--   * text the RPC stores RAW is hashed raw (no trim, no case change): '  Gate 4 ' and 'Gate 4'
--     are different stored values, so they are different requests;
--   * a number is canonicalised by the type the RPC casts it to (numeric: 200, 200.0 and '200.00'
--     agree; integer / bigint: '2.0' is NOT a valid integer for the RPC, so it is not equal to 2);
--   * a uuid goes through the uuid type (case-insensitive), with the same trim / blank rules as the RPC;
--   * a value the RPC's cast would reject becomes a distinct '!'-prefixed marker. The helpers never
--     throw and return NULL only when the top-level shape is wrong (not an object / not an array).
-- A recorded row never carries a marker: the RPC's own cast would have raised first.

-- numeric: 200, 200.0 and '200.00' are the same number
CREATE OR REPLACE FUNCTION public._idem_num(p text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p IS NULL THEN
    RETURN NULL;
  END IF;
  RETURN trim_scale(p::numeric)::text;
EXCEPTION WHEN OTHERS THEN
  RETURN '!' || left(p, 60);
END;
$$;

-- integer, as the RPC casts it: (x)::integer
CREATE OR REPLACE FUNCTION public._idem_int(p text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p IS NULL THEN
    RETURN NULL;
  END IF;
  RETURN (p::integer)::text;
EXCEPTION WHEN OTHERS THEN
  RETURN '!' || left(p, 60);
END;
$$;

-- bigint, as the RPC casts it: (x)::bigint
CREATE OR REPLACE FUNCTION public._idem_int8(p text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p IS NULL THEN
    RETURN NULL;
  END IF;
  RETURN (p::bigint)::text;
EXCEPTION WHEN OTHERS THEN
  RETURN '!' || left(p, 60);
END;
$$;

-- uuid, with the RPC's own blank handling:
--   'raw'   (x)::uuid                                   (a blank string is invalid, absent is NULL)
--   'blank' NULLIF(x, '')::uuid                         (blank counts as absent, no trim)
--   'trim'  NULLIF(btrim(COALESCE(x, '')), '')::uuid    (blank or spaces count as absent)
CREATE OR REPLACE FUNCTION public._idem_uuid(p text, p_mode text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v text;
BEGIN
  v := CASE p_mode
         WHEN 'trim'  THEN NULLIF(btrim(COALESCE(p, '')), '')
         WHEN 'blank' THEN NULLIF(p, '')
         ELSE p
       END;
  IF v IS NULL THEN
    RETURN NULL;
  END IF;
  RETURN v::uuid::text;
EXCEPTION WHEN OTHERS THEN
  RETURN '!' || left(COALESCE(p, ''), 60);
END;
$$;

CREATE OR REPLACE FUNCTION public._idem_hash(p jsonb)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT 'v1:' || encode(sha256(convert_to($1::text, 'UTF8')), 'hex');
$$;

-- record_sale: the sale and its lines, as a business request.
CREATE OR REPLACE FUNCTION public._sale_payload_hash(p_sale jsonb, p_items jsonb)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_items jsonb;
BEGIN
  IF jsonb_typeof(p_sale) IS DISTINCT FROM 'object' OR jsonb_typeof(p_items) IS DISTINCT FROM 'array' THEN
    RETURN NULL;
  END IF;

  SELECT COALESCE(jsonb_agg(e.j ORDER BY e.j::text), '[]'::jsonb)
    INTO v_items
    FROM (
      SELECT jsonb_build_object(
               'product_id',      public._idem_uuid(t.i->>'product_id', 'raw'),
               'variant_id',      public._idem_uuid(t.i->>'variant_id', 'trim'),
               'room_id',         public._idem_uuid(t.i->>'room_id', 'trim'),
               'quantity',        public._idem_int(t.i->>'quantity'),
               'unit_price',      public._idem_num(t.i->>'unit_price'),
               'original_price',  public._idem_num(t.i->>'original_price'),
               'override_reason', t.i->>'override_reason'
             ) AS j
        FROM jsonb_array_elements(p_items) AS t(i)
    ) e;

  RETURN public._idem_hash(jsonb_build_object(
    'v',               1,
    'shop_id',         public._idem_uuid(p_sale->>'shop_id', 'raw'),
    'customer_id',     public._idem_uuid(p_sale->>'customer_id', 'trim'),
    'total_amount',    public._idem_num(p_sale->>'total_amount'),
    -- the RPC: COALESCE((amount_paid)::numeric, total)
    'amount_paid',     public._idem_num(COALESCE(p_sale->>'amount_paid', p_sale->>'total_amount')),
    -- the RPC: COALESCE(payment_method, 'cash'), stored raw
    'payment_method',  COALESCE(p_sale->>'payment_method', 'cash'),
    -- stored raw (NULL, '' and '  Gate 4 ' are three different stored values)
    'delivery_address', p_sale->>'delivery_address',
    -- absent (a legacy payload, the fee is derived) stays distinct from an explicit number
    'delivery_fee',    CASE WHEN p_sale ? 'delivery_fee' THEN COALESCE(public._idem_num(p_sale->>'delivery_fee'), 'null') END,
    -- stored raw
    'invoice_number',  p_sale->>'invoice_number',
    'items',           v_items
  ));
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;

-- record_inventory_movement: what is moved, by how much, in which direction, where and why.
-- (metadata is on the approved exclusion list; see the header.)
CREATE OR REPLACE FUNCTION public._movement_payload_hash(p_movement jsonb)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
BEGIN
  IF jsonb_typeof(p_movement) IS DISTINCT FROM 'object' THEN
    RETURN NULL;
  END IF;
  RETURN public._idem_hash(jsonb_build_object(
    'v',              1,
    'shop_id',        public._idem_uuid(p_movement->>'shop_id', 'raw'),
    'product_id',     public._idem_uuid(p_movement->>'product_id', 'raw'),
    'variant_id',     public._idem_uuid(p_movement->>'variant_id', 'blank'),
    'location_id',    public._idem_uuid(p_movement->>'location_id', 'blank'),
    -- the RPC: UPPER(movement_type), no trim
    'movement_type',  UPPER(p_movement->>'movement_type'),
    -- the RPC: (quantity)::bigint (the sign is part of the request)
    'quantity',       public._idem_int8(p_movement->>'quantity'),
    'reference_id',   public._idem_uuid(p_movement->>'reference_id', 'blank'),
    -- the RPC: NULLIF(btrim(reference_type), ''), stored with its case
    'reference_type', NULLIF(btrim(p_movement->>'reference_type'), ''),
    -- stored raw
    'reason',         p_movement->>'reason'
  ));
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;

-- record_customer_payment: which customer paid how much, with which note.
CREATE OR REPLACE FUNCTION public._payment_payload_hash(p_payment jsonb)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
BEGIN
  IF jsonb_typeof(p_payment) IS DISTINCT FROM 'object' THEN
    RETURN NULL;
  END IF;
  RETURN public._idem_hash(jsonb_build_object(
    'v',           1,
    'shop_id',     public._idem_uuid(p_payment->>'shop_id', 'raw'),
    'customer_id', public._idem_uuid(p_payment->>'customer_id', 'raw'),
    'amount',      public._idem_num(p_payment->>'amount'),
    -- the RPC: NULLIF(note, ''), stored raw
    'note',        NULLIF(p_payment->>'note', '')
  ));
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;

-- process_customer_return: which line, how many, and the refund asked for. The unit price in the
-- payload is parsed but IGNORED by the server (it uses the price the line was sold at), so it is
-- not part of the request's meaning.
CREATE OR REPLACE FUNCTION public._return_payload_hash(p_return jsonb)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
BEGIN
  IF jsonb_typeof(p_return) IS DISTINCT FROM 'object' THEN
    RETURN NULL;
  END IF;
  RETURN public._idem_hash(jsonb_build_object(
    'v',             1,
    'shop_id',       public._idem_uuid(p_return->>'shop_id', 'raw'),
    'customer_id',   public._idem_uuid(p_return->>'customer_id', 'blank'),
    'sale_id',       public._idem_uuid(p_return->>'sale_id', 'blank'),
    'sale_item_id',  public._idem_uuid(p_return->>'sale_item_id', 'blank'),
    'product_id',    public._idem_uuid(p_return->>'product_id', 'raw'),
    'variant_id',    public._idem_uuid(p_return->>'variant_id', 'blank'),
    'room_id',       public._idem_uuid(p_return->>'room_id', 'blank'),
    'quantity',      public._idem_int(p_return->>'quantity'),
    -- absent (the server derives it) stays distinct from an explicit amount
    'refund_amount', public._idem_num(p_return->>'refund_amount'),
    'refund_method', COALESCE(NULLIF(p_return->>'refund_method', ''), 'credit'),
    'reason',        NULLIF(p_return->>'reason', '')
  ));
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;

-- ─── 3. Internal only ─────────────────────────────────────────────────────────
-- (Supabase's default privileges would otherwise grant EXECUTE to anon / authenticated /
-- service_role on a new function in public.) The SECURITY DEFINER callers run as the owner.
REVOKE ALL ON FUNCTION public._idem_num(text)                    FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public._idem_hash(jsonb)                  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public._idem_int(text)                    FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public._idem_int8(text)                   FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public._idem_uuid(text, text)             FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public._sale_payload_hash(jsonb, jsonb)   FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public._movement_payload_hash(jsonb)      FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public._payment_payload_hash(jsonb)       FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public._return_payload_hash(jsonb)        FROM PUBLIC, anon, authenticated, service_role;


-- ─── 4. record_sale ───────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.record_sale(
  p_sale  jsonb,
  p_items jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sale_id            uuid;
  v_existing_sale_id   uuid;
  v_shop_id            uuid;
  v_item               jsonb;
  v_item_ord           bigint;
  v_has_client_item_id boolean;
  v_item_id            uuid;
  v_product_id         uuid;
  v_variant_id         uuid;
  v_explicit_room_id   uuid;
  v_effective_room_id  uuid;
  v_room_name          text;
  v_room_qty           integer;
  v_direct_room_deduct boolean;
  v_qty                integer;
  v_unit_price         numeric;
  v_prod_qty           integer;
  v_current_qty        integer;
  v_customer_id        uuid;
  v_total_amount       numeric;
  v_amount_paid        numeric;
  v_debt               numeric;
  v_idempotency_key    text;
  v_original_price     numeric;
  v_override_reason    text;
  v_invoice_number     text;
  v_prod_room_id       uuid;
  v_sale_time          timestamptz;
  v_movement_idem_key  text;
  v_existing_shop      uuid;
  v_existing_user      uuid;
  v_ledger_rows        integer;
  v_item_rows          integer;
  v_items_total        numeric;
  v_bad_items          integer;
  v_delivery_fee       numeric;
  v_hash               text;
  v_existing_hash      text;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;

  v_sale_id := (p_sale->>'id')::uuid;
  v_shop_id := (p_sale->>'shop_id')::uuid;
  v_idempotency_key := NULLIF(btrim(COALESCE(p_sale->>'idempotency_key', '')), '');
  v_invoice_number := p_sale->>'invoice_number';
  v_sale_time := COALESCE((p_sale->>'created_at')::timestamptz, now());

  -- Authorization FIRST: nothing below may answer for a shop the caller is
  -- not a member of (no existence oracle for other shops' ids / keys).
  IF NOT EXISTS (
    SELECT 1 FROM public.shop_members
    WHERE shop_id = v_shop_id AND user_id = auth.uid()
  ) THEN
    RAISE EXCEPTION 'Not authorized for this shop' USING ERRCODE = '42501';
  END IF;

  -- [idem-fingerprint] What this request MEANS, independent of transport (see
  -- _sale_payload_hash). NULL when the payload is malformed: never equal to a stored hash.
  v_hash := public._sale_payload_hash(p_sale, p_items);

  -- Idempotency check 1: UUID. Only the SAME shop AND the SAME creator is an
  -- idempotent replay; any other owner of the id (another shop, or another
  -- member of this shop) is a conflict, never a success for a sale not
  -- recorded. Every legitimate retry is made by the creator: /api/sync only
  -- runs a command for its owner_user_id, and the online fallback reuses the
  -- same session.
  SELECT shop_id, user_id, payload_hash INTO v_existing_shop, v_existing_user, v_existing_hash
    FROM public.sales WHERE id = v_sale_id;
  IF FOUND THEN
    IF v_existing_shop = v_shop_id AND v_existing_user = auth.uid() THEN
      -- A legacy row (NULL hash) replays as before; a hashed row replays only for the SAME request.
      IF v_existing_hash IS NULL OR v_existing_hash IS NOT DISTINCT FROM v_hash THEN
        RETURN v_sale_id;
      END IF;
      RAISE EXCEPTION 'Idempotency conflict: this sale was already recorded with different details. Check the sales list before recording it again.'
        USING ERRCODE = '23505', DETAIL = 'idempotency_mismatch';
    END IF;
    RAISE EXCEPTION 'Sync conflict: this sale id is already used by another shop or user. The sale was not recorded.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
  END IF;

  -- Idempotency check 2: idempotency_key (globally UNIQUE), same rule.
  IF v_idempotency_key IS NOT NULL THEN
    SELECT id, shop_id, user_id, payload_hash
      INTO v_existing_sale_id, v_existing_shop, v_existing_user, v_existing_hash
      FROM public.sales
     WHERE idempotency_key = v_idempotency_key
     LIMIT 1;
    IF FOUND THEN
      IF v_existing_shop = v_shop_id AND v_existing_user = auth.uid() THEN
        IF v_existing_hash IS NULL OR v_existing_hash IS NOT DISTINCT FROM v_hash THEN
          RETURN v_existing_sale_id;
        END IF;
        RAISE EXCEPTION 'Idempotency conflict: this sale was already recorded with different details. Check the sales list before recording it again.'
        USING ERRCODE = '23505', DETAIL = 'idempotency_mismatch';
      END IF;
      RAISE EXCEPTION 'Sync conflict: this idempotency key is already used by another shop or user. The sale was not recorded.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
    END IF;
  END IF;

  v_total_amount := (p_sale->>'total_amount')::numeric;
  v_amount_paid  := COALESCE((p_sale->>'amount_paid')::numeric, v_total_amount);
  v_customer_id  := NULLIF(btrim(COALESCE(p_sale->>'customer_id', '')), '')::uuid;

  IF v_customer_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.customers
      WHERE id = v_customer_id AND shop_id = v_shop_id
    ) THEN
      RAISE EXCEPTION 'Customer does not belong to this shop' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- [sales-integrity:begin] Money fields are validated BEFORE anything is
  -- written. Runs after the idempotency checks, so a replay of a sale that was
  -- accepted earlier still returns its id. Prices stay free: a line may be sold
  -- at ANY price >= 0 (above or below the catalog price).
  IF jsonb_typeof(p_items) IS DISTINCT FROM 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'Invalid sale: it has no items' USING ERRCODE = '22023';
  END IF;

  IF v_total_amount IS NULL OR v_total_amount < 0 THEN
    RAISE EXCEPTION 'Invalid sale: the total must be 0 or more' USING ERRCODE = '22023';
  END IF;

  IF v_amount_paid < 0 THEN
    RAISE EXCEPTION 'Invalid sale: the amount paid cannot be negative' USING ERRCODE = '22023';
  END IF;

  -- Money received beyond the sale becomes customer credit through a customer
  -- payment (record_customer_payment: one audited path), never through a sale.
  IF round(v_amount_paid, 2) > round(v_total_amount, 2) THEN
    RAISE EXCEPTION 'Invalid sale: the amount paid cannot exceed the sale total. Record the extra money as a customer payment.' USING ERRCODE = '22023';
  END IF;

  -- The unpaid part of a sale is customer debt: it needs a customer to hold it.
  IF v_customer_id IS NULL AND round(v_total_amount, 2) - round(v_amount_paid, 2) > 0 THEN
    RAISE EXCEPTION 'Invalid sale: a credit or partly paid sale needs a customer' USING ERRCODE = '22023';
  END IF;

  SELECT count(*) FILTER (
           WHERE (e.value->>'unit_price') IS NULL
              OR (e.value->>'unit_price')::numeric < 0
              OR (e.value->>'quantity') IS NULL
         ),
         COALESCE(sum(
           (e.value->>'quantity')::numeric * COALESCE((e.value->>'unit_price')::numeric, 0)
         ), 0)
    INTO v_bad_items, v_items_total
    FROM jsonb_array_elements(p_items) AS e(value);

  IF v_bad_items > 0 THEN
    RAISE EXCEPTION 'Invalid sale: every item needs a quantity and a price of 0 or more' USING ERRCODE = '22023';
  END IF;

  -- [sales-integrity:end]

  -- [delivery-fee:begin] Delivery is optional; no delivery means a fee of 0.
  -- A payload that carries delivery_fee must carry a non-negative JSON number,
  -- and total = items + that fee exactly (no cap on the fee). A payload WITHOUT
  -- the key is a legacy one (queued by an older client, which folded the fee
  -- into total_amount): it is never refused for lacking the field. For those
  -- the fee is derived (total - items when the sale has a delivery address,
  -- otherwise the total must equal the items and the fee is 0). Present but
  -- malformed (string, null, boolean, object, array) is refused.
  IF p_sale ? 'delivery_fee' THEN
    IF jsonb_typeof(p_sale->'delivery_fee') IS DISTINCT FROM 'number' THEN
      RAISE EXCEPTION 'Invalid sale: the delivery fee must be a number' USING ERRCODE = '22023';
    END IF;
    v_delivery_fee := (p_sale->>'delivery_fee')::numeric;
    IF v_delivery_fee < 0 THEN
      RAISE EXCEPTION 'Invalid sale: the delivery fee cannot be negative' USING ERRCODE = '22023';
    END IF;
    IF round(v_total_amount, 2) <> round(v_items_total + v_delivery_fee, 2) THEN
      RAISE EXCEPTION 'Invalid sale: the total does not match the items plus the delivery fee' USING ERRCODE = '22023';
    END IF;
  ELSIF NULLIF(btrim(COALESCE(p_sale->>'delivery_address', '')), '') IS NOT NULL THEN
    IF round(v_total_amount, 2) < round(v_items_total, 2) THEN
      RAISE EXCEPTION 'Invalid sale: the total is less than the items' USING ERRCODE = '22023';
    END IF;
    v_delivery_fee := round(v_total_amount, 2) - round(v_items_total, 2);
  ELSIF round(v_total_amount, 2) <> round(v_items_total, 2) THEN
    RAISE EXCEPTION 'Invalid sale: the total does not match the items' USING ERRCODE = '22023';
  ELSE
    v_delivery_fee := 0;
  END IF;
  -- [delivery-fee:end]

  -- [idem-fingerprint:guard] A new sale is never recorded without a fingerprint: a NULL one would
  -- read later as a legacy row (replays with any payload). Every payload the function accepts has
  -- one, so this is unreachable for a valid request.
  IF v_hash IS NULL THEN
    RAISE EXCEPTION 'Invalid sale: the sale details could not be read' USING ERRCODE = '22023';
  END IF;

  -- [idem-fingerprint:race] No lock precedes the replay checks above, so a concurrent request with
  -- the SAME id or key that was not yet visible reaches this INSERT, waits for the first one's
  -- commit and then hits the unique index. That used to surface as a raw unique violation. The
  -- sub-transaction below rolls back only this INSERT (nothing else was written yet), re-reads the
  -- committed row and applies the SAME decision as the fast paths. A unique violation that is NOT a
  -- duplicate of this id / key (for example an invoice number) is re-raised unchanged.
  BEGIN
    INSERT INTO public.sales (
      id, shop_id, user_id, total_amount, payment_method,
      delivery_address, delivery_fee, customer_id, amount_paid, synced, created_at, idempotency_key, status, invoice_number, payload_hash
    )
    VALUES (
      v_sale_id, v_shop_id, auth.uid(), v_total_amount,
      COALESCE(p_sale->>'payment_method', 'cash'),
      p_sale->>'delivery_address',
      v_delivery_fee,
      v_customer_id, v_amount_paid, true,
      v_sale_time,
      v_idempotency_key,
      'completed', -- never a client-supplied status (a voided sale is only made by void_sale)
      v_invoice_number,
      v_hash
    );
  EXCEPTION WHEN unique_violation THEN
    SELECT id, shop_id, user_id, payload_hash
      INTO v_existing_sale_id, v_existing_shop, v_existing_user, v_existing_hash
      FROM public.sales
     WHERE id = v_sale_id
        OR (v_idempotency_key IS NOT NULL AND idempotency_key = v_idempotency_key)
     ORDER BY (id = v_sale_id) DESC
     LIMIT 1;
    IF NOT FOUND THEN
      RAISE;
    END IF;
    IF v_existing_shop IS DISTINCT FROM v_shop_id OR v_existing_user IS DISTINCT FROM auth.uid() THEN
      RAISE EXCEPTION 'Sync conflict: this sale id or idempotency key is already used by another shop or user. The sale was not recorded.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
    END IF;
    IF v_existing_hash IS NULL OR v_existing_hash IS NOT DISTINCT FROM v_hash THEN
      RETURN v_existing_sale_id;
    END IF;
    RAISE EXCEPTION 'Idempotency conflict: this sale was already recorded with different details. Check the sales list before recording it again.'
        USING ERRCODE = '23505', DETAIL = 'idempotency_mismatch';
  END;

  v_debt := v_total_amount - v_amount_paid;
  IF v_customer_id IS NOT NULL AND v_debt > 0 THEN
    UPDATE public.customers
    SET balance = balance - v_debt, updated_at = now()
    WHERE id = v_customer_id;
  END IF;

  FOR v_item, v_item_ord IN
    SELECT value, ordinality FROM jsonb_array_elements(p_items) WITH ORDINALITY
  LOOP
    v_has_client_item_id := NULLIF(btrim(COALESCE(v_item->>'id', '')), '') IS NOT NULL;
    v_item_id := COALESCE(NULLIF(btrim(COALESCE(v_item->>'id', '')), '')::uuid, gen_random_uuid());
    v_product_id := (v_item->>'product_id')::uuid;
    v_variant_id := NULLIF(btrim(COALESCE(v_item->>'variant_id', '')), '')::uuid;
    v_explicit_room_id := NULLIF(btrim(COALESCE(v_item->>'room_id', '')), '')::uuid;
    v_qty        := (v_item->>'quantity')::integer;
    v_unit_price := (v_item->>'unit_price')::numeric;
    v_original_price := (v_item->>'original_price')::numeric;
    v_override_reason := v_item->>'override_reason';

    IF v_qty IS NULL OR v_qty <= 0 THEN
      RAISE EXCEPTION 'Sale item quantity must be greater than 0';
    END IF;

    -- Lock parent product row first (enforces shop isolation for both base & variant items)
    SELECT room_id, quantity INTO v_prod_room_id, v_prod_qty
      FROM public.products
     WHERE id = v_product_id AND shop_id = v_shop_id
     FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Product % not found in this shop', v_product_id;
    END IF;

    IF v_variant_id IS NOT NULL THEN
      SELECT quantity INTO v_current_qty
        FROM public.product_variants
       WHERE id = v_variant_id AND product_id = v_product_id
       FOR UPDATE;

      IF v_current_qty IS NULL THEN
        RAISE EXCEPTION 'Variant % not found for product %', v_variant_id, v_product_id;
      END IF;
    ELSE
      v_current_qty := v_prod_qty;
    END IF;

    IF v_current_qty < v_qty THEN
      RAISE EXCEPTION 'Insufficient stock (available: %, requested: %)', v_current_qty, v_qty;
    END IF;

    -- Resolve room and lock room-level stock
    v_effective_room_id := NULL;
    v_room_qty := NULL;
    v_direct_room_deduct := false;

    IF v_explicit_room_id IS NOT NULL THEN
      SELECT name INTO v_room_name
        FROM public.rooms
       WHERE id = v_explicit_room_id AND shop_id = v_shop_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Selected location does not belong to this shop' USING ERRCODE = '42501';
      END IF;

      SELECT quantity INTO v_room_qty
        FROM public.inventory_levels
       WHERE room_id = v_explicit_room_id
         AND product_id = v_product_id
         AND variant_id IS NOT DISTINCT FROM v_variant_id
       FOR UPDATE;

      IF v_room_qty IS NULL OR v_room_qty < v_qty THEN
        RAISE EXCEPTION 'Insufficient stock in "%" (available: %)', v_room_name, COALESCE(v_room_qty, 0);
      END IF;

      v_effective_room_id := v_explicit_room_id;
      v_direct_room_deduct := true;
    ELSE
      -- Legacy / offline-fallback caller without room_id:
      -- Prefer a single room holding >= v_qty (primary room_id first, then largest room).
      SELECT room_id, quantity INTO v_effective_room_id, v_room_qty
        FROM public.inventory_levels
       WHERE product_id = v_product_id
         AND variant_id IS NOT DISTINCT FROM v_variant_id
         AND quantity >= v_qty
       ORDER BY (room_id IS NOT DISTINCT FROM v_prod_room_id) DESC, quantity DESC, id
       LIMIT 1
       FOR UPDATE;

      IF FOUND THEN
        v_direct_room_deduct := true;
      ELSE
        -- Multi-room split legacy sale or legacy unseeded product: let apply_total_delta_to_levels run once
        v_effective_room_id := v_prod_room_id;
        v_room_qty := NULL;
        v_direct_room_deduct := false;
      END IF;
    END IF;

    -- Deterministic per-line idempotency key so multiple lines of the same product
    -- from different rooms in one sale never collide in inventory_movements.
    v_movement_idem_key := CASE
      WHEN v_has_client_item_id THEN COALESCE(v_idempotency_key, v_sale_id::text) || ':item:' || v_item_id::text
      ELSE COALESCE(v_idempotency_key, v_sale_id::text) || ':ord:' || v_item_ord::text
    END;

    INSERT INTO public.sale_items (
      id, sale_id, product_id, variant_id, room_id, quantity, unit_price, original_price, override_reason
    )
    VALUES (
      v_item_id, v_sale_id, v_product_id, v_variant_id, v_effective_room_id,
      v_qty, v_unit_price, v_original_price, v_override_reason
    )
    ON CONFLICT (id) DO NOTHING;

    -- sale_items.id is a global primary key: the id is already used by another
    -- sale (or by an earlier line of this payload). The sale row above is new in
    -- this call, so this is never a replay of this sale. Raising aborts the call
    -- and rolls back everything it did so far.
    GET DIAGNOSTICS v_item_rows = ROW_COUNT;
    IF v_item_rows = 0 THEN
      RAISE EXCEPTION 'Sync conflict: this sale item id is already used by another sale. The sale was not recorded.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
    END IF;

    -- Suspend total->level sync trigger when adjusting the exact room directly
    -- so neither totals nor room balances can ever be deducted twice.
    IF v_direct_room_deduct THEN
      PERFORM set_config('app.skip_level_sync', 'on', true);
    ELSE
      PERFORM set_config('app.skip_level_sync', 'off', true);
    END IF;

    IF v_variant_id IS NOT NULL THEN
      UPDATE public.product_variants
         SET quantity = quantity - v_qty
       WHERE id = v_variant_id;
    ELSE
      UPDATE public.products
         SET quantity = quantity - v_qty,
             updated_at = now()
       WHERE id = v_product_id;
    END IF;

    IF v_direct_room_deduct THEN
      PERFORM public.adjust_inventory_level(
        v_shop_id, v_effective_room_id, v_product_id, v_variant_id, -v_qty
      );
      PERFORM set_config('app.skip_level_sync', 'off', true);
    END IF;

    -- Legacy stock_movements
    INSERT INTO public.stock_movements (
      shop_id, product_id, variant_id, type, delta, snapshot_qty,
      device_id, reason, user_id, synced, created_at
    )
    VALUES (
      v_shop_id, v_product_id, v_variant_id, 'OUT', v_qty,
      v_current_qty - v_qty,
      COALESCE(p_sale->>'device_id', 'server'),
      'sale', auth.uid(), true, v_sale_time
    );

    -- Immutable inventory_movements ledger
    INSERT INTO public.inventory_movements (
      shop_id, product_id, variant_id, movement_type, quantity,
      quantity_before, quantity_after, from_location_id, to_location_id,
      reference_id, reference_type, performed_by, created_at, reason,
      metadata, idempotency_key
    )
    VALUES (
      v_shop_id, v_product_id, v_variant_id, 'SALE', -v_qty,
      v_current_qty, v_current_qty - v_qty,
      v_effective_room_id, NULL,
      v_sale_id, 'sale', auth.uid(), v_sale_time,
      'Sale #' || COALESCE(v_invoice_number, substring(v_sale_id::text from 1 for 8)),
      jsonb_build_object(
        'sale_id', v_sale_id,
        'sale_item_id', v_item_id,
        'invoice_number', v_invoice_number,
        'unit_price', v_unit_price,
        'original_price', v_original_price,
        'override_reason', v_override_reason,
        'payment_method', COALESCE(p_sale->>'payment_method', 'cash'),
        'customer_id', v_customer_id,
        'room_id', v_effective_room_id,
        'room_qty_before', v_room_qty,
        'room_qty_after', CASE WHEN v_room_qty IS NOT NULL THEN v_room_qty - v_qty ELSE NULL END
      ),
      v_movement_idem_key
    )
    ON CONFLICT (shop_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

    -- The derived key was already taken by ANOTHER operation (a legitimate
    -- retry of this sale never gets here: it returned at the idempotency
    -- checks above). Silently skipping would leave this line's stock change
    -- without its ledger row, so refuse: the whole sale rolls back and the
    -- client shows a permanent, visible conflict.
    GET DIAGNOSTICS v_ledger_rows = ROW_COUNT;
    IF v_ledger_rows = 0 THEN
      RAISE EXCEPTION 'Sync conflict: this sale line''s ledger key is already used by another operation. The sale was not recorded.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
    END IF;
  END LOOP;

  RETURN v_sale_id;
END;
$$;


-- ─── 5. record_customer_payment ───────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.record_customer_payment(
  p_payment jsonb
)
RETURNS uuid AS $$
DECLARE
  v_payment_id  uuid;
  v_shop_id     uuid;
  v_customer_id uuid;
  v_amount      numeric;
  v_existing_shop uuid;
  v_existing_user uuid;
  v_hash          text;
  v_existing_hash text;
BEGIN
  -- A) Validate Session
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;

  v_payment_id  := COALESCE(NULLIF(p_payment->>'id', '')::uuid, gen_random_uuid());
  v_shop_id     := (p_payment->>'shop_id')::uuid;
  v_customer_id := (p_payment->>'customer_id')::uuid;
  v_amount      := (p_payment->>'amount')::numeric;

  -- B) Verify Shop Membership FIRST (no existence oracle for other shops)
  IF NOT EXISTS (
    SELECT 1 FROM public.shop_members
    WHERE shop_id = v_shop_id AND user_id = auth.uid()
  ) THEN
    RAISE EXCEPTION 'Not authorized for this shop' USING ERRCODE = '42501';
  END IF;

  -- [idem-fingerprint] the request's meaning, independent of transport (see _payment_payload_hash)
  v_hash := public._payment_payload_hash(p_payment);

  -- C) Idempotency Check: only the SAME shop AND the SAME creator is an
  --    idempotent replay; any other owner of the id (another shop, or another
  --    member of this shop) is a conflict, never a success for a payment not
  --    recorded. Runs before D) so a replay of an applied payment returns its
  --    original id.
  SELECT shop_id, user_id, payload_hash INTO v_existing_shop, v_existing_user, v_existing_hash
    FROM public.customer_payments WHERE id = v_payment_id;
  IF FOUND THEN
    IF v_existing_shop = v_shop_id AND v_existing_user = auth.uid() THEN
      IF v_existing_hash IS NULL OR v_existing_hash IS NOT DISTINCT FROM v_hash THEN
        RETURN v_payment_id;
      END IF;
      RAISE EXCEPTION 'Idempotency conflict: this payment was already recorded with different details. Check the customer''s payments before recording it again.'
        USING ERRCODE = '23505', DETAIL = 'idempotency_mismatch';
    END IF;
    RAISE EXCEPTION 'Sync conflict: this payment id is already used by another shop or user. The payment was not recorded.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
  END IF;

  -- [sales-integrity:begin] A payment is money received: it must be positive
  -- (a negative one would silently ADD debt). Any amount above the customer's
  -- debt stays on the balance as credit. After the replay check, so an
  -- accepted payment's retry still returns its id.
  IF v_amount IS NULL OR v_amount <= 0 THEN
    RAISE EXCEPTION 'Invalid payment: the amount must be greater than 0' USING ERRCODE = '22023';
  END IF;
  -- [sales-integrity:end]

  -- D) Verify Customer Ownership
  IF NOT EXISTS (
    SELECT 1 FROM public.customers
    WHERE id = v_customer_id AND shop_id = v_shop_id
  ) THEN
    RAISE EXCEPTION 'Customer does not belong to this shop' USING ERRCODE = '42501';
  END IF;

  -- E) Insert Payment (Force auth.uid())
  -- [idem-fingerprint:guard] A new payment is never recorded without a fingerprint: a NULL one would
  -- read later as a legacy row (replays with any payload). Every payload the function accepts has
  -- one, so this is unreachable for a valid request.
  IF v_hash IS NULL THEN
    RAISE EXCEPTION 'Invalid payment: the payment details could not be read' USING ERRCODE = '22023';
  END IF;

  -- [idem-fingerprint:race] A concurrent request with the SAME payment id waits here for the first
  -- one's commit and then hits the primary key. The sub-transaction rolls back only this INSERT,
  -- re-reads the committed row and applies the same decision as the fast path above.
  BEGIN
    INSERT INTO public.customer_payments (
      id, shop_id, customer_id, amount, note, user_id, created_at, payload_hash
    )
    VALUES (
      v_payment_id,
      v_shop_id,
      v_customer_id,
      v_amount,
      NULLIF(p_payment->>'note', ''),
      auth.uid(),
      COALESCE((p_payment->>'created_at')::timestamptz, now()),
      v_hash
    );
  EXCEPTION WHEN unique_violation THEN
    SELECT shop_id, user_id, payload_hash INTO v_existing_shop, v_existing_user, v_existing_hash
      FROM public.customer_payments WHERE id = v_payment_id;
    IF NOT FOUND THEN
      RAISE;
    END IF;
    IF v_existing_shop IS DISTINCT FROM v_shop_id OR v_existing_user IS DISTINCT FROM auth.uid() THEN
      RAISE EXCEPTION 'Sync conflict: this payment id is already used by another shop or user. The payment was not recorded.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
    END IF;
    IF v_existing_hash IS NULL OR v_existing_hash IS NOT DISTINCT FROM v_hash THEN
      RETURN v_payment_id;
    END IF;
    RAISE EXCEPTION 'Idempotency conflict: this payment was already recorded with different details. Check the customer''s payments before recording it again.'
        USING ERRCODE = '23505', DETAIL = 'idempotency_mismatch';
  END;

  -- F) Atomic Balance Update
  UPDATE public.customers
  SET balance = balance + v_amount,
      updated_at = now()
  WHERE id = v_customer_id;

  RETURN v_payment_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp;


-- ─── 6. process_customer_return ───────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.process_customer_return(
  p_return jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_return_id       uuid;
  v_existing_id     uuid;
  v_claimed_id      uuid;
  v_shop_id         uuid;
  v_customer_id     uuid;
  v_sale_id         uuid;
  v_sale_item_id    uuid;
  v_product_id      uuid;
  v_variant_id      uuid;
  v_room_id         uuid;
  v_quantity        integer;
  v_unit_price      numeric;
  v_refund_amount   numeric;
  v_refund_method   text;
  v_reason          text;
  v_idempotency_key text;
  v_sale_status     text;
  v_sale_customer_id uuid;
  v_si_sale_id      uuid;
  v_si_product_id   uuid;
  v_si_variant_id   uuid;
  v_si_quantity     integer;
  v_si_returned     integer;
  v_si_unit_price   numeric;
  v_prod_room_id    uuid;
  v_target_room_id  uuid;
  v_current_qty     integer;
  v_new_qty         integer;
  v_user_id         uuid;
  v_device_id       text;
  v_now             timestamptz;
  v_hash            text;
  v_existing_hash   text;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;

  v_user_id         := auth.uid();
  v_return_id       := COALESCE(NULLIF(p_return->>'id', '')::uuid, gen_random_uuid());
  v_shop_id         := (p_return->>'shop_id')::uuid;
  v_customer_id     := NULLIF(p_return->>'customer_id', '')::uuid;
  v_sale_id         := NULLIF(p_return->>'sale_id', '')::uuid;
  v_sale_item_id    := NULLIF(p_return->>'sale_item_id', '')::uuid;
  v_product_id      := (p_return->>'product_id')::uuid;
  v_variant_id      := NULLIF(p_return->>'variant_id', '')::uuid;
  v_room_id         := NULLIF(p_return->>'room_id', '')::uuid;
  v_quantity        := (p_return->>'quantity')::integer;
  v_unit_price      := COALESCE((p_return->>'unit_price')::numeric, 0);
  v_refund_amount   := COALESCE((p_return->>'refund_amount')::numeric, v_quantity * v_unit_price);
  v_refund_method   := COALESCE(NULLIF(p_return->>'refund_method', ''), 'credit');
  v_reason          := NULLIF(p_return->>'reason', '');
  v_idempotency_key := NULLIF(btrim(COALESCE(p_return->>'idempotency_key', '')), '');
  v_device_id       := COALESCE(p_return->>'device_id', 'server');
  v_now             := now();
  -- [idem-fingerprint] the request's meaning, independent of transport (see _return_payload_hash)
  v_hash            := public._return_payload_hash(p_return);

  -- Shop authorization
  IF NOT EXISTS (
    SELECT 1 FROM public.shop_members
    WHERE shop_id = v_shop_id AND user_id = v_user_id
  ) THEN
    RAISE EXCEPTION 'Not authorized for this shop' USING ERRCODE = '42501';
  END IF;

  -- Only the SAME shop AND the SAME creator (user_id) is an idempotent
  -- replay. An id or key already used by another shop, or by another member
  -- of this shop, is a conflict, never a success for a return not processed
  -- (every lookup below also matches this shop and creator only).
  IF EXISTS (
    SELECT 1 FROM public.customer_returns
     WHERE id = v_return_id
       AND (shop_id IS DISTINCT FROM v_shop_id OR user_id IS DISTINCT FROM v_user_id)
  ) THEN
    RAISE EXCEPTION 'Sync conflict: this return id is already used by another shop or user. The return was not processed.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
  END IF;
  IF v_idempotency_key IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.customer_returns
     WHERE shop_id = v_shop_id
       AND idempotency_key = v_idempotency_key
       AND user_id IS DISTINCT FROM v_user_id
  ) THEN
    RAISE EXCEPTION 'Sync conflict: this return idempotency key is already used by another user. The return was not processed.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
  END IF;

  -- Idempotency fast path: an already-processed request returns its ORIGINAL
  -- id before any validation, so offline replays succeed even after the line
  -- was used up or the payload is otherwise no longer acceptable.
  SELECT id, payload_hash INTO v_existing_id, v_existing_hash
    FROM public.customer_returns
   WHERE id = v_return_id AND shop_id = v_shop_id AND user_id = v_user_id;
  IF FOUND THEN
    IF v_existing_hash IS NULL OR v_existing_hash IS NOT DISTINCT FROM v_hash THEN
      RETURN v_existing_id;
    END IF;
    RAISE EXCEPTION 'Idempotency conflict: this return was already processed with different details. Check the sale''s returns before processing it again.'
        USING ERRCODE = '23505', DETAIL = 'idempotency_mismatch';
  END IF;

  IF v_idempotency_key IS NOT NULL THEN
    SELECT id, payload_hash INTO v_existing_id, v_existing_hash
      FROM public.customer_returns
     WHERE shop_id = v_shop_id AND idempotency_key = v_idempotency_key
       AND user_id = v_user_id
     LIMIT 1;
    IF FOUND THEN
      IF v_existing_hash IS NULL OR v_existing_hash IS NOT DISTINCT FROM v_hash THEN
        RETURN v_existing_id;
      END IF;
      RAISE EXCEPTION 'Idempotency conflict: this return was already processed with different details. Check the sale''s returns before processing it again.'
        USING ERRCODE = '23505', DETAIL = 'idempotency_mismatch';
    END IF;
  END IF;

  IF v_quantity IS NULL OR v_quantity <= 0 THEN
    RAISE EXCEPTION 'Return quantity must be greater than zero' USING ERRCODE = '22023';
  END IF;

  -- Refunds must be tied to the sale line being returned.
  IF v_sale_id IS NULL OR v_sale_item_id IS NULL THEN
    RAISE EXCEPTION 'Invalid return: select the sale and the sale item being returned' USING ERRCODE = '22023';
  END IF;

  -- Lock 1: the sale. Serializes every return and void of this sale.
  SELECT status, customer_id INTO v_sale_status, v_sale_customer_id
    FROM public.sales
   WHERE id = v_sale_id AND shop_id = v_shop_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Sale does not belong to this shop' USING ERRCODE = '42501';
  END IF;

  -- Idempotency re-check under the lock: a duplicate that raced the original
  -- past the fast path sees the committed row now and returns its id.
  SELECT id, payload_hash INTO v_existing_id, v_existing_hash
    FROM public.customer_returns
   WHERE user_id = v_user_id
     AND ((id = v_return_id AND shop_id = v_shop_id)
      OR (v_idempotency_key IS NOT NULL
          AND shop_id = v_shop_id
          AND idempotency_key = v_idempotency_key))
   ORDER BY (id = v_return_id) DESC
   LIMIT 1;
  IF FOUND THEN
    IF v_existing_hash IS NULL OR v_existing_hash IS NOT DISTINCT FROM v_hash THEN
      RETURN v_existing_id;
    END IF;
    RAISE EXCEPTION 'Idempotency conflict: this return was already processed with different details. Check the sale''s returns before processing it again.'
        USING ERRCODE = '23505', DETAIL = 'idempotency_mismatch';
  END IF;

  IF v_sale_status = 'voided' THEN
    RAISE EXCEPTION 'Invalid return: this sale has been voided' USING ERRCODE = '22023';
  END IF;

  -- [sales-integrity:begin] Who is credited is decided by the ORIGINAL sale, not
  -- by the payload: a customer named in the payload must be the sale's customer
  -- (a walk-in sale has none), and the credit below goes to the sale's customer.
  -- Runs after both replay checks, so a return accepted earlier is still
  -- answered with its id.
  -- (a customer of another shop keeps the established refusal and message)
  IF v_customer_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.customers WHERE id = v_customer_id AND shop_id = v_shop_id
  ) THEN
    RAISE EXCEPTION 'Customer does not belong to this shop' USING ERRCODE = '42501';
  END IF;
  IF v_customer_id IS NOT NULL AND v_customer_id IS DISTINCT FROM v_sale_customer_id THEN
    RAISE EXCEPTION 'Invalid return: the customer does not match the sale' USING ERRCODE = '22023';
  END IF;
  v_customer_id := v_sale_customer_id;
  -- [sales-integrity:end]

  -- Lock 2: the sale line. Must belong to this sale and match the product.
  SELECT sale_id, product_id, variant_id, quantity, returned_quantity, unit_price
    INTO v_si_sale_id, v_si_product_id, v_si_variant_id, v_si_quantity, v_si_returned, v_si_unit_price
    FROM public.sale_items
   WHERE id = v_sale_item_id
   FOR UPDATE;

  IF NOT FOUND OR v_si_sale_id <> v_sale_id THEN
    RAISE EXCEPTION 'Sale item does not belong to the selected sale' USING ERRCODE = '22023';
  END IF;

  IF v_si_product_id IS DISTINCT FROM v_product_id
     OR v_si_variant_id IS DISTINCT FROM v_variant_id THEN
    RAISE EXCEPTION 'Returned product does not match the sale item' USING ERRCODE = '22023';
  END IF;

  IF v_si_returned + v_quantity > v_si_quantity THEN
    RAISE EXCEPTION 'Invalid return: only % of % units are still returnable',
      GREATEST(v_si_quantity - v_si_returned, 0), v_si_quantity
      USING ERRCODE = '22023';
  END IF;

  -- [sales-integrity:begin] The refund is derived from the ORIGINAL sale line:
  -- the unit price is the price it was sold at (any price the payload sent is
  -- ignored), and a refund can never exceed the value of the quantity returned.
  -- A smaller refund is allowed. Nothing else about returns changes.
  v_unit_price    := COALESCE(v_si_unit_price, 0);
  v_refund_amount := COALESCE(NULLIF(p_return->>'refund_amount', '')::numeric, v_quantity * v_unit_price);
  IF v_refund_amount < 0 OR round(v_refund_amount, 2) > round(v_quantity * v_unit_price, 2) THEN
    RAISE EXCEPTION 'Invalid return: the refund cannot exceed % (% x the price it was sold at)',
      round(v_quantity * v_unit_price, 2), v_quantity
      USING ERRCODE = '22023';
  END IF;
  -- [sales-integrity:end]

  -- Lock 3: the product (must belong to this shop).
  SELECT room_id, quantity INTO v_prod_room_id, v_current_qty
    FROM public.products
   WHERE id = v_product_id AND shop_id = v_shop_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product % not found in this shop', v_product_id USING ERRCODE = 'P0002';
  END IF;

  -- Lock 4: the variant (must belong to the product); variant products need one.
  IF v_variant_id IS NOT NULL THEN
    SELECT quantity INTO v_current_qty
      FROM public.product_variants
     WHERE id = v_variant_id AND product_id = v_product_id
     FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Variant % not found for product %', v_variant_id, v_product_id USING ERRCODE = 'P0002';
    END IF;
  ELSIF EXISTS (SELECT 1 FROM public.product_variants WHERE product_id = v_product_id) THEN
    RAISE EXCEPTION 'Choose which variant is being returned' USING ERRCODE = '22023';
  END IF;

  -- Location must belong to this shop.
  IF v_room_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.rooms WHERE id = v_room_id AND shop_id = v_shop_id
  ) THEN
    RAISE EXCEPTION 'Selected location does not belong to this shop' USING ERRCODE = '42501';
  END IF;

  -- Customer must belong to this shop.
  IF v_customer_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.customers WHERE id = v_customer_id AND shop_id = v_shop_id
  ) THEN
    RAISE EXCEPTION 'Customer does not belong to this shop' USING ERRCODE = '42501';
  END IF;

  v_target_room_id := COALESCE(v_room_id, v_prod_room_id);
  v_new_qty := v_current_qty + v_quantity;

  -- [idem-fingerprint:guard] A new return is never recorded without a fingerprint: a NULL one would
  -- read later as a legacy row (replays with any payload). Every payload the function accepts has
  -- one, so this is unreachable for a valid request.
  IF v_hash IS NULL THEN
    RAISE EXCEPTION 'Invalid return: the return details could not be read' USING ERRCODE = '22023';
  END IF;

  -- Claim the return id (exactly-once gate; covers PK and idempotency index).
  INSERT INTO public.customer_returns (
    id, shop_id, customer_id, sale_id, sale_item_id, product_id, variant_id,
    room_id, quantity, unit_price, refund_amount, refund_method, reason,
    user_id, created_at, metadata, idempotency_key, payload_hash
  ) VALUES (
    v_return_id, v_shop_id, v_customer_id, v_sale_id, v_sale_item_id, v_product_id, v_variant_id,
    v_target_room_id, v_quantity, v_unit_price, v_refund_amount, v_refund_method, v_reason,
    v_user_id, v_now,
    jsonb_build_object(
      'recorded_by', v_user_id,
      'device_id', v_device_id
    ),
    v_idempotency_key, v_hash
  )
  ON CONFLICT DO NOTHING
  RETURNING id INTO v_claimed_id;

  IF v_claimed_id IS NULL THEN
    -- Lost the claim: only a row of THIS shop AND creator is an idempotent
    -- success (a concurrent claim by anyone else is a conflict).
    SELECT id, payload_hash INTO v_existing_id, v_existing_hash
      FROM public.customer_returns
     WHERE user_id = v_user_id
       AND ((id = v_return_id AND shop_id = v_shop_id)
        OR (v_idempotency_key IS NOT NULL
            AND shop_id = v_shop_id
            AND idempotency_key = v_idempotency_key))
     ORDER BY (id = v_return_id) DESC
     LIMIT 1;
    IF v_existing_id IS NULL THEN
      RAISE EXCEPTION 'Sync conflict: this return id or idempotency key is already used by another shop or user. The return was not processed.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
    END IF;
    IF v_existing_hash IS NULL OR v_existing_hash IS NOT DISTINCT FROM v_hash THEN
      RETURN v_existing_id;
    END IF;
    RAISE EXCEPTION 'Idempotency conflict: this return was already processed with different details. Check the sale''s returns before processing it again.'
        USING ERRCODE = '23505', DETAIL = 'idempotency_mismatch';
  END IF;

  -- Counter, atomically with the return row (same transaction). The guard is
  -- redundant under the sale-item lock; chk_sale_items_returned_quantity is the
  -- final backstop for any other writer.
  UPDATE public.sale_items
     SET returned_quantity = returned_quantity + v_quantity
   WHERE id = v_sale_item_id
     AND returned_quantity + v_quantity <= quantity;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invalid return: only % of % units are still returnable',
      GREATEST(v_si_quantity - v_si_returned, 0), v_si_quantity
      USING ERRCODE = '22023';
  END IF;

  -- Suspend totals->levels triggers while the exact room is adjusted (see
  -- 20261107140000); leave them on when there is no target room.
  IF v_target_room_id IS NOT NULL THEN
    PERFORM set_config('app.skip_level_sync', 'on', true);
  ELSE
    PERFORM set_config('app.skip_level_sync', 'off', true);
  END IF;

  IF v_variant_id IS NOT NULL THEN
    UPDATE public.product_variants
       SET quantity = v_new_qty
     WHERE id = v_variant_id;
  ELSE
    UPDATE public.products
       SET quantity = v_new_qty, updated_at = v_now
     WHERE id = v_product_id;
  END IF;

  IF v_target_room_id IS NOT NULL THEN
    PERFORM public.adjust_inventory_level(v_shop_id, v_target_room_id, v_product_id, v_variant_id, v_quantity);
  END IF;
  PERFORM set_config('app.skip_level_sync', 'off', true);

  INSERT INTO public.stock_movements (
    shop_id, product_id, variant_id, type, delta, snapshot_qty,
    device_id, reason, user_id, synced, created_at
  ) VALUES (
    v_shop_id, v_product_id, v_variant_id, 'IN', v_quantity,
    v_new_qty,
    v_device_id, 'adjustment', v_user_id, true, v_now
  );

  INSERT INTO public.inventory_movements (
    shop_id, product_id, variant_id, movement_type, quantity,
    quantity_before, quantity_after, from_location_id, to_location_id,
    reference_id, reference_type, performed_by, created_at, reason,
    metadata, idempotency_key
  ) VALUES (
    v_shop_id, v_product_id, v_variant_id, 'RETURN', v_quantity,
    v_current_qty, v_new_qty,
    NULL, v_target_room_id,
    v_return_id, 'customer_return', v_user_id, v_now,
    COALESCE(v_reason, 'Customer product return'),
    jsonb_build_object(
      'sale_id', v_sale_id,
      'sale_item_id', v_sale_item_id,
      'customer_id', v_customer_id,
      'refund_amount', v_refund_amount,
      'refund_method', v_refund_method,
      'unit_price', v_unit_price,
      'reason', v_reason
    ),
    'return:' || v_return_id::text
  )
  ON CONFLICT (shop_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

  IF v_customer_id IS NOT NULL AND v_refund_amount > 0 AND v_refund_method = 'credit' THEN
    UPDATE public.customers
       SET balance = balance + v_refund_amount, updated_at = v_now
     WHERE id = v_customer_id AND shop_id = v_shop_id;
  END IF;

  RETURN v_return_id;
END;
$$;


-- ─── 7. record_inventory_movement ─────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.record_inventory_movement(
  p_movement jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  c_window          CONSTANT interval := interval '14 days';
  c_skew            CONSTANT interval := interval '5 minutes';
  v_user            uuid := auth.uid();
  v_now             timestamptz := now();

  v_movement_id     uuid;
  v_shop_id         uuid;
  v_product_id      uuid;
  v_variant_id      uuid;
  v_explicit_loc    uuid;
  v_location_id     uuid;
  v_rooms           uuid[];
  v_movement_type   text;
  v_raw_qty         bigint;
  v_abs_qty         integer;
  v_quantity        integer;
  v_reason          text;
  v_ref_id          uuid;
  v_ref_type        text;
  v_idempotency_key text;
  v_metadata        jsonb := '{}'::jsonb;
  v_client_created  timestamptz;
  v_created_at      timestamptz;

  v_prod_qty        integer;
  v_prod_room       uuid;
  v_current_qty     integer;
  v_new_qty         integer;
  v_level_qty       integer;

  v_existing_id     uuid;
  v_existing_shop   uuid;
  v_existing_user   uuid;
  v_found_by_id     boolean;
  v_rows            integer;
  v_ref_ok          boolean;
  v_hash            text;
  v_existing_hash   text;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;

  IF p_movement IS NULL OR jsonb_typeof(p_movement) <> 'object' THEN
    RAISE EXCEPTION 'Invalid movement: expected a JSON object';
  END IF;

  v_movement_id     := COALESCE(NULLIF(p_movement->>'id', '')::uuid, gen_random_uuid());
  v_shop_id         := (p_movement->>'shop_id')::uuid;
  v_product_id      := (p_movement->>'product_id')::uuid;
  v_variant_id      := NULLIF(p_movement->>'variant_id', '')::uuid;
  v_explicit_loc    := NULLIF(p_movement->>'location_id', '')::uuid;
  v_movement_type   := UPPER(p_movement->>'movement_type');
  v_reason          := p_movement->>'reason';
  v_ref_id          := NULLIF(p_movement->>'reference_id', '')::uuid;
  v_ref_type        := NULLIF(btrim(p_movement->>'reference_type'), '');
  v_idempotency_key := NULLIF(p_movement->>'idempotency_key', '');
  v_client_created  := (p_movement->>'created_at')::timestamptz;

  -- [qty-positive:parse:begin] The quantity must be a whole number. Anything the old
  -- ::bigint cast accepted still parses exactly as before (so a movement applied earlier
  -- still replays); what it rejected (2.5, 'abc', out of range) used to surface as a raw
  -- 22P02 / 22003 and now gets the same clean refusal as a negative quantity. Never
  -- recorded, never recordable: it depends on the payload alone.
  BEGIN
    v_raw_qty := (p_movement->>'quantity')::bigint;
  EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
    RAISE EXCEPTION 'Invalid movement: quantity must be a whole number greater than 0' USING ERRCODE = '22023';
  END;
  -- [qty-positive:parse:end]

  IF v_raw_qty IS NULL OR ABS(v_raw_qty) < 1 THEN
    RAISE EXCEPTION 'Movement quantity must be greater than zero';
  END IF;
  IF ABS(v_raw_qty) > 2147483647 THEN
    RAISE EXCEPTION 'Invalid movement: quantity is too large';
  END IF;
  v_abs_qty := ABS(v_raw_qty)::integer;

  IF NOT EXISTS (
    SELECT 1 FROM public.shop_members
    WHERE shop_id = v_shop_id AND user_id = v_user
  ) THEN
    RAISE EXCEPTION 'Not authorized' USING ERRCODE = '42501';
  END IF;

  -- Reserved key shapes: record_sale, void_sale, process_customer_return and
  -- transfer_stock write their ledger rows with SYSTEM-DERIVED keys, always
  -- ON CONFLICT (shop_id, idempotency_key) DO NOTHING. A client that could
  -- claim such a key first would make the real operation apply its stock
  -- change while its ledger row is silently skipped. Client keys therefore may
  -- not take any of these shapes (the app's own keys are adj_<uuid> or a
  -- command uuid):
  --   <anything>:item:<uuid>   <anything>:ord:<digits>      (record_sale)
  --   void:...                 return:...                   (void / return)
  --   transfer_out:...         transfer_in:...              (transfer_stock)
  IF v_idempotency_key IS NOT NULL AND (
       v_idempotency_key ~* '^(void|return|transfer_out|transfer_in):'
    OR v_idempotency_key ~* ':item:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    OR v_idempotency_key ~* ':ord:[0-9]+$'
  ) THEN
    RAISE EXCEPTION 'Invalid idempotency_key: this form is reserved for system-generated ledger entries.' USING ERRCODE = '22023';
  END IF;
  IF v_idempotency_key IS NOT NULL AND char_length(v_idempotency_key) > 200 THEN
    RAISE EXCEPTION 'Invalid idempotency_key: too long (max 200 characters).' USING ERRCODE = '22023';
  END IF;

  -- [idem-fingerprint] the request's meaning, independent of transport (see _movement_payload_hash)
  v_hash := public._movement_payload_hash(p_movement);

  -- ── Replay fast path (BEFORE the content rules, on purpose) ────────────────
  -- A movement applied before these rules existed must still replay as an
  -- idempotent success. Only the SAME shop AND the SAME creator is a replay;
  -- any other owner of the id or key is a conflict, never a success for a
  -- movement that was not made. One statement covers id and key.
  SELECT m.id, m.shop_id, m.performed_by, (m.id = v_movement_id), m.payload_hash
    INTO v_existing_id, v_existing_shop, v_existing_user, v_found_by_id, v_existing_hash
    FROM public.inventory_movements m
   WHERE m.id = v_movement_id
      OR (v_idempotency_key IS NOT NULL AND m.shop_id = v_shop_id AND m.idempotency_key = v_idempotency_key)
   ORDER BY (m.id = v_movement_id) DESC
   LIMIT 1;
  IF FOUND THEN
    IF v_found_by_id THEN
      IF v_existing_shop = v_shop_id AND v_existing_user = v_user THEN
        IF v_existing_hash IS NULL OR v_existing_hash IS NOT DISTINCT FROM v_hash THEN
          RETURN v_existing_id;
        END IF;
        RAISE EXCEPTION 'Idempotency conflict: this stock movement was already recorded with different details. Check the stock history before recording it again.'
        USING ERRCODE = '23505', DETAIL = 'idempotency_mismatch';
      END IF;
      RAISE EXCEPTION 'Sync conflict: this stock movement id is already used by another shop or user. The movement was not recorded.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
    END IF;
    IF v_existing_user = v_user THEN
      IF v_existing_hash IS NULL OR v_existing_hash IS NOT DISTINCT FROM v_hash THEN
        RETURN v_existing_id;
      END IF;
      RAISE EXCEPTION 'Idempotency conflict: this stock movement was already recorded with different details. Check the stock history before recording it again.'
        USING ERRCODE = '23505', DETAIL = 'idempotency_mismatch';
    END IF;
    RAISE EXCEPTION 'Sync conflict: this stock movement idempotency key is already used by another user. The movement was not recorded.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
  END IF;

  -- ── Content rules ───────────────────────────────────────────────────────────
  -- [qty-positive:negative:begin] A movement quantity is a POSITIVE MAGNITUDE: the
  -- direction comes only from movement_type (ADJUSTMENT_OUT / DAMAGE / LOSS take stock
  -- out, every other client type puts it in). Until now ABS() turned -50 on a RESTOCK
  -- into +50. Refused here, AFTER the replay fast path on purpose: a movement that was
  -- applied under the old ABS() behaviour must keep replaying as a success (refusing
  -- that replay would read as "never recorded" to the offline client, which would then
  -- discard the entry and reverse local stock the server still holds). Zero and NULL
  -- are refused above, before the replay path, with their original message.
  IF v_raw_qty < 0 THEN
    RAISE EXCEPTION 'Invalid movement: quantity must be a whole number greater than 0' USING ERRCODE = '22023';
  END IF;
  -- [qty-positive:negative:end]

  -- Type: only what the UI and the offline queue actually send. The
  -- system-owned types are written by record_sale, void_sale, transfer_stock
  -- and the product trigger, never by a client.
  IF v_movement_type IN ('RECEIVE', 'RESTOCK', 'ADJUSTMENT_IN', 'RETURN', 'FOUND') THEN
    v_quantity := v_abs_qty;
  ELSIF v_movement_type IN ('ADJUSTMENT_OUT', 'DAMAGE', 'LOSS') THEN
    v_quantity := -v_abs_qty;
  ELSIF v_movement_type IN ('SALE', 'SALE_VOID', 'TRANSFER_OUT', 'TRANSFER_IN', 'INITIAL_STOCK') THEN
    RAISE EXCEPTION 'Invalid movement_type: % is recorded by the system and cannot be created here', v_movement_type;
  ELSE
    RAISE EXCEPTION 'Invalid movement_type: %', v_movement_type;
  END IF;

  IF v_reason IS NOT NULL AND char_length(v_reason) > 500 THEN
    RAISE EXCEPTION 'Reason is too long (max 500 characters)';
  END IF;
  IF v_ref_type IS NOT NULL AND char_length(v_ref_type) > 50 THEN
    RAISE EXCEPTION 'Invalid reference_type: too long (max 50 characters)';
  END IF;

  -- Metadata: reduced to the keys the app really sends. reference_note (text,
  -- capped) comes from the stock-adjustment modal; previous_quantity and
  -- new_quantity (numbers only) from the size card. Anything else (including the
  -- server-set keys below, and system keys such as transfer_id / dest_shop_name
  -- / sale_id) is dropped, not rejected, so an old queued entry still syncs.
  IF jsonb_typeof(p_movement->'metadata') = 'object' THEN
    SELECT COALESCE(jsonb_object_agg(
             e.key,
             CASE WHEN e.key = 'reference_note' THEN to_jsonb(left(e.value #>> '{}', 500)) ELSE e.value END
           ), '{}'::jsonb)
      INTO v_metadata
      FROM jsonb_each(p_movement->'metadata') AS e
     WHERE (e.key = 'reference_note' AND jsonb_typeof(e.value) = 'string')
        OR (e.key IN ('previous_quantity', 'new_quantity') AND jsonb_typeof(e.value) = 'number');
  END IF;

  -- created_at: kept when plausible, otherwise replaced by the server clock with
  -- the original preserved by the server (never client-controlled).
  IF v_client_created IS NULL THEN
    v_created_at := v_now;
  ELSIF v_client_created > v_now + c_skew THEN
    v_created_at := v_now;
    v_metadata := v_metadata || jsonb_build_object('client_created_at', v_client_created, 'created_at_adjusted', 'future');
  ELSIF v_client_created < v_now - c_window THEN
    v_created_at := v_now;
    v_metadata := v_metadata || jsonb_build_object('client_created_at', v_client_created, 'created_at_adjusted', 'older_than_14_days');
  ELSE
    v_created_at := LEAST(v_client_created, v_now);
  END IF;

  -- Reference: a non-null id must point at a row of a KNOWN type that belongs to
  -- THIS shop. A missing row and another shop's row give the same error.
  IF v_ref_id IS NOT NULL THEN
    IF v_ref_type IS NULL THEN
      RAISE EXCEPTION 'Invalid reference: a reference id needs a reference_type';
    END IF;
    CASE lower(v_ref_type)
      WHEN 'sale' THEN
        SELECT EXISTS (SELECT 1 FROM public.sales WHERE id = v_ref_id AND shop_id = v_shop_id) INTO v_ref_ok;
      WHEN 'purchase_order' THEN
        SELECT EXISTS (SELECT 1 FROM public.purchase_orders WHERE id = v_ref_id AND shop_id = v_shop_id) INTO v_ref_ok;
      WHEN 'transfer' THEN
        SELECT EXISTS (SELECT 1 FROM public.stock_transfers WHERE id = v_ref_id AND (from_shop_id = v_shop_id OR to_shop_id = v_shop_id)) INTO v_ref_ok;
      WHEN 'customer_return' THEN
        SELECT EXISTS (SELECT 1 FROM public.customer_returns WHERE id = v_ref_id AND shop_id = v_shop_id) INTO v_ref_ok;
      ELSE
        RAISE EXCEPTION 'Invalid reference_type: %', v_ref_type;
    END CASE;
    IF NOT v_ref_ok THEN
      RAISE EXCEPTION 'Reference not found';
    END IF;
  END IF;

  -- ── Locks: product -> variant -> level, the order every stock writer uses ───
  -- The product is looked up and locked in ONE statement, scoped to the shop
  -- the caller belongs to: a missing product and another shop's product give
  -- the same error.
  SELECT p.quantity, p.room_id
    INTO v_prod_qty, v_prod_room
    FROM public.products p
   WHERE p.id = v_product_id AND p.shop_id = v_shop_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product not found';
  END IF;

  -- Replay re-check UNDER the lock: a concurrent identical retry that waited
  -- for this lock now finds the committed row and returns idempotently instead
  -- of dying on the unique index. (Same rules as the fast path above.)
  SELECT m.id, m.shop_id, m.performed_by, (m.id = v_movement_id), m.payload_hash
    INTO v_existing_id, v_existing_shop, v_existing_user, v_found_by_id, v_existing_hash
    FROM public.inventory_movements m
   WHERE m.id = v_movement_id
      OR (v_idempotency_key IS NOT NULL AND m.shop_id = v_shop_id AND m.idempotency_key = v_idempotency_key)
   ORDER BY (m.id = v_movement_id) DESC
   LIMIT 1;
  IF FOUND THEN
    IF v_found_by_id THEN
      IF v_existing_shop = v_shop_id AND v_existing_user = v_user THEN
        IF v_existing_hash IS NULL OR v_existing_hash IS NOT DISTINCT FROM v_hash THEN
          RETURN v_existing_id;
        END IF;
        RAISE EXCEPTION 'Idempotency conflict: this stock movement was already recorded with different details. Check the stock history before recording it again.'
        USING ERRCODE = '23505', DETAIL = 'idempotency_mismatch';
      END IF;
      RAISE EXCEPTION 'Sync conflict: this stock movement id is already used by another shop or user. The movement was not recorded.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
    END IF;
    IF v_existing_user = v_user THEN
      IF v_existing_hash IS NULL OR v_existing_hash IS NOT DISTINCT FROM v_hash THEN
        RETURN v_existing_id;
      END IF;
      RAISE EXCEPTION 'Idempotency conflict: this stock movement was already recorded with different details. Check the stock history before recording it again.'
        USING ERRCODE = '23505', DETAIL = 'idempotency_mismatch';
    END IF;
    RAISE EXCEPTION 'Sync conflict: this stock movement idempotency key is already used by another user. The movement was not recorded.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
  END IF;

  -- [size-required:begin] A PRODUCT THAT HAS SIZES KEEPS ITS STOCK ON ITS SIZES.
  -- A movement with no variant_id on such a product changed the PARENT's total (a
  -- hidden number the product page ignores while the sizes' quantities stayed
  -- the same), so a restock "worked" and added nothing visible. The caller must
  -- name the size. After the product lock and the replay re-check (an entry that
  -- applied before this rule still replays), before the location is resolved (so a
  -- room-less sized product is told which size, not which location). "Has sizes"
  -- means product_variants rows, the same definition the screens use.
  IF v_variant_id IS NULL AND EXISTS (
    SELECT 1 FROM public.product_variants sz WHERE sz.product_id = v_product_id
  ) THEN
    RAISE EXCEPTION 'Choose which size to adjust: this product has sizes, so stock is changed on a size, not on the product';
  END IF;
  -- [size-required:end]

  IF v_explicit_loc IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.rooms WHERE id = v_explicit_loc AND shop_id = v_shop_id
  ) THEN
    RAISE EXCEPTION 'Location does not belong to this shop' USING ERRCODE = '42501';
  END IF;

  IF v_variant_id IS NOT NULL THEN
    SELECT v.quantity
      INTO v_current_qty
      FROM public.product_variants v
     WHERE v.id = v_variant_id AND v.product_id = v_product_id
       FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Variant not found';
    END IF;
  ELSE
    v_current_qty := v_prod_qty;
  END IF;

  -- ── Location: always a real room of THIS shop before anything is written ────
  -- (the product and size rows are locked, so the set of level rows cannot
  -- change under us: every stock writer takes the product lock first)
  v_location_id := COALESCE(v_explicit_loc, v_prod_room);
  IF v_explicit_loc IS NULL THEN
    IF v_location_id IS NOT NULL THEN
      -- The product's own default room. Rows written before manage_product
      -- checked its room (20261107190000) may point into another shop.
      IF NOT EXISTS (
        SELECT 1 FROM public.rooms WHERE id = v_location_id AND shop_id = v_shop_id
      ) THEN
        RAISE EXCEPTION 'Location does not belong to this shop' USING ERRCODE = '42501';
      END IF;
    ELSE
      -- No location sent and no default room: the item's ONLY existing level row
      -- is unambiguous; anything else cannot be resolved without guessing.
      SELECT array_agg(s.room_id)
        INTO v_rooms
        FROM (
          SELECT l.room_id
            FROM public.inventory_levels l
           WHERE l.shop_id = v_shop_id AND l.product_id = v_product_id
             AND l.variant_id IS NOT DISTINCT FROM v_variant_id
           LIMIT 2
        ) s;
      IF v_rooms IS NULL THEN
        RAISE EXCEPTION 'Choose a location for this movement: this item has no default location and no stock location yet';
      ELSIF cardinality(v_rooms) > 1 THEN
        RAISE EXCEPTION 'Choose a location for this movement: this item has stock in more than one location';
      END IF;
      v_location_id := v_rooms[1];
    END IF;
  END IF;

  -- ── Stock validation on the CURRENT, LOCKED values ──────────────────────────
  IF v_quantity < 0 THEN
    -- A location the caller chose is checked first (existing message order).
    IF v_explicit_loc IS NOT NULL THEN
      SELECT l.quantity INTO v_level_qty
        FROM public.inventory_levels l
       WHERE l.shop_id = v_shop_id AND l.room_id = v_location_id
         AND l.product_id = v_product_id AND l.variant_id IS NOT DISTINCT FROM v_variant_id
         FOR UPDATE;
      IF v_level_qty IS NULL OR v_level_qty < v_abs_qty THEN
        RAISE EXCEPTION 'Insufficient stock in chosen location (available: %, requested: %)', COALESCE(v_level_qty, 0), v_abs_qty;
      END IF;
    END IF;

    IF v_current_qty < v_abs_qty THEN
      RAISE EXCEPTION 'Insufficient stock (available: %, requested: %)', v_current_qty, v_abs_qty;
    END IF;

    -- A DEFAULTED or DERIVED location is validated too, under the lock; before,
    -- only the CHECK constraint stood between it and negative stock, surfacing
    -- as a raw 23514.
    IF v_explicit_loc IS NULL THEN
      SELECT l.quantity INTO v_level_qty
        FROM public.inventory_levels l
       WHERE l.shop_id = v_shop_id AND l.room_id = v_location_id
         AND l.product_id = v_product_id AND l.variant_id IS NOT DISTINCT FROM v_variant_id
         FOR UPDATE;
      IF v_level_qty IS NULL OR v_level_qty < v_abs_qty THEN
        RAISE EXCEPTION 'Insufficient stock in chosen location (available: %, requested: %)', COALESCE(v_level_qty, 0), v_abs_qty;
      END IF;
    END IF;
  ELSIF v_current_qty::bigint + v_quantity > 2147483647 THEN
    RAISE EXCEPTION 'Invalid movement: the resulting stock would be too large';
  END IF;

  v_new_qty := v_current_qty + v_quantity;

  -- [idem-fingerprint:guard] A new movement is never recorded without a fingerprint: a NULL one would
  -- read later as a legacy row (replays with any payload). Every payload the function accepts has
  -- one, so this is unreachable for a valid request.
  IF v_hash IS NULL THEN
    RAISE EXCEPTION 'Invalid movement: the movement details could not be read' USING ERRCODE = '22023';
  END IF;

  -- ── Writes ──────────────────────────────────────────────────────────────────
  -- Trigger-based level sync is suspended; the location level is adjusted
  -- explicitly, once, below. v_location_id is never NULL here, so the total and
  -- the room-level stock always move together.
  PERFORM set_config('app.skip_level_sync', 'on', true);

  IF v_variant_id IS NOT NULL THEN
    UPDATE public.product_variants SET quantity = v_new_qty WHERE id = v_variant_id;
  ELSE
    UPDATE public.products SET quantity = v_new_qty, updated_at = now() WHERE id = v_product_id;
  END IF;

  PERFORM public.adjust_inventory_level(v_shop_id, v_location_id, v_product_id, v_variant_id, v_quantity);
  PERFORM set_config('app.skip_level_sync', 'off', true);

  -- Immutable ledger record. ON CONFLICT turns a unique violation by ANOTHER
  -- row (for example the same key used on a different product, which the
  -- product lock cannot serialize) into the standard sync conflict; the raise
  -- rolls back the stock change above.
  INSERT INTO public.inventory_movements (
    id, shop_id, product_id, variant_id, movement_type, quantity,
    quantity_before, quantity_after,
    from_location_id, to_location_id,
    reference_id, reference_type, performed_by, created_at,
    reason, metadata, idempotency_key, payload_hash
  ) VALUES (
    v_movement_id, v_shop_id, v_product_id, v_variant_id, v_movement_type, v_quantity,
    v_current_qty, v_new_qty,
    CASE WHEN v_quantity < 0 THEN v_location_id ELSE NULL END,
    CASE WHEN v_quantity > 0 THEN v_location_id ELSE NULL END,
    v_ref_id, v_ref_type, v_user, v_created_at,
    v_reason, v_metadata, v_idempotency_key, v_hash
  ) ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    RAISE EXCEPTION 'Sync conflict: this stock movement id or key is already used by another movement. The movement was not recorded.' USING ERRCODE = '23505', DETAIL = 'sync_conflict';
  END IF;

  -- Backwards-compatible legacy stock_movements entry
  INSERT INTO public.stock_movements (
    id, shop_id, product_id, variant_id, type, delta, snapshot_qty,
    device_id, reason, user_id, synced, created_at
  ) VALUES (
    v_movement_id, v_shop_id, v_product_id, v_variant_id,
    CASE WHEN v_quantity > 0 THEN 'IN'::public.movement_type ELSE 'OUT'::public.movement_type END,
    v_abs_qty, v_new_qty,
    left(COALESCE(p_movement->>'device_id', 'server'), 100),
    CASE
      WHEN v_movement_type IN ('RESTOCK', 'RECEIVE') THEN 'restock'::public.movement_reason
      ELSE 'adjustment'::public.movement_reason
    END,
    v_user, true, v_created_at
  ) ON CONFLICT (id) DO NOTHING;

  RETURN v_movement_id;
END;
$$;


COMMIT;
