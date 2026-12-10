-- =============================================================================
-- 20261209120000_support_centre.sql
--
-- Support Centre. Reuses contact_inquiries (the public contact form) as the ticket row, so no
-- duplicate table and no existing rows touched: the legacy `status` (new/read/replied) keeps
-- driving the Inquiries inbox, and the ticket workflow is additive:
--   ticket_status, priority, assigned_to, shop_id, resolved_at, updated_at
-- Notes live in ticket_notes. `internal` notes are staff-only; `communication` entries record
-- what was said to the customer (the app has no outbound email yet, so nothing is sent from here).
-- Both tables are reachable only through the service role (RLS on, no policies).
--
-- Rollback: DROP FUNCTION admin_list_tickets, admin_ticket_detail; DROP TABLE ticket_notes;
--           DROP TRIGGER/FUNCTION ticket_touch; ALTER TABLE contact_inquiries DROP the new columns.
-- =============================================================================

BEGIN;

ALTER TABLE public.contact_inquiries
  ADD COLUMN IF NOT EXISTS ticket_status text NOT NULL DEFAULT 'open',
  ADD COLUMN IF NOT EXISTS priority      text NOT NULL DEFAULT 'normal',
  ADD COLUMN IF NOT EXISTS assigned_to   uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS shop_id       uuid REFERENCES public.shops(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS resolved_at   timestamptz,
  ADD COLUMN IF NOT EXISTS updated_at    timestamptz NOT NULL DEFAULT now();

ALTER TABLE public.contact_inquiries
  ADD CONSTRAINT contact_inquiries_ticket_status_check
    CHECK (ticket_status IN ('open', 'in_progress', 'waiting_customer', 'resolved', 'closed')),
  ADD CONSTRAINT contact_inquiries_priority_check
    CHECK (priority IN ('low', 'normal', 'high', 'urgent'));

CREATE INDEX IF NOT EXISTS idx_inquiries_ticket_status ON public.contact_inquiries (ticket_status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_inquiries_assigned ON public.contact_inquiries (assigned_to) WHERE assigned_to IS NOT NULL;

-- Keeps resolution time honest regardless of who changes the row.
CREATE OR REPLACE FUNCTION public.ticket_touch()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
BEGIN
  NEW.updated_at := now();
  IF NEW.ticket_status IN ('resolved', 'closed') THEN
    IF OLD.ticket_status NOT IN ('resolved', 'closed') OR NEW.resolved_at IS NULL THEN
      NEW.resolved_at := now();
    END IF;
  ELSE
    NEW.resolved_at := NULL;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.ticket_touch() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER trg_ticket_touch BEFORE UPDATE ON public.contact_inquiries
  FOR EACH ROW EXECUTE FUNCTION public.ticket_touch();

CREATE TABLE IF NOT EXISTS public.ticket_notes (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id  uuid NOT NULL REFERENCES public.contact_inquiries(id) ON DELETE CASCADE,
  author_id  uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  kind       text NOT NULL CHECK (kind IN ('internal', 'communication')),
  body       text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 4000),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ticket_notes_ticket ON public.ticket_notes (ticket_id, created_at);
ALTER TABLE public.ticket_notes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ticket_notes FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_list_tickets(
  p_admin_id uuid,
  p_status text DEFAULT NULL,
  p_priority text DEFAULT NULL,
  p_assignee uuid DEFAULT NULL,
  p_unassigned boolean DEFAULT false,
  p_search text DEFAULT '',
  p_page integer DEFAULT 1,
  p_page_size integer DEFAULT 20
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'auth', 'pg_temp'
AS $$
DECLARE
  v_q       text := btrim(COALESCE(p_search, ''));
  v_pattern text;
  v_limit   integer := LEAST(GREATEST(COALESCE(p_page_size, 20), 1), 100);
  v_offset  integer := (GREATEST(COALESCE(p_page, 1), 1) - 1) * v_limit;
  v_total   bigint;
  v_rows    jsonb;
  v_counts  jsonb;
BEGIN
  PERFORM public._assert_platform_admin(p_admin_id);
  IF p_status IS NOT NULL AND p_status NOT IN ('open', 'in_progress', 'waiting_customer', 'resolved', 'closed') THEN
    RAISE EXCEPTION 'Invalid status' USING ERRCODE = '22023';
  END IF;
  IF p_priority IS NOT NULL AND p_priority NOT IN ('low', 'normal', 'high', 'urgent') THEN
    RAISE EXCEPTION 'Invalid priority' USING ERRCODE = '22023';
  END IF;
  IF v_q <> '' THEN
    v_pattern := '%' || regexp_replace(v_q, '([%_\\])', '\\\1', 'g') || '%';
  END IF;

  SELECT count(*) INTO v_total FROM public.contact_inquiries t
   WHERE (p_status IS NULL OR t.ticket_status = p_status)
     AND (p_priority IS NULL OR t.priority = p_priority)
     AND (p_assignee IS NULL OR t.assigned_to = p_assignee)
     AND (NOT p_unassigned OR t.assigned_to IS NULL)
     AND (v_pattern IS NULL OR t.subject ILIKE v_pattern ESCAPE '\' OR t.name ILIKE v_pattern ESCAPE '\' OR t.email ILIKE v_pattern ESCAPE '\');

  SELECT COALESCE(jsonb_object_agg(s, c), '{}'::jsonb) INTO v_counts
    FROM (SELECT ticket_status AS s, count(*) AS c FROM public.contact_inquiries GROUP BY 1) x;

  SELECT COALESCE(jsonb_agg(to_jsonb(r)), '[]'::jsonb) INTO v_rows FROM (
    SELECT t.id, t.name, t.email, t.subject, t.ticket_status, t.priority, t.assigned_to,
           COALESCE(pr.full_name, au.email) AS assignee_name,
           t.created_at, t.updated_at, t.resolved_at,
           (SELECT count(*) FROM public.ticket_notes n WHERE n.ticket_id = t.id)::int AS note_count
      FROM public.contact_inquiries t
      LEFT JOIN public.profiles pr ON pr.id = t.assigned_to
      LEFT JOIN auth.users au ON au.id = t.assigned_to
     WHERE (p_status IS NULL OR t.ticket_status = p_status)
       AND (p_priority IS NULL OR t.priority = p_priority)
       AND (p_assignee IS NULL OR t.assigned_to = p_assignee)
       AND (NOT p_unassigned OR t.assigned_to IS NULL)
       AND (v_pattern IS NULL OR t.subject ILIKE v_pattern ESCAPE '\' OR t.name ILIKE v_pattern ESCAPE '\' OR t.email ILIKE v_pattern ESCAPE '\')
     ORDER BY (t.ticket_status IN ('resolved', 'closed')), 
              CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,
              t.created_at DESC, t.id DESC
     LIMIT v_limit OFFSET v_offset
  ) r;

  RETURN jsonb_build_object('total', v_total, 'rows', v_rows, 'counts', v_counts);
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_ticket_detail(p_admin_id uuid, p_ticket_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'auth', 'pg_temp'
AS $$
DECLARE
  v_t    public.contact_inquiries%ROWTYPE;
  v_user uuid;
BEGIN
  PERFORM public._assert_platform_admin(p_admin_id);
  SELECT * INTO v_t FROM public.contact_inquiries WHERE id = p_ticket_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Ticket not found' USING ERRCODE = 'P0002';
  END IF;
  SELECT id INTO v_user FROM auth.users WHERE lower(email) = lower(v_t.email) LIMIT 1;

  RETURN jsonb_build_object(
    'ticket', jsonb_build_object(
      'id', v_t.id, 'name', v_t.name, 'email', v_t.email, 'subject', v_t.subject, 'message', v_t.message,
      'ticketStatus', v_t.ticket_status, 'priority', v_t.priority, 'assignedTo', v_t.assigned_to,
      'shopId', v_t.shop_id, 'createdAt', v_t.created_at, 'updatedAt', v_t.updated_at, 'resolvedAt', v_t.resolved_at
    ),
    'notes', COALESCE((SELECT jsonb_agg(to_jsonb(n) ORDER BY n.created_at) FROM (
      SELECT tn.id, tn.kind, tn.body, tn.created_at, COALESCE(pr.full_name, au.email) AS author
        FROM public.ticket_notes tn
        LEFT JOIN public.profiles pr ON pr.id = tn.author_id
        LEFT JOIN auth.users au ON au.id = tn.author_id
       WHERE tn.ticket_id = p_ticket_id) n), '[]'::jsonb),
    -- Matched by the e-mail address on the ticket. Null when the sender has no account.
    'account', CASE WHEN v_user IS NULL THEN NULL ELSE jsonb_build_object(
      'userId', v_user,
      'subscription', (SELECT jsonb_build_object('status', s.status, 'planName', p.display_name, 'periodEnd', s.current_period_end)
                         FROM public.subscriptions s LEFT JOIN public.subscription_plans p ON p.id = s.plan_id WHERE s.user_id = v_user),
      'businesses', COALESCE((SELECT jsonb_agg(to_jsonb(b)) FROM (
         SELECT sh.id, sh.name, sm.role, (sh.suspended_at IS NOT NULL) AS suspended
           FROM public.shop_members sm JOIN public.shops sh ON sh.id = sm.shop_id
          WHERE sm.user_id = v_user AND sh.deleted_at IS NULL ORDER BY sh.name LIMIT 10) b), '[]'::jsonb)
    ) END,
    'assignable', COALESCE((SELECT jsonb_agg(to_jsonb(a)) FROM (
      SELECT pa.user_id AS id, COALESCE(pr.full_name, au.email) AS name, pa.role
        FROM public.platform_admins pa
        LEFT JOIN public.profiles pr ON pr.id = pa.user_id
        LEFT JOIN auth.users au ON au.id = pa.user_id
       WHERE pa.role IN ('super_admin', 'support_admin') ORDER BY 2) a), '[]'::jsonb)
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.admin_list_tickets(uuid, text, text, uuid, boolean, text, integer, integer) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.admin_ticket_detail(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.admin_list_tickets(uuid, text, text, uuid, boolean, text, integer, integer) TO service_role;
GRANT  EXECUTE ON FUNCTION public.admin_ticket_detail(uuid, uuid) TO service_role;

COMMIT;
