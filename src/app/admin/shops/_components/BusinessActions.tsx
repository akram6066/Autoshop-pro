"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { deleteShop, restoreShop } from "../_actions";
import { changeBusinessPlan, adjustBusinessTrial } from "../[id]/_actions";

export interface PlanOption {
  name: string;
  label: string;
}

type Kind = "plan" | "trial" | "trash" | "restore" | null;
const MIN_REASON = 5;

function Dialog({
  title,
  children,
  onClose,
  onConfirm,
  confirmLabel,
  danger,
  disabled,
  pending,
  error,
}: {
  title: string;
  children: React.ReactNode;
  onClose: () => void;
  onConfirm: () => void;
  confirmLabel: string;
  danger?: boolean;
  disabled: boolean;
  pending: boolean;
  error: string | null;
}) {
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(15,23,42,0.5)",
        display: "grid",
        placeItems: "center",
        zIndex: 60,
        padding: 16,
      }}
    >
      <div
        style={{
          background: "white",
          borderRadius: 12,
          padding: 22,
          width: "100%",
          maxWidth: 460,
        }}
      >
        <h2
          style={{ fontSize: "1.0625rem", fontWeight: 700, margin: "0 0 10px" }}
        >
          {title}
        </h2>
        {children}
        {error && (
          <p
            role="alert"
            style={{
              color: "#dc2626",
              fontSize: "0.8125rem",
              margin: "10px 0 0",
            }}
          >
            {error}
          </p>
        )}
        <div
          style={{
            display: "flex",
            justifyContent: "flex-end",
            gap: 8,
            marginTop: 16,
          }}
        >
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={onClose}
            disabled={pending}
          >
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            style={
              danger
                ? { background: "#dc2626", borderColor: "#dc2626" }
                : undefined
            }
            onClick={onConfirm}
            disabled={pending || disabled}
          >
            {pending ? "Saving…" : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

const note = {
  fontSize: "0.8125rem",
  color: "#475569",
  margin: "0 0 12px",
} as const;
const label = {
  display: "block",
  fontSize: "0.8125rem",
  fontWeight: 600,
  marginTop: 10,
} as const;

/**
 * Business 360 administrative actions. Every change opens a confirmation dialog that states its
 * effect and asks for a reason (recorded in the audit trail). There is deliberately NO permanent
 * deletion here: that stays in the trash list behind its own typed-name confirmation.
 */
export function BusinessActions({
  shopId,
  shopName,
  inTrash,
  onTrial,
  plans,
  currentPlan,
  canManage,
  canBill,
  ownerEmail,
}: {
  shopId: string;
  shopName: string;
  inTrash: boolean;
  onTrial: boolean;
  plans: PlanOption[];
  currentPlan: string | null;
  canManage: boolean;
  canBill: boolean;
  ownerEmail: string | null;
}) {
  const [kind, setKind] = useState<Kind>(null);
  const [reason, setReason] = useState("");
  const [plan, setPlan] = useState(currentPlan ?? plans[0]?.name ?? "");
  const [months, setMonths] = useState(1);
  const [days, setDays] = useState(7);
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [pending, start] = useTransition();

  const close = () => {
    setKind(null);
    setReason("");
    setTyped("");
    setError(null);
  };
  const reasonOk = reason.trim().length >= MIN_REASON;

  function run(
    action: () => Promise<
      { ok: true } | { ok: false; error?: string; message?: string }
    >,
    okMessage: string,
  ) {
    setError(null);
    start(async () => {
      try {
        const r = await action();
        if (r.ok) {
          close();
          setDone(okMessage);
        } else {
          setError(
            ("error" in r && r.error) ||
              ("message" in r && r.message) ||
              "The change was not made.",
          );
        }
      } catch {
        setError("The request failed. Reload the page and try again.");
      }
    });
  }

  const reasonField = (
    <label style={label}>
      Reason (recorded in the audit trail)
      <textarea
        className="input"
        rows={2}
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        style={{ width: "100%", marginTop: 4 }}
      />
    </label>
  );

  return (
    <>
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: 8,
          alignItems: "center",
        }}
      >
        <Link
          className="btn btn-secondary btn-sm"
          href={`/admin/users?q=${encodeURIComponent(ownerEmail ?? shopName)}`}
        >
          View users
        </Link>
        <a className="btn btn-secondary btn-sm" href="#activity">
          View activity
        </a>
        <a
          className="btn btn-secondary btn-sm"
          href={`/admin/shops/${shopId}/export`}
          download
        >
          Export information
        </a>
        {canBill && !inTrash && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => setKind("plan")}
          >
            Change plan
          </button>
        )}
        {canBill && !inTrash && onTrial && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => setKind("trial")}
          >
            Adjust trial
          </button>
        )}
        {canManage && !inTrash && (
          <button
            type="button"
            className="btn btn-sm"
            style={{
              background: "#fee2e2",
              color: "#991b1b",
              border: "1px solid #fca5a5",
            }}
            onClick={() => setKind("trash")}
          >
            Move to trash
          </button>
        )}
        {canManage && inTrash && (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => setKind("restore")}
          >
            Restore business
          </button>
        )}
      </div>
      {done && (
        <p
          role="status"
          style={{ color: "#166534", fontSize: "0.8125rem", margin: "8px 0 0" }}
        >
          {done}
        </p>
      )}

      {kind === "plan" && (
        <Dialog
          title={`Change plan for ${shopName}`}
          onClose={close}
          confirmLabel="Change plan"
          pending={pending}
          error={error}
          disabled={!reasonOk || !plan || months < 1}
          onConfirm={() =>
            run(
              () => changeBusinessPlan(shopId, plan, months, reason),
              "Plan changed.",
            )
          }
        >
          <p style={note}>
            Sets the plan by hand for the paid period below. A plan set this way
            is <strong>not counted as revenue</strong> until a payment backs it.
          </p>
          <label style={label}>
            Plan
            <select
              className="input"
              value={plan}
              onChange={(e) => setPlan(e.target.value)}
              style={{ width: "100%", marginTop: 4 }}
            >
              {plans.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.label}
                </option>
              ))}
            </select>
          </label>
          <label style={label}>
            Months (1–60)
            <input
              className="input"
              type="number"
              min={1}
              max={60}
              value={months}
              onChange={(e) => setMonths(Math.trunc(Number(e.target.value)))}
              style={{ width: "100%", marginTop: 4 }}
            />
          </label>
          {reasonField}
        </Dialog>
      )}

      {kind === "trial" && (
        <Dialog
          title={`Adjust trial for ${shopName}`}
          onClose={close}
          confirmLabel={days > 0 ? "Extend trial" : "Shorten trial"}
          pending={pending}
          error={error}
          disabled={!reasonOk || !Number.isInteger(days) || days === 0}
          onConfirm={() =>
            run(
              () => adjustBusinessTrial(shopId, days, reason),
              "Trial updated.",
            )
          }
        >
          <p style={note}>
            Enter a positive number of days to extend, or a negative number to
            shorten. A trial cannot be shortened into the past.
          </p>
          <label style={label}>
            Days (−365 to 365)
            <input
              className="input"
              type="number"
              value={days}
              onChange={(e) => setDays(Math.trunc(Number(e.target.value)))}
              style={{ width: "100%", marginTop: 4 }}
            />
          </label>
          {reasonField}
        </Dialog>
      )}

      {kind === "trash" && (
        <Dialog
          title={`Move ${shopName} to the trash?`}
          onClose={close}
          confirmLabel="Move to trash"
          danger
          pending={pending}
          error={error}
          disabled={!reasonOk || typed.trim() !== shopName}
          onConfirm={() =>
            run(
              () => deleteShop(shopId, reason),
              "Moved to the trash. It can be restored from the trash list.",
            )
          }
        >
          <p style={note}>
            Its members lose access to it.{" "}
            <strong>Nothing is permanently deleted</strong>: you can restore it
            any time. Permanent deletion is a separate step in the trash list.
          </p>
          <label style={label}>
            Type the business name to confirm: <em>{shopName}</em>
            <input
              className="input"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              style={{ width: "100%", marginTop: 4 }}
            />
          </label>
          {reasonField}
        </Dialog>
      )}

      {kind === "restore" && (
        <Dialog
          title={`Restore ${shopName}?`}
          onClose={close}
          confirmLabel="Restore"
          pending={pending}
          error={error}
          disabled={false}
          onConfirm={() => run(() => restoreShop(shopId), "Business restored.")}
        >
          <p style={note}>
            The business and its data become available to its members again.
          </p>
        </Dialog>
      )}
    </>
  );
}
