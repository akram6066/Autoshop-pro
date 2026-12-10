"use client";

import { Modal } from "@/components/ui/Modal";
import {
  HELD_STATE_LABEL,
  summarizeOperation,
  type HeldOperation,
} from "@/lib/sync/recoverySummary";
import { COMMAND_LABELS } from "./FailedSyncPanel";

/**
 * Owner-only list of HELD offline operations (their creator could not be
 * verified). Presentational: what is offered depends on the recovery state;
 * every action is re-authorized in lib/sync and by the server. A conflict is
 * final and offers no action except export.
 */
export function HeldOperationsModal({
  items,
  busyKey,
  onReview,
  onDismiss,
  onExport,
  onClose,
}: {
  items: HeldOperation[];
  busyKey: string | null;
  onReview: (op: HeldOperation) => void;
  onDismiss: (op: HeldOperation) => void;
  onExport: () => void;
  onClose: () => void;
}) {
  return (
    <Modal isOpen onClose={onClose} title="Held offline operations">
      <div className="space-y-4 text-sm">
        <p style={{ color: "var(--color-ink-secondary)" }}>
          These operations were saved on this device before their creator could
          be verified. They are never synced automatically. You can review each
          one and recover it under your own name, or export them for manual
          review.
        </p>

        {items.length === 0 ? (
          <p>No held operations.</p>
        ) : (
          <ul className="space-y-3">
            {items.map((op) => {
              const { entry, state } = op;
              const busy = busyKey !== null;
              return (
                <li
                  key={entry.id}
                  className="rounded-lg border p-3 space-y-2"
                  style={{ borderColor: "var(--color-border-subtle)" }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold">
                      {COMMAND_LABELS[entry.command] ?? entry.command}
                    </span>
                    <span
                      className="text-[11px] font-semibold"
                      data-state={state}
                    >
                      {HELD_STATE_LABEL[state]}
                    </span>
                  </div>
                  <p style={{ color: "var(--color-ink-secondary)" }}>
                    {summarizeOperation(entry)}
                  </p>
                  <p
                    className="text-xs"
                    style={{ color: "var(--color-ink-tertiary)" }}
                  >
                    {new Date(entry.created_at).toLocaleString()}
                  </p>

                  {op.terminal && state === "conflict" && (
                    <p role="alert" style={{ color: "var(--color-danger)" }}>
                      The server already has this operation from a different
                      user or shop. Recovery has stopped for good; export it if
                      you need the details.
                    </p>
                  )}
                  {op.terminal && state === "mismatch" && (
                    <p role="alert" style={{ color: "var(--color-danger)" }}>
                      {entry.recovery?.error ??
                        "The server already has a different operation under this id."}{" "}
                      Recovery has stopped for good; export it if you need the
                      details.
                    </p>
                  )}
                  {state === "blocked" && entry.recovery?.error && (
                    <p role="alert" style={{ color: "var(--color-danger)" }}>
                      Refused: {entry.recovery.error}
                    </p>
                  )}
                  {state === "retryable" && (
                    <p role="alert" style={{ color: "var(--color-warning)" }}>
                      Interrupted after repeated errors
                      {entry.recovery?.error ? `: ${entry.recovery.error}` : ""}
                      . Review it again to retry.
                    </p>
                  )}
                  {state === "in_progress" && (
                    <p style={{ color: "var(--color-ink-secondary)" }}>
                      Waiting to be sent under the approving owner&apos;s
                      session. The original stays held until the server accepts
                      it.
                      {op.recoveryEntry?.error
                        ? ` Last message: ${op.recoveryEntry.error}`
                        : ""}
                    </p>
                  )}
                  {!op.recoverable && (
                    <p style={{ color: "var(--color-ink-secondary)" }}>
                      Cannot be recovered in the app
                      {op.whyNot ? ` (${op.whyNot})` : ""}. Export it for manual
                      review.
                    </p>
                  )}

                  <div className="flex gap-2">
                    {op.canApprove && (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={busy}
                        onClick={() => onReview(op)}
                      >
                        {state === "held" ? "Review & recover" : "Review again"}
                      </button>
                    )}
                    {op.canDismiss && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        disabled={busy}
                        onClick={() => onDismiss(op)}
                      >
                        Remove failed attempt
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        <div className="flex gap-2">
          <button
            type="button"
            className="btn btn-secondary btn-sm flex-1"
            disabled={busyKey !== null || items.length === 0}
            onClick={onExport}
          >
            Export all as JSON
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm flex-1"
            onClick={onClose}
          >
            Close
          </button>
        </div>
      </div>
    </Modal>
  );
}
