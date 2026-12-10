"use client";

import { useEffect, useState } from "react";
import { Modal } from "@/components/ui/Modal";
import type { RecoveryConfirmation, RecoveryReview } from "@/lib/sync/queue";
import {
  HELD_STATE_LABEL,
  summarizeOperation,
  type HeldOperation,
} from "@/lib/sync/recoverySummary";
import { COMMAND_LABELS } from "./FailedSyncPanel";
import type { ApproveOutcome } from "./useRecoveryActions";

const KIND_LABEL: Record<string, string> = {
  products: "product",
  variants: "product size",
  customers: "customer",
  sales: "sale",
  saleItems: "sale item",
};

/**
 * Review and approve ONE held operation. Presentational: the review is
 * loaded by `loadReview`, the approval is `onApprove`; both are re-authorized
 * in lib/sync (server-verified owner) and again by /api/sync, so nothing here
 * grants anything. Approval needs an explicit attribution confirmation, and,
 * after a refused attempt, a confirmation that the cause was fixed.
 */
export function RecoveryReviewModal({
  operation,
  busy,
  loadReview,
  onApprove,
  onClose,
}: {
  operation: HeldOperation;
  busy: boolean;
  loadReview: () => Promise<RecoveryReview>;
  onApprove: (confirmation: RecoveryConfirmation) => Promise<ApproveOutcome>;
  onClose: () => void;
}) {
  const { entry, state } = operation;
  const [review, setReview] = useState<RecoveryReview | null>(null);
  const [reviewFailed, setReviewFailed] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [causeFixed, setCauseFixed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    loadReview()
      .then((r) => !cancelled && setReview(r))
      .catch(() => !cancelled && setReviewFailed(true));
    return () => {
      cancelled = true;
    };
  }, [loadReview]);

  const needsCauseFixed = state === "blocked";
  const dependenciesMet =
    review !== null &&
    review.recoverable &&
    review.remoteChecked &&
    review.unmetQueue.length === 0 &&
    review.missingRemote.length === 0;
  const canApprove =
    operation.canApprove &&
    dependenciesMet &&
    acknowledged &&
    (!needsCauseFixed || causeFixed) &&
    !busy;

  const submit = async () => {
    if (!canApprove) return;
    const outcome = await onApprove({
      acknowledgedAttribution: acknowledged,
      ...(needsCauseFixed ? { causeFixed } : {}),
    });
    if (outcome.ok) onClose();
  };

  return (
    <Modal isOpen onClose={onClose} title="Review held operation">
      <div className="space-y-4 text-sm">
        <div>
          <p className="font-semibold">
            {COMMAND_LABELS[entry.command] ?? entry.command}
          </p>
          <p style={{ color: "var(--color-ink-secondary)" }}>
            {summarizeOperation(entry)}
          </p>
          <p className="text-xs" style={{ color: "var(--color-ink-tertiary)" }}>
            Queued {new Date(entry.created_at).toLocaleString()} ·{" "}
            {HELD_STATE_LABEL[state]}
          </p>
        </div>

        <p
          className="rounded-lg p-3"
          style={{ background: "var(--color-surface-1)" }}
        >
          Originally recorded by:{" "}
          <strong>
            {entry.legacy_actor_id
              ? `${entry.legacy_actor_id.slice(0, 8)}… (not verified)`
              : "unknown"}
          </strong>
          . If you approve, it will be recorded under <strong>your name</strong>
          , as the owner who reviewed it. The original staff member is not
          credited.
        </p>

        {state === "blocked" && entry.recovery?.error && (
          <p role="alert" style={{ color: "var(--color-danger)" }}>
            The last attempt was refused: {entry.recovery.error}
          </p>
        )}

        {operation.terminal && (
          <p role="alert" style={{ color: "var(--color-danger)" }}>
            {entry.recovery?.error ??
              (state === "mismatch"
                ? "The server already has a different operation under this id."
                : "The server already has this operation from a different user or shop.")}{" "}
            This cannot be repeated.
          </p>
        )}

        {/* ── dependencies ── */}
        {!review && !reviewFailed && <p>Checking what this depends on…</p>}
        {reviewFailed && (
          <p role="alert" style={{ color: "var(--color-danger)" }}>
            Could not review this operation.
          </p>
        )}
        {review && !review.recoverable && (
          <p role="alert" style={{ color: "var(--color-danger)" }}>
            {review.reason ?? "This operation cannot be recovered."}
          </p>
        )}
        {review && !review.remoteChecked && (
          <p role="alert" style={{ color: "var(--color-warning)" }}>
            The server could not be checked. Connect to the internet to approve.
          </p>
        )}
        {review && review.unmetQueue.length > 0 && (
          <div role="alert" style={{ color: "var(--color-warning)" }}>
            <p className="font-semibold">Waiting for other work first:</p>
            <ul className="list-disc pl-5">
              {review.unmetQueue.map((u) => (
                <li key={`${u.kind}:${u.id}:${u.waitingOn.entryId}`}>
                  {COMMAND_LABELS[u.waitingOn.command] ?? u.waitingOn.command}{" "}
                  creating a {KIND_LABEL[u.kind] ?? u.kind} (
                  {u.waitingOn.status}). It must be applied before this one.
                </li>
              ))}
            </ul>
          </div>
        )}
        {review && review.missingRemote.length > 0 && (
          <div role="alert" style={{ color: "var(--color-warning)" }}>
            <p className="font-semibold">Not found on the server:</p>
            <ul className="list-disc pl-5">
              {review.missingRemote.map((m) => (
                <li key={`${m.kind}:${m.id}`}>
                  a {KIND_LABEL[m.kind] ?? m.kind} this operation needs
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* ── explicit confirmations ── */}
        {operation.canApprove && (
          <div className="space-y-2">
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                checked={acknowledged}
                onChange={(e) => setAcknowledged(e.target.checked)}
              />
              <span>
                I reviewed this operation and understand it will be recorded
                under my name, because its original creator is unknown.
              </span>
            </label>
            {needsCauseFixed && (
              <label className="flex items-start gap-2">
                <input
                  type="checkbox"
                  checked={causeFixed}
                  onChange={(e) => setCauseFixed(e.target.checked)}
                />
                <span>
                  I have fixed the cause of the previous refusal (for example
                  restocked or created the missing record).
                </span>
              </label>
            )}
          </div>
        )}

        <div className="flex gap-2">
          <button
            type="button"
            className="btn btn-secondary btn-sm flex-1"
            onClick={onClose}
          >
            Close
          </button>
          {operation.canApprove && (
            <button
              type="button"
              className="btn btn-primary btn-sm flex-1"
              disabled={!canApprove}
              onClick={submit}
            >
              {busy ? "Approving…" : "Approve recovery"}
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}
