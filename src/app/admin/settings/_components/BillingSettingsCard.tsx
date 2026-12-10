"use client";

import { useState, useTransition } from "react";
import { saveBillingSettings } from "../_actions";

export function BillingSettingsCard({
  initialGraceDays,
}: {
  initialGraceDays: number;
}) {
  const [days, setDays] = useState(initialGraceDays);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function handleSave() {
    setError(null);
    startTransition(async () => {
      try {
        const res = await saveBillingSettings(days);
        if (res.ok) {
          setSaved(true);
          setTimeout(() => setSaved(false), 2500);
        } else setError(res.error);
      } catch {
        setError("Failed to save settings.");
      }
    });
  }

  return (
    <div
      style={{
        background: "white",
        border: "1px solid #e2e8f0",
        borderRadius: 14,
        padding: 24,
        marginTop: 20,
        boxShadow: "0 1px 3px rgba(0,0,0,0.06)",
      }}
    >
      <h2 style={{ fontSize: "1rem", fontWeight: 700, marginBottom: 4 }}>
        Renewal grace period
      </h2>
      <p style={{ fontSize: "0.875rem", color: "#64748b", marginBottom: 16 }}>
        How many days a paid plan keeps its paid limits after it ends, so a late
        M-Pesa payment does not cut a shop off. After this the shop drops to
        Free limits (nothing is deleted). 0 means no grace.
      </p>
      <label
        style={{
          display: "flex",
          alignItems: "center",
          gap: 10,
          fontSize: "0.875rem",
        }}
      >
        Grace days
        <input
          type="number"
          min={0}
          max={30}
          step={1}
          value={days}
          onChange={(e) => setDays(Number(e.target.value))}
          className="input"
          style={{ width: 90 }}
        />
      </label>
      {error && (
        <p style={{ color: "#dc2626", fontSize: "0.8125rem", marginTop: 10 }}>
          {error}
        </p>
      )}
      <button
        type="button"
        onClick={handleSave}
        disabled={pending}
        className="btn btn-primary btn-sm"
        style={{ marginTop: 16 }}
      >
        {pending ? "Saving..." : saved ? "Saved" : "Save"}
      </button>
    </div>
  );
}
