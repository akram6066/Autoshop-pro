-- LOCAL TEST DATA ONLY. Runs on `supabase db reset` against the local stack.
-- Never applied to the remote project (db push does not run seed.sql).
--
-- Logins (password for all: password123)
--   owner@test.com   owner of Shop A and Shop B
--   staff@test.com   staff of Shop A only
--   multi@test.com   staff of Shop A and Shop B (tests per-shop staff removal)

BEGIN;

-- ── auth users ────────────────────────────────────────────────
INSERT INTO auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, recovery_token, email_change_token_new, email_change
) VALUES
  ('00000000-0000-0000-0000-000000000000', '11111111-1111-1111-1111-111111111111', 'authenticated', 'authenticated',
   'owner@test.com', crypt('password123', gen_salt('bf')), now(),
   '{"provider":"email","providers":["email"]}', '{"full_name":"Test Owner"}', now(), now(), '', '', '', ''),
  ('00000000-0000-0000-0000-000000000000', '22222222-2222-2222-2222-222222222222', 'authenticated', 'authenticated',
   'staff@test.com', crypt('password123', gen_salt('bf')), now(),
   '{"provider":"email","providers":["email"]}', '{"full_name":"Test Staff"}', now(), now(), '', '', '', ''),
  ('00000000-0000-0000-0000-000000000000', '33333333-3333-3333-3333-333333333333', 'authenticated', 'authenticated',
   'multi@test.com', crypt('password123', gen_salt('bf')), now(),
   '{"provider":"email","providers":["email"]}', '{"full_name":"Test Multi Staff"}', now(), now(), '', '', '', '');

INSERT INTO auth.identities (id, user_id, provider_id, provider, identity_data, last_sign_in_at, created_at, updated_at)
SELECT gen_random_uuid(), u.id, u.id::text, 'email',
       jsonb_build_object('sub', u.id::text, 'email', u.email, 'email_verified', true),
       now(), now(), now()
FROM auth.users u
WHERE u.id IN ('11111111-1111-1111-1111-111111111111',
               '22222222-2222-2222-2222-222222222222',
               '33333333-3333-3333-3333-333333333333');

-- ── shops ─────────────────────────────────────────────────────
INSERT INTO public.shops (id, name, address, plan, billing_owner_id) VALUES
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Shop A', 'Nairobi', 'pro', '11111111-1111-1111-1111-111111111111'),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'Shop B', 'Mombasa', 'pro', '11111111-1111-1111-1111-111111111111');

-- ── profiles (shop_id = last active shop) ─────────────────────
INSERT INTO public.profiles (id, shop_id, full_name, role) VALUES
  ('11111111-1111-1111-1111-111111111111', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Test Owner',       'owner'),
  ('22222222-2222-2222-2222-222222222222', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Test Staff',       'staff'),
  ('33333333-3333-3333-3333-333333333333', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Test Multi Staff', 'staff')
ON CONFLICT (id) DO UPDATE SET shop_id = EXCLUDED.shop_id, full_name = EXCLUDED.full_name;

-- ── memberships ───────────────────────────────────────────────
INSERT INTO public.shop_members (shop_id, user_id, role) VALUES
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '11111111-1111-1111-1111-111111111111', 'owner'),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', '11111111-1111-1111-1111-111111111111', 'owner'),
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '22222222-2222-2222-2222-222222222222', 'staff'),
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '33333333-3333-3333-3333-333333333333', 'staff'),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', '33333333-3333-3333-3333-333333333333', 'staff')
ON CONFLICT (shop_id, user_id) DO NOTHING;

-- ── rooms ─────────────────────────────────────────────────────
INSERT INTO public.rooms (id, shop_id, name) VALUES
  ('a0000000-0000-0000-0000-000000000001', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Main Store'),
  ('b0000000-0000-0000-0000-000000000001', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'Main Store')
ON CONFLICT DO NOTHING;

-- ── categories (per owner) ────────────────────────────────────
INSERT INTO public.categories (owner_id, name, color) VALUES
  ('11111111-1111-1111-1111-111111111111', 'Tires',     '#3b6ef5'),
  ('11111111-1111-1111-1111-111111111111', 'Batteries', '#16a34a'),
  ('11111111-1111-1111-1111-111111111111', 'Rims',      '#f59e0b')
ON CONFLICT DO NOTHING;

COMMIT;
