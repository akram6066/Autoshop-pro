import { ArrowRight, X, Check } from "lucide-react";
import { Section, SectionHeader } from "./ui";

interface Shift {
  before: string;
  after: string;
}

/** Each "after" maps to a shipped feature: stock ledger, low-stock alerts, credit/partial payments, sales history, offline POS. */
const SHIFTS: readonly Shift[] = [
  {
    before: "Counting the shelves to find out what you have",
    after:
      "Every sale, restock and transfer updates your stock automatically, with a ledger to show why",
  },
  {
    before: "Finding out an item is finished when a customer asks",
    after:
      "Set a minimum per product and get a warning on your dashboard before it runs out",
  },
  {
    before: "Customer credit written in a notebook",
    after:
      "Credit and part payments recorded against the customer, with a list of who still owes you",
  },
  {
    before: "Sales stop when the internet goes down",
    after:
      "Keep selling offline. Sales are saved on the device and sent in order when you reconnect",
  },
  {
    before: "Not sure which staff member made a sale, or how it was paid",
    after:
      "Every sale shows who sold it and whether it was Cash, M-Pesa, Credit or Partial",
  },
] as const;

export default function OutcomesSection() {
  return (
    <Section id="outcomes" labelledBy="outcomes-title">
      <SectionHeader
        id="outcomes-title"
        eyebrow="Why shops switch"
        title="Stop guessing. Start knowing."
        intro="The everyday headaches of running a shop counter, and what changes."
      />
      <div className="mx-auto max-w-4xl overflow-hidden rounded-xl border border-black/[0.08] bg-white shadow-[var(--shadow-card)]">
        <div className="hidden grid-cols-2 border-b border-black/[0.07] bg-surface-2 text-xs font-bold uppercase tracking-wider sm:grid">
          <p className="px-6 py-3 text-ink-tertiary">Without a system</p>
          <p className="px-6 py-3 text-brand-700">With Kazivida</p>
        </div>
        <ul>
          {SHIFTS.map((shift) => (
            <li
              key={shift.before}
              className="grid border-b border-black/[0.07] last:border-b-0 sm:grid-cols-2"
            >
              <p className="flex items-start gap-3 px-5 py-4 text-[15px] text-ink-secondary sm:px-6 sm:py-5">
                <X
                  size={16}
                  className="mt-1 flex-shrink-0 text-danger"
                  aria-hidden="true"
                />
                <span>
                  <span className="sr-only">Without a system: </span>
                  {shift.before}
                </span>
              </p>
              <p className="flex items-start gap-3 bg-brand-50/60 px-5 py-4 text-[15px] font-medium sm:px-6 sm:py-5">
                <Check
                  size={16}
                  className="mt-1 flex-shrink-0 text-brand-600"
                  aria-hidden="true"
                />
                <span>
                  <span className="sr-only">With Kazivida: </span>
                  {shift.after}
                </span>
              </p>
            </li>
          ))}
        </ul>
      </div>
      <p className="mt-6 flex items-center justify-center gap-1.5 text-sm text-ink-tertiary">
        <ArrowRight size={14} aria-hidden="true" /> Each of these is a feature
        you can use today.
      </p>
    </Section>
  );
}
