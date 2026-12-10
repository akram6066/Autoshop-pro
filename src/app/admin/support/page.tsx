import Link from "next/link";
import { adminDb } from "@/lib/admin/db";
import { requirePermissionPage } from "@/lib/admin/require-admin";
import { TICKET_PRIORITIES, TICKET_STATUSES } from "@/lib/admin/schemas";
import {
  AdminPageWrapper,
  AdminPageHeader,
  AdminTable,
  AdminTD,
  AdminEmptyRow,
  AdminPagination,
  parseAdminPage,
} from "@/app/admin/_components/AdminUI";

export const metadata = { title: "Support Centre — Admin" };
const PAGE_SIZE = 20;

const STATUS_LABELS: Record<string, string> = {
  open: "Open",
  in_progress: "In progress",
  waiting_customer: "Waiting for customer",
  resolved: "Resolved",
  closed: "Closed",
};
const PRIORITY_TONE: Record<string, string> = {
  urgent: "#b91c1c",
  high: "#a16207",
  normal: "#475569",
  low: "#94a3b8",
};

interface Row {
  id: string;
  name: string;
  email: string;
  subject: string;
  ticket_status: string;
  priority: string;
  assigned_to: string | null;
  assignee_name: string | null;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
  note_count: number;
}

const when = (iso: string) =>
  new Date(iso).toLocaleString("en-KE", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Africa/Nairobi",
  });
function duration(from: string, to: string): string {
  const mins = Math.max(
    0,
    Math.round((new Date(to).getTime() - new Date(from).getTime()) / 60000),
  );
  if (mins < 60) return `${mins} min`;
  if (mins < 2880) return `${Math.round(mins / 60)} h`;
  return `${Math.round(mins / 1440)} days`;
}

export default async function SupportPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const admin = await requirePermissionPage("support.view");
  const sp = await searchParams;
  const status = (TICKET_STATUSES as readonly string[]).includes(
    sp.status ?? "",
  )
    ? sp.status!
    : null;
  const priority = (TICKET_PRIORITIES as readonly string[]).includes(
    sp.priority ?? "",
  )
    ? sp.priority!
    : null;
  const mine = sp.assignee === "me";
  const unassigned = sp.assignee === "none";
  const q = (sp.q ?? "").trim().slice(0, 80);
  const page = parseAdminPage(sp.page);

  const { data, error } = await adminDb().rpc("admin_list_tickets", {
    p_admin_id: admin.adminId,
    p_status: status,
    p_priority: priority,
    p_assignee: mine ? admin.adminId : null,
    p_unassigned: unassigned,
    p_search: q,
    p_page: page,
    p_page_size: PAGE_SIZE,
  });
  const res = (data ?? { total: 0, rows: [], counts: {} }) as {
    total: number;
    rows: Row[];
    counts: Record<string, number>;
  };
  const totalPages = Math.max(1, Math.ceil(Number(res.total) / PAGE_SIZE));
  const keep = {
    ...(status ? { status } : {}),
    ...(priority ? { priority } : {}),
    ...(sp.assignee && (mine || unassigned) ? { assignee: sp.assignee } : {}),
    ...(q ? { q } : {}),
  };
  const link = (over: Record<string, string | null>) => {
    const p = new URLSearchParams({ ...keep });
    for (const [k, v] of Object.entries(over))
      v === null ? p.delete(k) : p.set(k, v);
    return `?${p}`;
  };
  const chip = (on: boolean): React.CSSProperties => ({
    padding: "5px 11px",
    borderRadius: 8,
    fontSize: "0.8125rem",
    fontWeight: 600,
    textDecoration: "none",
    border: "1px solid #e2e8f0",
    background: on ? "#0f172a" : "white",
    color: on ? "white" : "#475569",
  });

  return (
    <AdminPageWrapper maxWidth={1280}>
      <AdminPageHeader
        title="Support Centre"
        description="Customer requests from the contact form. Assign, prioritise and resolve them, with internal notes kept separate."
      />
      <div
        style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 10 }}
      >
        <Link href={link({ status: null })} style={chip(!status)}>
          All
        </Link>
        {TICKET_STATUSES.map((s) => (
          <Link
            key={s}
            href={link({ status: s, page: null })}
            style={chip(status === s)}
          >
            {STATUS_LABELS[s]} ({res.counts[s] ?? 0})
          </Link>
        ))}
      </div>
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: 8,
          alignItems: "center",
          marginBottom: 16,
        }}
      >
        <Link
          href={link({ assignee: null })}
          style={chip(!mine && !unassigned)}
        >
          Anyone
        </Link>
        <Link href={link({ assignee: "me", page: null })} style={chip(mine)}>
          Assigned to me
        </Link>
        <Link
          href={link({ assignee: "none", page: null })}
          style={chip(unassigned)}
        >
          Unassigned
        </Link>
        <span style={{ width: 8 }} />
        {TICKET_PRIORITIES.map((p) => (
          <Link
            key={p}
            href={link({ priority: priority === p ? null : p, page: null })}
            style={chip(priority === p)}
          >
            {p}
          </Link>
        ))}
        <form
          method="GET"
          style={{ display: "flex", gap: 6, marginLeft: "auto" }}
        >
          {Object.entries(keep)
            .filter(([k]) => k !== "q")
            .map(([k, v]) => (
              <input key={k} type="hidden" name={k} value={v} />
            ))}
          <input
            className="input"
            name="q"
            defaultValue={q}
            maxLength={80}
            placeholder="Subject, name or email"
            style={{ width: 220 }}
          />
          <button type="submit" className="btn btn-sm btn-secondary">
            Search
          </button>
        </form>
      </div>
      {error && (
        <p role="alert" style={{ color: "#dc2626" }}>
          Tickets could not be loaded. Check that the latest migrations are
          applied.
        </p>
      )}
      <div
        style={{
          background: "white",
          border: "1px solid #e2e8f0",
          borderRadius: 12,
          overflow: "hidden",
        }}
      >
        <AdminTable
          headers={[
            "Subject",
            "From",
            "Status",
            "Priority",
            "Assigned",
            "Opened",
            "Resolution time",
            "Notes",
          ]}
        >
          {res.rows.length === 0 ? (
            <AdminEmptyRow
              colSpan={8}
              message={
                status || priority || q || sp.assignee
                  ? "No tickets match these filters."
                  : "No support requests yet."
              }
            />
          ) : (
            res.rows.map((t) => (
              <tr key={t.id} style={{ borderBottom: "1px solid #f1f5f9" }}>
                <AdminTD>
                  <Link
                    href={`/admin/support/${t.id}`}
                    style={{
                      color: "#0f172a",
                      fontWeight: 600,
                      textDecoration: "none",
                    }}
                  >
                    {t.subject}
                  </Link>
                </AdminTD>
                <AdminTD style={{ fontSize: "0.8125rem" }}>
                  {t.name}
                  <br />
                  <span style={{ color: "#64748b" }}>{t.email}</span>
                </AdminTD>
                <AdminTD style={{ fontSize: "0.8125rem" }}>
                  {STATUS_LABELS[t.ticket_status]}
                </AdminTD>
                <AdminTD
                  style={{
                    fontSize: "0.8125rem",
                    fontWeight: 600,
                    color: PRIORITY_TONE[t.priority],
                  }}
                >
                  {t.priority}
                </AdminTD>
                <AdminTD style={{ fontSize: "0.8125rem" }}>
                  {t.assignee_name ?? (
                    <span style={{ color: "#94a3b8" }}>Unassigned</span>
                  )}
                </AdminTD>
                <AdminTD
                  style={{ fontSize: "0.8125rem", whiteSpace: "nowrap" }}
                >
                  {when(t.created_at)}
                </AdminTD>
                <AdminTD style={{ fontSize: "0.8125rem" }}>
                  {t.resolved_at ? duration(t.created_at, t.resolved_at) : "—"}
                </AdminTD>
                <AdminTD style={{ fontSize: "0.8125rem" }}>
                  {t.note_count}
                </AdminTD>
              </tr>
            ))
          )}
        </AdminTable>
      </div>
      <p style={{ fontSize: "0.8125rem", color: "#64748b", margin: "10px 0" }}>
        {res.total} ticket{Number(res.total) === 1 ? "" : "s"}
      </p>
      <AdminPagination
        current={page}
        total={totalPages}
        hrefFn={(p) => link({ page: String(p) })}
      />
    </AdminPageWrapper>
  );
}
