import Link from "next/link";
import { z } from "zod";
import { adminDb } from "@/lib/admin/db";
import { requirePermissionPage } from "@/lib/admin/require-admin";
import {
  AdminPageWrapper,
  AdminPageHeader,
  AdminTable,
  AdminTD,
  AdminEmptyRow,
  AdminPagination,
  parseAdminPage,
} from "@/app/admin/_components/AdminUI";

export const metadata = { title: "Audit trail — Admin" };

const PAGE_SIZE = 25;
const SEVERITIES = ["info", "warning", "critical"] as const;

interface AuditRow {
  id: string;
  created_at: string;
  action: string;
  target_type: string | null;
  target_id: string | null;
  before_value: unknown;
  after_value: unknown;
  reason: string | null;
  severity: string;
  ip_address: string | null;
  admin_id: string | null;
  admin_role: string | null;
  admin_name: string | null;
}

const when = (iso: string) =>
  new Date(iso).toLocaleString("en-KE", {
    dateStyle: "medium",
    timeStyle: "medium",
    timeZone: "Africa/Nairobi",
  });
const TONE: Record<string, string> = {
  info: "#475569",
  warning: "#a16207",
  critical: "#b91c1c",
};
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export default async function AuditPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const admin = await requirePermissionPage("audit.view");
  const sp = await searchParams;
  const severity = (SEVERITIES as readonly string[]).includes(sp.severity ?? "")
    ? sp.severity!
    : null;
  const action = (sp.action ?? "").trim().slice(0, 60) || null;
  const target = (sp.target ?? "").trim().slice(0, 64) || null;
  const actor = z.string().uuid().safeParse(sp.actor).success
    ? sp.actor!
    : null;
  const from = day.safeParse(sp.from).success
    ? new Date(`${sp.from}T00:00:00+03:00`).toISOString()
    : null;
  const to = day.safeParse(sp.to).success
    ? new Date(`${sp.to}T23:59:59.999+03:00`).toISOString()
    : null;
  const page = parseAdminPage(sp.page);

  const { data, error } = await adminDb().rpc("admin_list_audit", {
    p_admin_id: admin.adminId,
    p_action: action,
    p_actor: actor,
    p_severity: severity,
    p_target_id: target,
    p_from: from,
    p_to: to,
    p_page: page,
    p_page_size: PAGE_SIZE,
  });
  const result = (data ?? { total: 0, rows: [] }) as {
    total: number;
    rows: AuditRow[];
  };
  const totalPages = Math.max(1, Math.ceil(Number(result.total) / PAGE_SIZE));
  const keep = {
    ...(severity ? { severity } : {}),
    ...(action ? { action } : {}),
    ...(target ? { target } : {}),
    ...(actor ? { actor } : {}),
    ...(sp.from && from ? { from: sp.from } : {}),
    ...(sp.to && to ? { to: sp.to } : {}),
  };
  const href = (p: number) =>
    `?${new URLSearchParams({ ...keep, page: String(p) })}`;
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
        title="Audit trail"
        description="Every sensitive administrator action. Records are append-only and cannot be edited or deleted from the app."
      />
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: 8,
          alignItems: "center",
          marginBottom: 12,
        }}
      >
        <Link href="?" style={chip(!severity)}>
          All
        </Link>
        {SEVERITIES.map((s) => (
          <Link
            key={s}
            href={`?${new URLSearchParams({ ...keep, severity: s })}`}
            style={chip(severity === s)}
          >
            {s}
          </Link>
        ))}
      </div>
      <form
        method="GET"
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: 8,
          marginBottom: 16,
          alignItems: "end",
        }}
      >
        {severity && <input type="hidden" name="severity" value={severity} />}
        <label style={{ fontSize: "0.75rem", color: "#64748b" }}>
          Action
          <br />
          <input
            className="input"
            name="action"
            defaultValue={action ?? ""}
            placeholder="e.g. business.suspended"
            style={{ width: 190 }}
          />
        </label>
        <label style={{ fontSize: "0.75rem", color: "#64748b" }}>
          Business / target ID
          <br />
          <input
            className="input"
            name="target"
            defaultValue={target ?? ""}
            style={{ width: 250 }}
          />
        </label>
        <label style={{ fontSize: "0.75rem", color: "#64748b" }}>
          Administrator ID
          <br />
          <input
            className="input"
            name="actor"
            defaultValue={actor ?? ""}
            style={{ width: 250 }}
          />
        </label>
        <label style={{ fontSize: "0.75rem", color: "#64748b" }}>
          From
          <br />
          <input
            className="input"
            type="date"
            name="from"
            defaultValue={sp.from ?? ""}
          />
        </label>
        <label style={{ fontSize: "0.75rem", color: "#64748b" }}>
          To
          <br />
          <input
            className="input"
            type="date"
            name="to"
            defaultValue={sp.to ?? ""}
          />
        </label>
        <button type="submit" className="btn btn-sm btn-secondary">
          Filter
        </button>
      </form>
      {error && (
        <p role="alert" style={{ color: "#dc2626" }}>
          The audit trail could not be loaded.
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
            "When",
            "Administrator",
            "Action",
            "Target",
            "Reason",
            "Change",
            "Severity",
            "IP",
          ]}
        >
          {result.rows.length === 0 ? (
            <AdminEmptyRow
              colSpan={8}
              message="No audit records match these filters."
            />
          ) : (
            result.rows.map((r) => (
              <tr
                key={r.id}
                style={{
                  borderBottom: "1px solid #f1f5f9",
                  verticalAlign: "top",
                }}
              >
                <AdminTD
                  style={{ fontSize: "0.8125rem", whiteSpace: "nowrap" }}
                >
                  {when(r.created_at)}
                </AdminTD>
                <AdminTD style={{ fontSize: "0.8125rem" }}>
                  {r.admin_name ?? "Unknown"}
                  <br />
                  <span style={{ color: "#64748b" }}>{r.admin_role ?? ""}</span>
                </AdminTD>
                <AdminTD style={{ fontSize: "0.8125rem", fontWeight: 600 }}>
                  {r.action}
                </AdminTD>
                <AdminTD
                  style={{
                    fontSize: "0.75rem",
                    fontFamily: "var(--font-mono)",
                  }}
                >
                  {r.target_type}
                  <br />
                  {r.target_id}
                </AdminTD>
                <AdminTD style={{ fontSize: "0.8125rem", maxWidth: 220 }}>
                  {r.reason ?? "—"}
                </AdminTD>
                <AdminTD
                  style={{
                    fontSize: "0.75rem",
                    fontFamily: "var(--font-mono)",
                    maxWidth: 260,
                  }}
                >
                  {r.before_value != null && (
                    <div>before: {JSON.stringify(r.before_value)}</div>
                  )}
                  {r.after_value != null && (
                    <div>after: {JSON.stringify(r.after_value)}</div>
                  )}
                  {r.before_value == null && r.after_value == null && "—"}
                </AdminTD>
                <AdminTD
                  style={{
                    fontSize: "0.8125rem",
                    fontWeight: 600,
                    color: TONE[r.severity],
                  }}
                >
                  {r.severity}
                </AdminTD>
                <AdminTD
                  style={{
                    fontSize: "0.75rem",
                    fontFamily: "var(--font-mono)",
                  }}
                >
                  {r.ip_address ?? "—"}
                </AdminTD>
              </tr>
            ))
          )}
        </AdminTable>
      </div>
      <p style={{ fontSize: "0.8125rem", color: "#64748b", margin: "10px 0" }}>
        {result.total} record{Number(result.total) === 1 ? "" : "s"}
      </p>
      <AdminPagination current={page} total={totalPages} hrefFn={href} />
    </AdminPageWrapper>
  );
}
