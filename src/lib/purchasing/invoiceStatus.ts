/**
 * Invoice lifecycle (mirrors the trigger in 20261203130000_invoice_lifecycle.sql;
 * the database is the authority, this only decides which choices to offer).
 *
 *   NOT_ISSUED  no invoice exists yet
 *   PENDING     expected but not arrived
 *   RECEIVED    in hand (the reference is optional)
 *   LOST        existed and was lost (the reference may still be known)
 */
export const INVOICE_STATUSES = [
  "NOT_ISSUED",
  "PENDING",
  "RECEIVED",
  "LOST",
] as const;
export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];

export const INVOICE_STATUS_LABELS: Record<InvoiceStatus, string> = {
  NOT_ISSUED: "Not issued yet",
  PENDING: "Pending (expected)",
  RECEIVED: "Received",
  LOST: "Lost",
};

const NEXT: Record<InvoiceStatus, readonly InvoiceStatus[]> = {
  NOT_ISSUED: ["PENDING", "RECEIVED", "LOST"],
  PENDING: ["NOT_ISSUED", "RECEIVED", "LOST"],
  RECEIVED: ["LOST"],
  LOST: ["PENDING", "RECEIVED"],
};

export function isInvoiceStatus(v: unknown): v is InvoiceStatus {
  return (
    typeof v === "string" && (INVOICE_STATUSES as readonly string[]).includes(v)
  );
}

/** The status itself plus every status it may move to. */
export function invoiceStatusChoices(from: InvoiceStatus): InvoiceStatus[] {
  return [from, ...NEXT[from]];
}

export function canChangeInvoiceStatus(
  from: InvoiceStatus,
  to: InvoiceStatus,
): boolean {
  return from === to || NEXT[from].includes(to);
}
