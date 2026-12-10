import Link from "next/link";
import { notFound } from "next/navigation";
import { z } from "zod";
import { adminDb } from "@/lib/admin/db";
import { requirePermissionPage } from "@/lib/admin/require-admin";
import { recordAuditBestEffort } from "@/lib/admin/audit";
import { hasPermission } from "@/lib/admin/permissions";
import { AdminPageWrapper } from "@/app/admin/_components/AdminUI";
import { ChartCard } from "@/app/admin/_components/charts";
import { NoteForm, TicketControls } from "../_components/TicketControls";

export const metadata = { title: "Ticket — Admin" };

interface Detail {
  ticket: {
    id: string;
    name: string;
    email: string;
    subject: string;
    message: string;
    ticketStatus: string;
    priority: string;
    assignedTo: string | null;
    createdAt: string;
    updatedAt: string;
    resolvedAt: string | null;
  };
  notes: Array<{
    id: string;
    kind: "internal" | "communication";
    body: string;
    created_at: string;
    author: string | null;
  }>;
  account: null | {
    userId: string;
    subscription: {
      status: string;
      planName: string | null;
      periodEnd: string | null;
    } | null;
    businesses: Array<{
      id: string;
      name: string;
      role: string;
      suspended: boolean;
    }>;
  };
  assignable: Array<{ id: string; name: string; role: string }>;
}

const when = (iso: string | null) =>
  iso
    ? new Date(iso).toLocaleString("en-KE", {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: "Africa/Nairobi",
      })
    : "—";
const muted = { color: "#64748b" } as const;

export default async function TicketPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const admin = await requirePermissionPage("support.view");
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) notFound();

  const { data, error } = await adminDb().rpc("admin_ticket_detail", {
    p_admin_id: admin.adminId,
    p_ticket_id: id,
  });
  if (error?.code === "P0002") notFound();
  if (error || !data) {
    return (
      <AdminPageWrapper>
        <p role="alert" style={{ color: "#dc2626" }}>
          This ticket could not be loaded. Reload and try again.
        </p>
      </AdminPageWrapper>
    );
  }
  const d = data as Detail;
  const canManage = hasPermission(admin.role, "support.manage");

  // Looking at a customer's account details from a ticket is recorded.
  if (d.account) {
    await recordAuditBestEffort(admin, {
      action: "support.viewed_customer_account",
      targetType: "ticket",
      targetId: id,
      after: { userId: d.account.userId },
    });
  }

  return (
    <AdminPageWrapper maxWidth={1100}>
      <Link href="/admin/support" style={{ fontSize: "0.8125rem", ...muted }}>
        ← All tickets
      </Link>
      <h1
        style={{ fontSize: "1.375rem", fontWeight: 700, margin: "8px 0 2px" }}
      >
        {d.ticket.subject}
      </h1>
      <p style={{ ...muted, fontSize: "0.875rem", margin: "0 0 16px" }}>
        {d.ticket.name} · {d.ticket.email} · opened {when(d.ticket.createdAt)}
        {d.ticket.resolvedAt ? ` · resolved ${when(d.ticket.resolvedAt)}` : ""}
      </p>

      <ChartCard title="Handling">
        <TicketControls
          id={d.ticket.id}
          status={d.ticket.ticketStatus}
          priority={d.ticket.priority}
          assignedTo={d.ticket.assignedTo}
          assignable={d.assignable}
          canManage={canManage}
        />
      </ChartCard>

      <div
        className="grid grid-cols-1 lg:grid-cols-3 gap-4"
        style={{ marginTop: 16 }}
      >
        <div
          className="lg:col-span-2"
          style={{ display: "grid", gap: 16, alignContent: "start" }}
        >
          <ChartCard title="Customer message">
            <p
              style={{
                whiteSpace: "pre-wrap",
                fontSize: "0.9375rem",
                margin: 0,
              }}
            >
              {d.ticket.message}
            </p>
          </ChartCard>
          <ChartCard
            title="Internal notes and communication log"
            subtitle="Notes are visible to administrators only."
          >
            {d.notes.length === 0 ? (
              <p style={{ ...muted, fontSize: "0.875rem", margin: "0 0 12px" }}>
                Nothing recorded yet.
              </p>
            ) : (
              <ul
                style={{
                  listStyle: "none",
                  margin: "0 0 14px",
                  padding: 0,
                  display: "grid",
                  gap: 8,
                }}
              >
                {d.notes.map((n) => (
                  <li
                    key={n.id}
                    style={{
                      padding: "9px 12px",
                      borderRadius: 8,
                      background: n.kind === "internal" ? "#fef9c3" : "#e0f2fe",
                      fontSize: "0.875rem",
                    }}
                  >
                    <div
                      style={{ fontSize: "0.75rem", fontWeight: 600, ...muted }}
                    >
                      {n.kind === "internal"
                        ? "Internal note"
                        : "Customer communication"}{" "}
                      · {n.author ?? "Unknown"} · {when(n.created_at)}
                    </div>
                    <div style={{ whiteSpace: "pre-wrap", marginTop: 2 }}>
                      {n.body}
                    </div>
                  </li>
                ))}
              </ul>
            )}
            {canManage ? (
              <NoteForm ticketId={d.ticket.id} />
            ) : (
              <p style={{ ...muted, fontSize: "0.8125rem", margin: 0 }}>
                Your role can read tickets but not add notes.
              </p>
            )}
          </ChartCard>
        </div>
        <ChartCard
          title="Customer account"
          subtitle="Matched by the e-mail on the ticket"
        >
          {!d.account ? (
            <p style={{ ...muted, fontSize: "0.875rem", margin: 0 }}>
              No account uses this e-mail address.
            </p>
          ) : (
            <div style={{ fontSize: "0.875rem" }}>
              <p style={{ margin: "0 0 8px" }}>
                <strong>Plan:</strong>{" "}
                {d.account.subscription?.planName ?? "Unknown"} (
                {d.account.subscription?.status ?? "no subscription"})
                {d.account.subscription?.periodEnd ? (
                  <>
                    <br />
                    <span style={muted}>
                      Renews or ends {when(d.account.subscription.periodEnd)}
                    </span>
                  </>
                ) : null}
              </p>
              <strong>Businesses</strong>
              {d.account.businesses.length === 0 ? (
                <p style={{ ...muted, margin: "4px 0 0" }}>None.</p>
              ) : (
                <ul style={{ margin: "4px 0 0", paddingLeft: 18 }}>
                  {d.account.businesses.map((b) => (
                    <li key={b.id}>
                      <Link href={`/admin/shops/${b.id}`}>{b.name}</Link>{" "}
                      <span style={muted}>
                        · {b.role}
                        {b.suspended ? " · suspended" : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </ChartCard>
      </div>
    </AdminPageWrapper>
  );
}
