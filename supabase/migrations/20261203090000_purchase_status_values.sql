-- 20261203090000_purchase_status_values.sql
-- Adds the two purchase statuses the purchasing workflow needs. Kept in its own
-- migration: a new enum value cannot be USED in the transaction that adds it, and
-- 20261203100000 uses them. Each statement is atomic and idempotent (IF NOT EXISTS).
-- Existing values (draft, partial, received) and existing rows are untouched.
-- Rollback: enum values cannot be dropped; unused values are harmless.
ALTER TYPE public.po_status ADD VALUE IF NOT EXISTS 'ordered';
ALTER TYPE public.po_status ADD VALUE IF NOT EXISTS 'cancelled';
