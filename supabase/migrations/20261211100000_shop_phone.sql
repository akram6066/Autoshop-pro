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
--     grants and fingerprints stay as they are; the setup screen calls this RPC right after.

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

-- Fail closed: clients still cannot write shops, and anon cannot call the function.
DO $$
BEGIN
  IF has_table_privilege('authenticated', 'public.shops', 'UPDATE')
     OR has_table_privilege('anon', 'public.shops', 'UPDATE')
     OR has_column_privilege('authenticated', 'public.shops', 'phone', 'UPDATE')
     OR has_column_privilege('anon', 'public.shops', 'phone', 'UPDATE') THEN
    RAISE EXCEPTION 'shops.phone is writable from a client role';
  END IF;
  IF has_function_privilege('anon', 'public.set_shop_phone(uuid, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'set_shop_phone is executable by anon';
  END IF;
END $$;

COMMIT;

-- Rollback (manual): DROP FUNCTION public.set_shop_phone(uuid, text);
--                    ALTER TABLE public.shops DROP CONSTRAINT shops_phone_format, DROP COLUMN phone;
