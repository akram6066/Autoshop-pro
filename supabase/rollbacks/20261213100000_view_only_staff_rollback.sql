-- Reverts 20261213100000_view_only_staff.sql: removes the guard triggers and the view-only key.
BEGIN;
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT c.relname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
            WHERE t.tgname = 'trg_aa_read_only_guard' AND NOT t.tgisinternal LOOP
    EXECUTE format('DROP TRIGGER trg_aa_read_only_guard ON public.%I', r.relname);
  END LOOP;
END $$;
DROP FUNCTION IF EXISTS public.enforce_not_read_only();

CREATE OR REPLACE FUNCTION public.staff_permission_keys()
RETURNS text[] LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog
AS $$ SELECT ARRAY['void_sales','manage_products','manage_prices','manage_purchases','adjust_stock','process_returns','delete_customers','view_reports']::text[] $$;

CREATE OR REPLACE FUNCTION public.member_can(p_role text, p_perms jsonb, p_perm text)
RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog, public
AS $$
  SELECT CASE
    WHEN p_role IS NULL OR p_perm IS NULL                 THEN false
    WHEN p_role = 'owner'                                 THEN true
    WHEN NOT (p_perm = ANY (public.staff_permission_keys())) THEN false
    WHEN jsonb_typeof(p_perms -> p_perm) = 'boolean'      THEN (p_perms ->> p_perm)::boolean
    ELSE public.staff_permission_default(p_perm)
  END
$$;
-- Restore get/set_member_permissions to the effective-value (member_can) versions.
CREATE OR REPLACE FUNCTION public.get_member_permissions(p_shop_id uuid)
 RETURNS TABLE(user_id uuid, role user_role, permissions jsonb)
 LANGUAGE plpgsql STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.shop_members m
                  WHERE m.shop_id = p_shop_id AND m.user_id = auth.uid() AND m.role = 'owner') THEN
    RAISE EXCEPTION 'Only shop owners can view staff permissions' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT sm.user_id, sm.role,
         (SELECT jsonb_object_agg(k, public.member_can(sm.role::text, sm.permissions, k))
            FROM unnest(public.staff_permission_keys()) AS k)
    FROM public.shop_members sm
   WHERE sm.shop_id = p_shop_id AND sm.role <> 'owner';
END;
$function$;
CREATE OR REPLACE FUNCTION public.set_member_permissions(p_shop_id uuid, p_user_id uuid, p_permissions jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller   uuid := auth.uid();
  v_target   public.user_role;
  v_current  jsonb;
  v_new      jsonb;
  v_key      text;
  v_value    jsonb;
BEGIN
  IF v_caller IS NULL THEN
    RAISE EXCEPTION 'Unauthenticated' USING ERRCODE = '42501';
  END IF;
  IF p_shop_id IS NULL OR p_user_id IS NULL OR p_permissions IS NULL
     OR jsonb_typeof(p_permissions) <> 'object' THEN
    RAISE EXCEPTION 'A shop, a member and a permissions object are required' USING ERRCODE = '22023';
  END IF;

  PERFORM 1 FROM public.shop_members
   WHERE shop_id = p_shop_id AND user_id = v_caller AND role = 'owner'
     FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Only shop owners can change staff permissions' USING ERRCODE = '42501';
  END IF;

  SELECT role, permissions INTO v_target, v_current
    FROM public.shop_members
   WHERE shop_id = p_shop_id AND user_id = p_user_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'This user is not a member of this shop' USING ERRCODE = 'P0002';
  END IF;
  IF v_target = 'owner' THEN
    RAISE EXCEPTION 'Owners always have every permission' USING ERRCODE = '22023';
  END IF;

  FOR v_key, v_value IN SELECT * FROM jsonb_each(p_permissions) LOOP
    IF NOT (v_key = ANY (public.staff_permission_keys())) THEN
      RAISE EXCEPTION 'Unknown permission: %', left(v_key, 60) USING ERRCODE = '22023';
    END IF;
    IF jsonb_typeof(v_value) <> 'boolean' THEN
      RAISE EXCEPTION 'Permission % must be true or false', v_key USING ERRCODE = '22023';
    END IF;
  END LOOP;

  -- Every key, explicit: the member's current effective value, overlaid with the request.
  SELECT jsonb_object_agg(k, COALESCE(p_permissions -> k, to_jsonb(public.member_can(v_target::text, v_current, k))))
    INTO v_new
    FROM unnest(public.staff_permission_keys()) AS k;

  UPDATE public.shop_members
     SET permissions = v_new
   WHERE shop_id = p_shop_id AND user_id = p_user_id;

  INSERT INTO public.audit_logs (shop_id, user_id, event_type, entity_type, entity_id, payload, severity)
  VALUES (p_shop_id, v_caller, 'MEMBER_PERMISSIONS_CHANGE', 'shop_members', p_user_id,
          jsonb_build_object('member_id', p_user_id, 'before', v_current, 'after', v_new), 'info');

  RETURN v_new;
END;
$function$;
DROP FUNCTION IF EXISTS public.staff_permission_stored(jsonb, text);
COMMIT;
