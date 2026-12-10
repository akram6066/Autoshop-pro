import { adminDb } from "@/lib/admin/db";

const EVENT_LABEL: Record<string, string> = {
  payment_activated: "Payment confirmed",
  trial_started: "Trial started",
  cancelled: "Cancelled by user",
  expired: "Expired",
  admin_override_granted: "Free access granted",
  admin_override_revoked: "Access revoked",
  admin_extended: "Admin change",
};

const ACTOR_LABEL: Record<string, string> = {
  mpesa: "M-Pesa",
  admin: "Admin",
  user: "User",
  system: "System",
};

const fmt = (iso: string) =>
  new Date(iso).toLocaleString("en-KE", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Africa/Nairobi",
  });

type EventRow = {
  id: string;
  user_id: string | null;
  event_type: string;
  from_status: string | null;
  to_status: string;
  to_plan_id: string | null;
  actor_type: string;
  actor_id: string | null;
  metadata: Record<string, unknown> | null;
  created_at: string;
};

type InvoiceRow = {
  id: string;
  user_id: string | null;
  invoice_number: string;
  plan_display_name: string;
  billing_cycle: string;
  total_paid_kes: number;
  mpesa_receipt_number: string | null;
  status: string;
  issued_at: string;
};

const cell = {
  padding: "8px 10px",
  fontSize: "0.8125rem",
  color: "#0f172a",
  borderTop: "1px solid #f1f5f9",
  verticalAlign: "top",
} as const;

const head = {
  ...cell,
  fontSize: "0.6875rem",
  fontWeight: 600,
  color: "#64748b",
  textTransform: "uppercase",
  letterSpacing: "0.06em",
  borderTop: "none",
  textAlign: "left",
} as const;

/** The newest invoices and ledger events across all accounts (platform admin only). */
export async function BillingActivitySection() {
  const db = adminDb();
  const [eventsRes, invoicesRes, plansRes] = await Promise.all([
    db
      .from("subscription_events")
      .select(
        "id, user_id, event_type, from_status, to_status, to_plan_id, actor_type, actor_id, metadata, created_at",
      )
      .order("created_at", { ascending: false })
      .limit(20),
    db
      .from("billing_invoices")
      .select(
        "id, user_id, invoice_number, plan_display_name, billing_cycle, total_paid_kes, mpesa_receipt_number, status, issued_at",
      )
      .order("issued_at", { ascending: false })
      .limit(10),
    db.from("subscription_plans").select("id, display_name"),
  ]);

  const events = (eventsRes.data ?? []) as unknown as EventRow[];
  const invoices = (invoicesRes.data ?? []) as unknown as InvoiceRow[];
  const planName = new Map(
    (plansRes.data ?? []).map((p) => [
      p.id as string,
      p.display_name as string,
    ]),
  );

  const ids = [
    ...new Set(
      [
        ...events.map((e) => e.user_id),
        ...invoices.map((i) => i.user_id),
      ].filter((x): x is string => !!x),
    ),
  ];
  const names = new Map<string, string>();
  if (ids.length > 0) {
    const { data: profiles } = await db
      .from("profiles")
      .select("id, full_name")
      .in("id", ids);
    for (const p of profiles ?? []) {
      names.set(p.id as string, (p.full_name as string | null) ?? "Unknown");
    }
  }
  const who = (id: string | null) =>
    id ? (names.get(id) ?? `${id.slice(0, 8)}…`) : "—";

  return (
    <section
      aria-labelledby="billing-activity-title"
      style={{
        background: "white",
        border: "1px solid #e2e8f0",
        borderRadius: 12,
        padding: 20,
        marginBottom: 24,
      }}
    >
      <h2
        id="billing-activity-title"
        style={{
          fontSize: "1rem",
          fontWeight: 700,
          color: "#0f172a",
          marginBottom: 4,
        }}
      >
        Recent billing activity
      </h2>
      <p style={{ fontSize: "0.8125rem", color: "#64748b", marginBottom: 16 }}>
        The newest invoices and subscription changes. Records cannot be edited
        or deleted.
      </p>

      <h3
        style={{
          fontSize: "0.8125rem",
          fontWeight: 700,
          color: "#0f172a",
          marginBottom: 6,
        }}
      >
        Invoices
      </h3>
      {invoices.length === 0 ? (
        <p
          style={{ fontSize: "0.8125rem", color: "#64748b", marginBottom: 18 }}
        >
          No invoices yet. One is created for every confirmed M-Pesa payment.
        </p>
      ) : (
        <div style={{ overflowX: "auto", marginBottom: 18 }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr>
                <th style={head}>Invoice</th>
                <th style={head}>Account</th>
                <th style={head}>Plan</th>
                <th style={head}>Amount</th>
                <th style={head}>Receipt</th>
                <th style={head}>Date</th>
              </tr>
            </thead>
            <tbody>
              {invoices.map((i) => (
                <tr key={i.id}>
                  <td style={{ ...cell, fontFamily: "var(--font-mono)" }}>
                    {i.invoice_number}
                  </td>
                  <td style={cell}>{who(i.user_id)}</td>
                  <td style={cell}>
                    {i.plan_display_name} ·{" "}
                    {i.billing_cycle === "annual" ? "Annual" : "Monthly"}
                  </td>
                  <td style={cell}>
                    KES {i.total_paid_kes.toLocaleString()}
                    {i.status !== "paid" ? ` (${i.status})` : ""}
                  </td>
                  <td style={{ ...cell, fontFamily: "var(--font-mono)" }}>
                    {i.mpesa_receipt_number ?? "—"}
                  </td>
                  <td style={cell}>{fmt(i.issued_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <h3
        style={{
          fontSize: "0.8125rem",
          fontWeight: 700,
          color: "#0f172a",
          marginBottom: 6,
        }}
      >
        Subscription changes
      </h3>
      {events.length === 0 ? (
        <p style={{ fontSize: "0.8125rem", color: "#64748b" }}>
          No changes recorded yet. Payments, trials, cancellations, expiries and
          admin actions appear here from now on.
        </p>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr>
                <th style={head}>When</th>
                <th style={head}>Account</th>
                <th style={head}>Change</th>
                <th style={head}>Status</th>
                <th style={head}>Plan</th>
                <th style={head}>By</th>
              </tr>
            </thead>
            <tbody>
              {events.map((e) => (
                <tr key={e.id}>
                  <td style={cell}>{fmt(e.created_at)}</td>
                  <td style={cell}>{who(e.user_id)}</td>
                  <td style={cell}>
                    {EVENT_LABEL[e.event_type] ?? e.event_type}
                  </td>
                  <td style={cell}>
                    {e.from_status ? `${e.from_status} → ` : ""}
                    {e.to_status}
                  </td>
                  <td style={cell}>
                    {e.to_plan_id ? (planName.get(e.to_plan_id) ?? "—") : "—"}
                  </td>
                  <td style={cell}>
                    {ACTOR_LABEL[e.actor_type] ?? e.actor_type}
                    {e.actor_type === "admin" && e.actor_id
                      ? ` · ${who(e.actor_id)}`
                      : ""}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
