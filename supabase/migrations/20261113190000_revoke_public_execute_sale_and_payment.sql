-- 20261113190000_revoke_public_execute_sale_and_payment.sql
--
-- record_sale and record_customer_payment were never revoked from PUBLIC (019
-- and later migrations only GRANTed to authenticated, and to service_role for
-- record_sale), so PUBLIC's default EXECUTE stood and anon, which Supabase
-- also grants new functions to by default, could call them through the REST
-- API. It was harmless in practice: the first statement of both bodies is
-- `auth.uid() IS NULL -> 42501 'Unauthenticated'`. This closes the exposure at
-- the privilege check instead of relying on the first statement of the body,
-- the same way record_inventory_movement, record_stock_movement and
-- process_customer_return are already restricted.
--
-- Result: EXECUTE for authenticated and service_role only.
--   * authenticated: unchanged (the app calls both as the signed-in user).
--   * service_role: keeps the access it had (explicit for record_sale; for
--     record_customer_payment it had it through Supabase's default privileges,
--     which are not guaranteed to be present, so it is granted explicitly).
--   * PUBLIC and anon: revoked.
-- Function bodies, signatures, SECURITY DEFINER and search_path are untouched.

BEGIN;

REVOKE ALL ON FUNCTION public.record_sale(jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_sale(jsonb, jsonb) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.record_customer_payment(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_customer_payment(jsonb) TO authenticated, service_role;

COMMIT;
