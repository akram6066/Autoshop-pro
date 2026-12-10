-- Optional shop phone number, collected at setup.
--
-- Why
--   Receipts, reports and customer contact need a shop phone. It is optional: existing shops
--   simply have none (NULL) and nothing changes for them.
--
-- Server rules (the UI validates too, but the database is what enforces them)
--   * Only an owner of the shop can set or clear it. Clients have no UPDATE privilege on shops;
--     writes go through this SECURITY DEFINER RPC, exactly like set_shop_purchasing_enabled.
--   * Blank means "no phone" (stored as NULL). Otherwise 7-20 characters: an optional leading +,
--     an optional opening bracket, then digits, spaces, dashes and brackets (e.g. +254 799 964 428, 0799-964-428).
--   * setup_owner_shop / create_additional_shop are NOT changed, so their hardened signatures,
--     grants and fingerprints stay as they are; the setup screen calls set_shop_phone right after.
--   * Settings > Shop saves name, address and phone through update_shop_details. The old screen
--     updated `shops` directly, which clients are not allowed to do (permission denied), so name and
--     address could not be saved either; this is the one supported write path.

BEGIN;

ALTER TABLE public.shops ADD COLUMN IF NOT EXISTS phone text;

ALTER TABLE public.shops
  ADD CONSTRAINT shops_phone_format
  CHECK (phone IS NULL OR phone ~ '^\+?\(?[0-9][0-9 ()-]{5,19}$');

CREATE OR REPLACE FUNCTION public.set_shop_phone(p_shop_id uuid, p_phone text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_phone text := NULLIF(btrim(COALESCE(p_phone, '')), '');
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501'; END IF;
  IF p_shop_id IS NULL OR NOT public.is_shop_owner(p_shop_id) THEN
    RAISE EXCEPTION 'Only owners can change this setting' USING ERRCODE = '42501';
  END IF;

  IF v_phone IS NOT NULL AND v_phone !~ '^\+?\(?[0-9][0-9 ()-]{5,19}$' THEN
    RAISE EXCEPTION 'Enter a valid phone number, for example +254 799 964 428' USING ERRCODE = '22023';
  END IF;

  UPDATE public.shops SET phone = v_phone WHERE id = p_shop_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Shop not found' USING ERRCODE = '42501'; END IF;
  RETURN v_phone;
END $$;

REVOKE ALL ON FUNCTION public.set_shop_phone(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_shop_phone(uuid, text) TO authenticated, service_role;

-- Settings > Shop: update name, address and phone in one owner-only call. Returns the shop row.
CREATE OR REPLACE FUNCTION public.update_shop_details(
  p_shop_id uuid, p_name text, p_address text DEFAULT NULL, p_phone text DEFAULT NULL)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_name    text := btrim(COALESCE(p_name, ''));
  v_address text := NULLIF(btrim(COALESCE(p_address, '')), '');
  v_phone   text := NULLIF(btrim(COALESCE(p_phone, '')), '');
  v_shop    public.shops%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501'; END IF;
  IF p_shop_id IS NULL OR NOT public.is_shop_owner(p_shop_id) THEN
    RAISE EXCEPTION 'Only owners can change this setting' USING ERRCODE = '42501';
  END IF;

  IF v_name = '' THEN RAISE EXCEPTION 'Shop name cannot be empty' USING ERRCODE = '22023'; END IF;
  IF length(v_name) > 200 THEN RAISE EXCEPTION 'Shop name is too long (max 200 characters)' USING ERRCODE = '22023'; END IF;
  IF length(v_address) > 500 THEN RAISE EXCEPTION 'Address is too long (max 500 characters)' USING ERRCODE = '22023'; END IF;
  IF v_phone IS NOT NULL AND v_phone !~ '^\+?\(?[0-9][0-9 ()-]{5,19}$' THEN
    RAISE EXCEPTION 'Enter a valid phone number, for example +254 799 964 428' USING ERRCODE = '22023';
  END IF;

  UPDATE public.shops SET name = v_name, address = v_address, phone = v_phone
   WHERE id = p_shop_id
   RETURNING * INTO v_shop;
  IF NOT FOUND THEN RAISE EXCEPTION 'Shop not found' USING ERRCODE = '42501'; END IF;
  RETURN to_json(v_shop);
END $$;

REVOKE ALL ON FUNCTION public.update_shop_details(uuid, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_shop_details(uuid, text, text, text) TO authenticated, service_role;

-- Fail closed: clients still cannot write shops, and anon cannot call the functions.
DO $$
BEGIN
  IF has_table_privilege('authenticated', 'public.shops', 'UPDATE')
     OR has_table_privilege('anon', 'public.shops', 'UPDATE')
     OR has_column_privilege('authenticated', 'public.shops', 'phone', 'UPDATE')
     OR has_column_privilege('anon', 'public.shops', 'phone', 'UPDATE') THEN
    RAISE EXCEPTION 'shops.phone is writable from a client role';
  END IF;
  IF has_function_privilege('anon', 'public.set_shop_phone(uuid, text)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.update_shop_details(uuid, text, text, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'set_shop_phone / update_shop_details is executable by anon';
  END IF;
END $$;

COMMIT;

-- Rollback (manual): DROP FUNCTION public.update_shop_details(uuid, text, text, text);
--                    DROP FUNCTION public.set_shop_phone(uuid, text);
--                    ALTER TABLE public.shops DROP CONSTRAINT shops_phone_format, DROP COLUMN phone;
