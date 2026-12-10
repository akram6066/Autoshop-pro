"use client";

import { useState, useTransition } from "react";
import { updatePlan } from "../_actions";

export interface PlanRow {
  id: string;
  name: string;
  display_name: string;
  price_kes: number;
  annual_discount_pct: number;
  trial_days: number;
  max_shops: number;
  max_products_per_shop: number;
  max_staff_per_shop: number;
  max_sales_per_month: number;
  max_rooms_per_shop: number;
  max_categories_per_owner: number;
}

function Field({
  name,
  label,
  defaultValue,
  min,
  max,
}: {
  name: string;
  label: string;
  defaultValue: number;
  min?: number;
  max?: number;
}) {
  return (
    <div>
      <label
        style={{
          display: "block",
          fontSize: "0.6875rem",
          fontWeight: 600,
          color: "#64748b",
          textTransform: "uppercase",
          letterSpacing: "0.06em",
          marginBottom: 4,
        }}
      >
        {label}
      </label>
      <input
        name={name}
        type="number"
        defaultValue={defaultValue}
        min={min ?? 0}
        max={max}
        style={{
          width: "100%",
          padding: "7px 10px",
          borderRadius: 8,
          border: "1px solid #e2e8f0",
          fontSize: "0.875rem",
          background: "white",
          color: "#0f172a",
        }}
      />
    </div>
  );
}

const PLAN_COLORS: Record<string, string> = {
  pro: "#7c3aed",
  ultra_pro: "#1d4ed8",
  free_forever: "#15803d",
  trial: "#0369a1",
};

function PlanCardForm({ plan }: { plan: PlanRow }) {
  const [pending, startTransition] = useTransition();
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    setError(null);
    setSaved(false);
    startTransition(async () => {
      try {
        const res = await updatePlan(plan.id, fd);
        if (res.ok) {
          setSaved(true);
          setTimeout(() => setSaved(false), 2500);
        } else {
          setError(res.error);
        }
      } catch {
        setError("Failed to save plan changes.");
      }
    });
  }

  return (
    <form
      onSubmit={handleSubmit}
      style={{
        border: "1px solid #e2e8f0",
        borderRadius: 10,
        padding: "16px 18px",
        background: "#f8fafc",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 10,
          marginBottom: 14,
        }}
      >
        <div
          style={{
            width: 8,
            height: 8,
            borderRadius: "50%",
            background: PLAN_COLORS[plan.name] ?? "#94a3b8",
          }}
        />
        <input
          name="display_name"
          defaultValue={plan.display_name}
          required
          maxLength={100}
          style={{
            fontWeight: 700,
            fontSize: "0.9375rem",
            color: "#0f172a",
            border: "none",
            background: "transparent",
            outline: "none",
            width: 200,
            borderBottom: "1px dashed #cbd5e1",
            paddingBottom: 2,
          }}
        />
        <span style={{ fontSize: "0.75rem", color: "#94a3b8", marginLeft: 4 }}>
          ({plan.name})
        </span>
      </div>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fill, minmax(160px, 1fr))",
          gap: 12,
          marginBottom: 14,
        }}
      >
        <Field
          name="price_kes"
          label="Price (KES/mo)"
          defaultValue={plan.price_kes}
          min={0}
          max={10000000}
        />
        <Field
          name="annual_discount_pct"
          label="Annual discount %"
          defaultValue={plan.annual_discount_pct ?? 20}
          min={0}
          max={100}
        />
        <Field
          name="trial_days"
          label="Trial days"
          defaultValue={plan.trial_days}
          min={0}
          max={365}
        />
        <Field
          name="max_shops"
          label="Max shops"
          defaultValue={plan.max_shops}
          min={1}
          max={1000}
        />
        <Field
          name="max_products_per_shop"
          label="Max products/shop"
          defaultValue={plan.max_products_per_shop}
          min={1}
          max={100000}
        />
        <Field
          name="max_staff_per_shop"
          label="Max staff/shop"
          defaultValue={plan.max_staff_per_shop}
          min={1}
          max={500}
        />
        <Field
          name="max_sales_per_month"
          label="Max sales/month"
          defaultValue={plan.max_sales_per_month}
          min={1}
          max={1000000}
        />
        <Field
          name="max_rooms_per_shop"
          label="Max rooms/shop"
          defaultValue={plan.max_rooms_per_shop}
          min={1}
          max={500}
        />
        <Field
          name="max_categories_per_owner"
          label="Max categories"
          defaultValue={plan.max_categories_per_owner}
          min={1}
          max={1000}
        />
      </div>

      {error && (
        <p
          role="alert"
          style={{
            fontSize: "0.8125rem",
            color: "#dc2626",
            marginBottom: 10,
          }}
        >
          {error}
        </p>
      )}

      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <button
          type="submit"
          disabled={pending}
          style={{
            padding: "7px 18px",
            borderRadius: 8,
            background: "#0f172a",
            color: "white",
            border: "none",
            fontSize: "0.8125rem",
            fontWeight: 600,
            cursor: pending ? "not-allowed" : "pointer",
            opacity: pending ? 0.6 : 1,
          }}
        >
          {pending ? "Saving…" : `Save ${plan.display_name}`}
        </button>
        {saved && (
          <span
            style={{
              fontSize: "0.8125rem",
              color: "#16a34a",
              fontWeight: 600,
            }}
          >
            Saved
          </span>
        )}
        <span style={{ fontSize: "0.75rem", color: "#94a3b8" }}>
          Every limit is a real cap; new limits apply to new records only
        </span>
      </div>
    </form>
  );
}

export function PlanConfigSection({ plans }: { plans: PlanRow[] }) {
  return (
    <div
      style={{
        background: "white",
        border: "1px solid #e2e8f0",
        borderRadius: 12,
        padding: "22px 24px",
        marginBottom: 24,
        boxShadow: "0 1px 3px rgba(0,0,0,0.06)",
      }}
    >
      <div style={{ marginBottom: 20 }}>
        <p
          style={{
            fontWeight: 700,
            fontSize: "0.9375rem",
            color: "#0f172a",
            marginBottom: 3,
          }}
        >
          Plan Configuration
        </p>
        <p style={{ fontSize: "0.8125rem", color: "#64748b" }}>
          Edit price, trial length, and usage limits for each plan. Changes take
          effect immediately.
        </p>
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
        {plans.map((plan) => (
          <PlanCardForm key={plan.id} plan={plan} />
        ))}
      </div>
    </div>
  );
}
