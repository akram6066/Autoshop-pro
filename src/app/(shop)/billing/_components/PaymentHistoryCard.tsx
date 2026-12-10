export interface InvoiceRow {
  id: string;
  invoice_number: string;
  plan_display_name: string;
  billing_cycle: "monthly" | "annual";
  period_start: string;
  period_end: string;
  total_paid_kes: number;
  mpesa_receipt_number: string | null;
  status: "paid" | "void" | "refunded" | "partially_refunded";
  issued_at: string;
}

const STATUS_LABEL: Record<InvoiceRow["status"], string> = {
  paid: "Paid",
  void: "Void",
  refunded: "Refunded",
  partially_refunded: "Partly refunded",
};

const fmtDate = (iso: string) =>
  new Date(iso).toLocaleDateString("en-KE", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "Africa/Nairobi",
  });

/** The account's own invoices (read through RLS), newest first. */
export function PaymentHistoryCard({ invoices }: { invoices: InvoiceRow[] }) {
  return (
    <section
      aria-labelledby="payment-history-title"
      className="card"
      style={{ marginTop: 24, padding: 20 }}
    >
      <h2
        id="payment-history-title"
        style={{
          fontSize: "1rem",
          fontWeight: 700,
          color: "var(--color-ink-primary)",
          marginBottom: 4,
        }}
      >
        Payment history
      </h2>
      <p
        style={{
          fontSize: "0.8125rem",
          color: "var(--color-ink-tertiary)",
          marginBottom: 14,
        }}
      >
        Your M-Pesa payments and the period each one covers.
      </p>

      {invoices.length === 0 ? (
        <p
          style={{ fontSize: "0.875rem", color: "var(--color-ink-secondary)" }}
        >
          No payments yet. Your invoices will appear here after you pay.
        </p>
      ) : (
        <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
          {invoices.map((inv) => (
            <li
              key={inv.id}
              style={{
                display: "flex",
                justifyContent: "space-between",
                gap: 12,
                padding: "12px 0",
                borderTop: "1px solid var(--color-border-subtle)",
              }}
            >
              <div style={{ minWidth: 0 }}>
                <p
                  style={{
                    fontSize: "0.875rem",
                    fontWeight: 600,
                    color: "var(--color-ink-primary)",
                  }}
                >
                  {inv.plan_display_name} ·{" "}
                  {inv.billing_cycle === "annual" ? "Annual" : "Monthly"}
                </p>
                <p
                  style={{
                    fontSize: "0.75rem",
                    color: "var(--color-ink-tertiary)",
                    marginTop: 2,
                  }}
                >
                  {fmtDate(inv.period_start)} – {fmtDate(inv.period_end)}
                </p>
                <p
                  style={{
                    fontSize: "0.75rem",
                    color: "var(--color-ink-tertiary)",
                    fontFamily: "var(--font-mono)",
                    marginTop: 2,
                    overflowWrap: "anywhere",
                  }}
                >
                  {inv.invoice_number}
                  {inv.mpesa_receipt_number
                    ? ` · M-Pesa ${inv.mpesa_receipt_number}`
                    : ""}
                </p>
              </div>
              <div style={{ textAlign: "right", flexShrink: 0 }}>
                <p
                  style={{
                    fontSize: "0.875rem",
                    fontWeight: 700,
                    color: "var(--color-ink-primary)",
                  }}
                >
                  KES {inv.total_paid_kes.toLocaleString()}
                </p>
                <p
                  style={{
                    fontSize: "0.75rem",
                    color:
                      inv.status === "paid"
                        ? "var(--color-success)"
                        : "var(--color-warning)",
                    marginTop: 2,
                  }}
                >
                  {STATUS_LABEL[inv.status]} · {fmtDate(inv.issued_at)}
                </p>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
