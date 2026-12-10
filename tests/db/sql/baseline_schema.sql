-- ==============================================================================
-- TEST-ONLY BASELINE — loaded into a throwaway in-memory PGlite instance by
-- tests/db. NEVER APPLY TO ANY REAL DATABASE.
--
-- The full migration history cannot run on vanilla PostgreSQL (it depends on
-- Supabase-managed schemas, extensions and roles), so this file recreates the
-- minimum pre-feature environment the migrations under test depend on:
--   * Supabase API roles, auth.users and auth.uid() (reads request.jwt.claim.sub)
--   * Supabase's default privileges (new public tables/functions are granted to
--     anon / authenticated / service_role) — this is what makes a missing
--     REVOKE observable
--   * the tables touched by the migrations, with the column types, CHECKs and
--     FK delete actions of the real schema (001, 017, 019, 022, 037,
--     20261003120000, 20261004130000, 20261008130000, 20261028181500)
--   * 019_revoke_direct_writes table privileges
--
-- The real level-sync helpers and triggers (section 4-5 of
-- 20261004130000_locations_inventory_reconcile.sql) are loaded verbatim from the
-- migration file by the harness, after this baseline.
-- ==============================================================================

CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN BYPASSRLS;

CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;

CREATE TYPE movement_type AS ENUM ('IN', 'OUT');
CREATE TYPE movement_reason AS ENUM ('sale', 'restock', 'adjustment', 'transfer');

CREATE TABLE public.shops (id uuid PRIMARY KEY, name text);

CREATE TABLE public.shop_members (
  shop_id uuid REFERENCES public.shops,
  user_id uuid REFERENCES auth.users,
  role    text,
  PRIMARY KEY (shop_id, user_id)
);

CREATE TABLE public.rooms (
  id      uuid PRIMARY KEY,
  shop_id uuid NOT NULL REFERENCES public.shops,
  name    text
);

CREATE TABLE public.products (
  id          uuid PRIMARY KEY,
  shop_id     uuid NOT NULL REFERENCES public.shops,
  room_id     uuid REFERENCES public.rooms,
  name        text,
  sku         text,
  category    text,
  size        text,
  price       numeric(12, 2) DEFAULT 0,
  quantity    integer NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  min_stock   integer DEFAULT 0,
  updated_at  timestamptz DEFAULT now(),
  is_archived boolean DEFAULT false
);

CREATE TABLE public.product_variants (
  id         uuid PRIMARY KEY,
  product_id uuid NOT NULL REFERENCES public.products ON DELETE CASCADE,
  size       text,
  sku        text,
  price      numeric(12, 2) DEFAULT 0,
  min_stock  integer DEFAULT 0,
  quantity   integer NOT NULL DEFAULT 0 CHECK (quantity >= 0)
);

CREATE TABLE public.inventory_levels (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id    uuid,
  room_id    uuid REFERENCES public.rooms ON DELETE CASCADE,
  product_id uuid REFERENCES public.products ON DELETE CASCADE,
  variant_id uuid REFERENCES public.product_variants ON DELETE CASCADE,
  quantity   integer NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  min_stock  integer DEFAULT 0,
  updated_at timestamptz DEFAULT now()
);
CREATE UNIQUE INDEX uq_inventory_levels_location_item
  ON public.inventory_levels (room_id, product_id, COALESCE(variant_id, '00000000-0000-0000-0000-000000000000'::uuid));

CREATE TABLE public.customers (
  id         uuid PRIMARY KEY,
  shop_id    uuid REFERENCES public.shops,
  name       text,
  phone      text,
  email      text,
  address    text,
  balance    numeric(12, 2) NOT NULL DEFAULT 0,
  updated_at timestamptz DEFAULT now()
);

CREATE TABLE public.customer_payments (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id     uuid,
  customer_id uuid NOT NULL REFERENCES public.customers ON DELETE CASCADE,
  amount      numeric
);

-- FK name sales_customer_id_fkey matches 017_customers (ADD COLUMN ... REFERENCES).
CREATE TABLE public.sales (
  id           uuid PRIMARY KEY,
  shop_id      uuid REFERENCES public.shops,
  user_id      uuid,
  customer_id  uuid REFERENCES public.customers,
  total_amount numeric,
  amount_paid  numeric,
  status       text DEFAULT 'completed'
);

-- 001_schema + 20261028181500 (product_id nullable, ON DELETE SET NULL)
CREATE TABLE public.sale_items (
  id         uuid PRIMARY KEY,
  sale_id    uuid NOT NULL REFERENCES public.sales ON DELETE CASCADE,
  product_id uuid REFERENCES public.products ON DELETE SET NULL,
  variant_id uuid REFERENCES public.product_variants ON DELETE SET NULL,
  quantity   integer NOT NULL CHECK (quantity > 0),
  unit_price numeric(12, 2) NOT NULL
);

CREATE TABLE public.stock_movements (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id      uuid NOT NULL,
  product_id   uuid NOT NULL REFERENCES public.products ON DELETE CASCADE,
  variant_id   uuid REFERENCES public.product_variants ON DELETE CASCADE,
  type         movement_type NOT NULL,
  delta        integer NOT NULL CHECK (delta > 0),
  snapshot_qty integer NOT NULL,
  device_id    text NOT NULL,
  reason       movement_reason NOT NULL,
  user_id      uuid NOT NULL REFERENCES auth.users,
  synced       boolean,
  created_at   timestamptz DEFAULT now()
);

CREATE TABLE public.inventory_movements (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id          uuid NOT NULL,
  product_id       uuid REFERENCES public.products ON DELETE SET NULL,
  variant_id       uuid REFERENCES public.product_variants ON DELETE SET NULL,
  movement_type    text NOT NULL CHECK (movement_type IN (
    'RECEIVE', 'RESTOCK', 'SALE', 'SALE_VOID', 'TRANSFER_OUT', 'TRANSFER_IN', 'RETURN',
    'ADJUSTMENT_IN', 'ADJUSTMENT_OUT', 'DAMAGE', 'LOSS', 'FOUND', 'INITIAL_STOCK')),
  quantity         integer NOT NULL,
  quantity_before  integer,
  quantity_after   integer,
  from_location_id uuid,
  to_location_id   uuid,
  reference_id     uuid,
  reference_type   text,
  performed_by     uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  reason           text,
  metadata         jsonb NOT NULL DEFAULT '{}',
  idempotency_key  text
);
CREATE UNIQUE INDEX uq_inventory_movements_idempotency
  ON public.inventory_movements (shop_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE public.audit_logs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id     uuid,
  user_id     uuid,
  event_type  text NOT NULL,
  entity_type text NOT NULL,
  entity_id   uuid NOT NULL,
  payload     jsonb NOT NULL DEFAULT '{}',
  severity    text NOT NULL DEFAULT 'info',
  created_at  timestamptz DEFAULT now()
);

-- 019_revoke_direct_writes
REVOKE INSERT, UPDATE, DELETE ON public.sales, public.sale_items, public.stock_movements,
  public.products, public.customers FROM authenticated;
