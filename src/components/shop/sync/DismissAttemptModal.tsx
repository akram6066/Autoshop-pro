"use client";

import { Modal } from "@/components/ui/Modal";
import {
  summarizeOperation,
  type HeldOperation,
} from "@/lib/sync/recoverySummary";
import { COMMAND_LABELS } from "./FailedSyncPanel";

/**
 * Confirmation before removing a FAILED recovery attempt from the queue.
 * Presentational: the removal itself (dismissFailedRecovery) is re-authorized
 * in lib/sync and only ever deletes the attempt, never the original held
 * operation or its data.
 */
export function DismissAttemptModal({
  operation,
  busy,
  onCancel,
  onConfirm,
}: {
  operation: HeldOperation;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { entry, terminal } = operation;
  return (
    <Modal isOpen onClose={onCancel} title="Remove failed recovery attempt?">
      <div className="space-y-4 text-sm">
        <p>
          <strong>{COMMAND_LABELS[entry.command] ?? entry.command}</strong>
          {" · "}
          {summarizeOperation(entry)}
        </p>
        <p>
          This removes <strong>only the failed attempt</strong> from this
          device&apos;s queue. The original held operation{" "}
          <strong>stays on this device, unchanged</strong>, together with the
          reason it failed, and you can still export it.
        </p>
        <p style={{ color: "var(--color-ink-secondary)" }}>
          {terminal
            ? "The server already has this operation from a different user or shop, so it cannot be recovered again."
            : "You can approve a new recovery of the original afterwards, after confirming the cause was fixed."}
        </p>
        <div className="flex gap-2">
          <button
            type="button"
            className="btn btn-secondary btn-sm flex-1"
            disabled={busy}
            onClick={onCancel}
          >
            Keep it
          </button>
          <button
            type="button"
            className="btn btn-danger btn-sm flex-1"
            disabled={busy}
            onClick={onConfirm}
          >
            {busy ? "Removing…" : "Remove attempt"}
          </button>
        </div>
      </div>
    </Modal>
  );
}
