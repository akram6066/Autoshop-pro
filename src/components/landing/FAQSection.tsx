"use client";

import { useState } from "react";
import { Plus, Minus } from "lucide-react";
import Container from "./Container";

const FAQS = [
  {
    q: "What is Kazivida?",
    a: "Kazivida is an offline-first shop management system, built for shops that sell products, that brings Point of Sale (POS), inventory and variant tracking, supplier and purchase management, customer debt tracking, reporting, and multi-branch control into one web application.",
  },
  {
    q: "Which business operations does it manage?",
    a: "Kazivida ERP manages daily counter sales (Cash, M-Pesa, Credit, and Partial payments), printable receipts, sales history, product catalogs and multi-size variants, storage rooms and stock transfers, stock alerts, stock movement ledgers, supplier profiles, purchase orders, customer credit balances, and sales/product reports.",
  },
  {
    q: "Can I manage multiple branches?",
    a: "Yes. Paid plans allow you to create and manage multiple shops under one owner account (the number of shops depends on your plan; see Pricing). You can switch between branches from the top header and view combined daily totals in the All Shops overview.",
  },
  {
    q: "Can I manage staff permissions?",
    a: "Yes. Shop owners can create or invite staff accounts per branch and remove access at any time. Staff members can run POS checkout, view sales, manage customers, and work with inventory, while owners retain exclusive access to settings, team management, billing, purchases, suppliers, reports, and the activity log.",
  },
  {
    q: "Does it support inventory management and bulk imports?",
    a: "Yes. You can organize inventory by category and storage room, manage multi-size product variants with individual SKUs and minimum stock thresholds, adjust stock in the Stock Ledger, and import or export products using Excel and CSV spreadsheets.",
  },
  {
    q: "Does it support purchases and suppliers?",
    a: "Yes. Owners can create supplier records, track outstanding balances owed to each supplier, create purchase orders, receive stock partially or in full into a selected storage room, and record supplier invoice payments.",
  },
  {
    q: "Does Kazivida ERP work without an internet connection?",
    a: "Core daily operations — including POS checkout, product updates, customer updates, and stock adjustments — work offline by storing data locally in browser IndexedDB and replaying operations in order once connectivity returns. Online-only modules such as live reports, purchases, and suppliers require an internet connection.",
  },
  {
    q: "How do I get started?",
    a: "Click Get Started to create an account with your name and email, complete the guided shop setup for your business name, storage rooms, and categories, and begin adding your products. No credit card is required for the Free plan.",
  },
  {
    q: "How is business data protected?",
    a: "Connections are encrypted over HTTPS, shop pages require a verified sign-in, and each shop's data is kept separate in the database so one shop cannot see another's records.",
  },
] as const;

export default function FAQSection() {
  const [openIdx, setOpenIdx] = useState<number | null>(0);

  return (
    <section
      id="faq"
      className="py-16 sm:py-20 lg:py-24 bg-white border-b border-black/10"
    >
      <Container>
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-10 lg:gap-14">
          <div className="lg:col-span-4 lg:sticky lg:top-24 lg:self-start">
            <p className="text-xs font-bold tracking-[0.12em] uppercase text-brand-700 mb-3">
              FAQ
            </p>
            <h2 className="text-2xl sm:text-4xl font-bold tracking-[-0.02em] text-ink-primary mb-4">
              Common questions
            </h2>
            <p className="text-sm sm:text-base text-ink-secondary leading-relaxed">
              Clear answers about Kazivida ERP modules, multi-branch support,
              offline behaviour, and data security.
            </p>
          </div>

          <div className="lg:col-span-8">
            <div className="divide-y divide-black/10 border-t border-b border-black/10">
              {FAQS.map((item, idx) => {
                const isOpen = openIdx === idx;
                const panelId = `faq-panel-${idx}`;
                const buttonId = `faq-btn-${idx}`;
                return (
                  <div key={item.q}>
                    <button
                      id={buttonId}
                      type="button"
                      aria-expanded={isOpen}
                      aria-controls={panelId}
                      onClick={() => setOpenIdx(isOpen ? null : idx)}
                      className="w-full flex items-center justify-between gap-4 py-5 text-left cursor-pointer group"
                    >
                      <span className="text-[15px] sm:text-base font-semibold text-ink-primary group-hover:text-brand-600 transition-colors">
                        {item.q}
                      </span>
                      <span
                        className={`w-8 h-8 rounded-lg flex items-center justify-center flex-shrink-0 border transition-colors ${
                          isOpen
                            ? "bg-brand-500 border-brand-500 text-white"
                            : "bg-surface-2 border-black/10 text-ink-secondary"
                        }`}
                      >
                        {isOpen ? (
                          <Minus size={16} aria-hidden="true" />
                        ) : (
                          <Plus size={16} aria-hidden="true" />
                        )}
                      </span>
                    </button>

                    <div
                      id={panelId}
                      role="region"
                      aria-labelledby={buttonId}
                      className={`faq-body ${isOpen ? "open" : ""}`}
                    >
                      <div className="faq-body-inner">
                        <p className="pb-5 pr-10 text-sm sm:text-[15px] text-ink-secondary leading-relaxed">
                          {item.a}
                        </p>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </Container>
    </section>
  );
}
