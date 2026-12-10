"use client";

import { useCallback, useState } from "react";
import { reviewRecovery } from "@/lib/sync/queue";
import { useHeldOperations } from "@/hooks/useHeldOperations";
import type { HeldOperation } from "@/lib/sync/recoverySummary";
import { DismissAttemptModal } from "./DismissAttemptModal";
import { HeldOperationsModal } from "./HeldOperationsModal";
import { RecoveryReviewModal } from "./RecoveryReviewModal";
import { useRecoveryActions } from "./useRecoveryActions";

/**
 * Owner-only "Held operations" screen: the list, the review of one operation,
 * and the confirmation before a failed attempt is removed. Opened from the
 * sync badge. The cached role only decides whether the entry point is SHOWN
 * (SyncBadge); every action is verified server-side.
 */
export function HeldOperations({
  shopId,
  onClose,
}: {
  shopId: string;
  onClose: () => void;
}) {
  const items = useHeldOperations(shopId);
  const actions = useRecoveryActions(shopId);
  const [reviewingId, setReviewingId] = useState<string | null>(null);
  const [dismissingId, setDismissingId] = useState<string | null>(null);

  // The review follows the LIVE row (state changes as recovery progresses).
  const reviewing: HeldOperation | null =
    items.find((o) => o.entry.id === reviewingId) ?? null;
  // Nothing is removed until the owner confirms; the dialog follows the live
  // row and closes by itself if the attempt is no longer removable.
  const dismissing: HeldOperation | null =
    items.find((o) => o.entry.id === dismissingId && o.canDismiss) ?? null;

  const loadReview = useCallback(
    () =>
      reviewing
        ? reviewRecovery(shopId, reviewing.entry)
        : Promise.reject(new Error("no operation")),
    // re-review when a different operation (or its state) is opened
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [shopId, reviewingId, reviewing?.state],
  );

  return (
    <>
      <HeldOperationsModal
        items={items}
        busyKey={actions.busyKey}
        onReview={(op) => setReviewingId(op.entry.id)}
        onDismiss={(op) => setDismissingId(op.entry.id)}
        onExport={actions.exportAll}
        onClose={onClose}
      />
      {reviewing && (
        <RecoveryReviewModal
          key={`${reviewing.entry.id}:${reviewing.state}`}
          operation={reviewing}
          busy={actions.busyKey === reviewing.entry.id}
          loadReview={loadReview}
          onApprove={(c) => actions.approve(reviewing, c)}
          onClose={() => setReviewingId(null)}
        />
      )}
      {dismissing && (
        <DismissAttemptModal
          operation={dismissing}
          busy={actions.busyKey !== null}
          onCancel={() => setDismissingId(null)}
          onConfirm={async () => {
            await actions.dismiss(dismissing);
            setDismissingId(null);
          }}
        />
      )}
    </>
  );
}
