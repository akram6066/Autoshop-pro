"use client";

import { useState, useTransition } from "react";
import { addTicketNote, updateTicket } from "../_actions";

const STATUS_LABELS: Record<string, string> = {
  open: "Open",
  in_progress: "In progress",
  waiting_customer: "Waiting for customer",
  resolved: "Resolved",
  closed: "Closed",
};
const PRIORITY_LABELS: Record<string, string> = {
  low: "Low",
  normal: "Normal",
  high: "High",
  urgent: "Urgent",
};

export function TicketControls({
  id,
  status,
  priority,
  assignedTo,
  assignable,
  canManage,
}: {
  id: string;
  status: string;
  priority: string;
  assignedTo: string | null;
  assignable: Array<{ id: string; name: string; role: string }>;
  canManage: boolean;
}) {
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  function change(input: {
    ticketStatus?: string;
    priority?: string;
    assignedTo?: string | null;
  }) {
    setError(null);
    start(async () => {
      try {
        const res = await updateTicket({ id, ...input });
        if (!res.ok) setError(res.error);
      } catch {
        setError("The request failed. Reload and try again.");
      }
    });
  }

  const field: React.CSSProperties = {
    display: "flex",
    flexDirection: "column",
    gap: 4,
    fontSize: "0.75rem",
    fontWeight: 600,
    color: "#64748b",
  };
  return (
    <div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 14 }}>
        <label style={field}>
          Status
          <select
            className="input"
            value={status}
            disabled={!canManage || pending}
            onChange={(e) => change({ ticketStatus: e.target.value })}
          >
            {Object.entries(STATUS_LABELS).map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
        </label>
        <label style={field}>
          Priority
          <select
            className="input"
            value={priority}
            disabled={!canManage || pending}
            onChange={(e) => change({ priority: e.target.value })}
          >
            {Object.entries(PRIORITY_LABELS).map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
        </label>
        <label style={field}>
          Assigned to
          <select
            className="input"
            value={assignedTo ?? ""}
            disabled={!canManage || pending}
            onChange={(e) => change({ assignedTo: e.target.value || null })}
          >
            <option value="">Unassigned</option>
            {assignable.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      {error && (
        <p
          role="alert"
          style={{ color: "#dc2626", fontSize: "0.8125rem", margin: "8px 0 0" }}
        >
          {error}
        </p>
      )}
    </div>
  );
}

export function NoteForm({ ticketId }: { ticketId: string }) {
  const [kind, setKind] = useState<"internal" | "communication">("internal");
  const [body, setBody] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  function submit() {
    setError(null);
    start(async () => {
      try {
        const res = await addTicketNote({ ticketId, kind, body });
        if (res.ok) setBody("");
        else setError(res.error);
      } catch {
        setError("The request failed. Reload and try again.");
      }
    });
  }

  return (
    <div>
      <div
        role="radiogroup"
        aria-label="Entry type"
        style={{
          display: "flex",
          gap: 14,
          fontSize: "0.8125rem",
          marginBottom: 8,
        }}
      >
        <label>
          <input
            type="radio"
            name="kind"
            checked={kind === "internal"}
            onChange={() => setKind("internal")}
          />{" "}
          Internal note (staff only)
        </label>
        <label>
          <input
            type="radio"
            name="kind"
            checked={kind === "communication"}
            onChange={() => setKind("communication")}
          />{" "}
          Record of customer communication
        </label>
      </div>
      <textarea
        className="input"
        rows={3}
        maxLength={4000}
        value={body}
        onChange={(e) => setBody(e.target.value)}
        style={{ width: "100%" }}
        placeholder={
          kind === "internal"
            ? "Visible to administrators only"
            : "e.g. Replied by email on 9 Dec, explained how to reset the password"
        }
      />
      {kind === "communication" && (
        <p style={{ fontSize: "0.75rem", color: "#64748b", margin: "4px 0 0" }}>
          This only records the conversation. Nothing is sent to the customer
          from here.
        </p>
      )}
      {error && (
        <p
          role="alert"
          style={{ color: "#dc2626", fontSize: "0.8125rem", margin: "6px 0 0" }}
        >
          {error}
        </p>
      )}
      <button
        type="button"
        className="btn btn-primary btn-sm"
        style={{ marginTop: 8 }}
        onClick={submit}
        disabled={pending || body.trim().length === 0}
      >
        {pending ? "Saving…" : "Add entry"}
      </button>
    </div>
  );
}
