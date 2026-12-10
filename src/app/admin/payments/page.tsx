import Link from "next/link";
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

export const metadata = { title: "Payments — Admin" };

const PAGE_SIZE = 25;
const STATUSES = [
  "pending",
  "completed",
  "failed",
  "cancelled",
  "held",
  "refunded",
] as const;

interface PaymentRow {
  id: string;
  created_at: string;
  completed_at: string | null;
  status: string;
  amount_kes: number;
  receipt: string | null;
  checkout_request_id: string | null;
  target_plan_name: string | null;
  billing_cycle: string | null;
  hold_reason: string | null;
  result_desc: string | null;
  verification_source: string | null;
  provider: string;
  phone_masked: string | null;
  email: string | null;
  full_name: string | null;
  businesses: string | null;
}

const when = (iso: string) =>
  new Date(iso).toLocaleString("en-KE", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Africa/Nairobi",
  });
const TONE: Record<string, string> = {
  completed: "#15803d",
  pending: "#a16207",
  held: "#a16207",
  failed: "#b91c1c",
  cancelled: "#64748b",
  refunded: "#64748b",
};

export default async function PaymentsPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string; q?: string; page?: string }>;
}) {
  const admin = await requirePermissionPage("payments.view");
  const sp = await searchParams;
  const status = (STATUSES as readonly string[]).includes(sp.status ?? "")
    ? sp.status!
    : null;
  const q = (sp.q ?? "").trim().slice(0, 80);
  const page = parseAdminPage(sp.page);

  const { data, error } = await adminDb().rpc("admin_list_payments", {
    p_admin_id: admin.adminId,
    p_status: status,
    p_search: q,
    p_page: page,
    p_page_size: PAGE_SIZE,
  });
  const result = (data ?? { total: 0, rows: [] }) as {
    total: number;
    rows: PaymentRow[];
  };
  const totalPages = Math.max(1, Math.ceil(Number(result.total) / PAGE_SIZE));
  const href = (p: number) =>
    `?${new URLSearchParams({ ...(status ? { status } : {}), ...(q ? { q } : {}), page: String(p) })}`;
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
        title="Payments"
        description="Every M-Pesa payment attempt. Status comes from Safaricom's callback or reconciliation; it can't be edited here."
      />
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: 8,
          alignItems: "center",
          marginBottom: 16,
        }}
      >
        <Link href="?" style={chip(!status)}>
          All
        </Link>
        {STATUSES.map((s) => (
          <Link key={s} href={`?status=${s}`} style={chip(status === s)}>
            {s}
          </Link>
        ))}
        <form
          method="GET"
          style={{ display: "flex", gap: 6, marginLeft: "auto" }}
        >
          {status && <input type="hidden" name="status" value={status} />}
          <input
            className="input"
            name="q"
            defaultValue={q}
            placeholder="Receipt, request ID or email"
            style={{ width: 240 }}
            maxLength={80}
          />
          <button type="submit" className="btn btn-sm btn-secondary">
            Search
          </button>
        </form>
      </div>
      {error && (
        <p role="alert" style={{ color: "#dc2626" }}>
          Payments could not be loaded. Check that the latest migrations are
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
            "Date",
            "Customer",
            "Business",
            "Amount",
            "Plan",
            "Status",
            "Reference",
            "Phone",
            "Provider",
          ]}
        >
          {result.rows.length === 0 ? (
            <AdminEmptyRow
              colSpan={9}
              message={
                q || status
                  ? "No payments match these filters."
                  : "No payments recorded yet."
              }
            />
          ) : (
            result.rows.map((p) => (
              <tr key={p.id} style={{ borderBottom: "1px solid #f1f5f9" }}>
                <AdminTD
                  style={{ fontSize: "0.8125rem", whiteSpace: "nowrap" }}
                >
                  {when(p.created_at)}
                </AdminTD>
                <AdminTD style={{ fontSize: "0.8125rem" }}>
                  {p.full_name || p.email || "Unknown"}
                  <br />
                  <span style={{ color: "#64748b" }}>
                    {p.full_name ? p.email : ""}
                  </span>
                </AdminTD>
                <AdminTD style={{ fontSize: "0.8125rem" }}>
                  {p.businesses ?? "—"}
                </AdminTD>
                <AdminTD style={{ fontSize: "0.875rem", fontWeight: 600 }}>
                  KES {new Intl.NumberFormat("en-KE").format(p.amount_kes)}
                </AdminTD>
                <AdminTD style={{ fontSize: "0.8125rem" }}>
                  {p.target_plan_name ?? "—"}
                  {p.billing_cycle ? ` · ${p.billing_cycle}` : ""}
                </AdminTD>
                <AdminTD style={{ fontSize: "0.8125rem" }}>
                  <strong style={{ color: TONE[p.status] ?? "#0f172a" }}>
                    {p.status}
                  </strong>
                  {(p.hold_reason ||
                    (p.status === "failed" && p.result_desc)) && (
                    <>
                      <br />
                      <span style={{ color: "#64748b" }}>
                        {p.hold_reason || p.result_desc}
                      </span>
                    </>
                  )}
                </AdminTD>
                <AdminTD
                  style={{
                    fontSize: "0.75rem",
                    fontFamily: "var(--font-mono)",
                  }}
                >
                  {p.receipt ?? p.checkout_request_id ?? "—"}
                </AdminTD>
                <AdminTD
                  style={{
                    fontSize: "0.75rem",
                    fontFamily: "var(--font-mono)",
                  }}
                >
                  {p.phone_masked ?? "—"}
                </AdminTD>
                <AdminTD style={{ fontSize: "0.8125rem" }}>
                  {p.provider}
                </AdminTD>
              </tr>
            ))
          )}
        </AdminTable>
      </div>
      <p style={{ fontSize: "0.8125rem", color: "#64748b", margin: "10px 0" }}>
        {result.total} payment{Number(result.total) === 1 ? "" : "s"}
      </p>
      <AdminPagination current={page} total={totalPages} hrefFn={href} />
    </AdminPageWrapper>
  );
}
