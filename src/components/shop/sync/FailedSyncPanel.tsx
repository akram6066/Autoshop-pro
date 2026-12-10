"use client";

import { Modal } from "@/components/ui/Modal";
import type { SyncCommandType } from "@/types/app";
import type { FailedSyncItem } from "@/hooks/useSyncQueue";
import type { DiscardRequest } from "./useSyncBadgeActions";
import { summarizeFailedMovement } from "@/lib/sync/failedMovementInfo";

export const COMMAND_LABELS: Record<SyncCommandType, string> = {
  RECORD_SALE: "POS Sale",
  RECORD_CUSTOMER_PAYMENT: "Customer Payment",
  PROCESS_CUSTOMER_RETURN: "Customer Return",
  RECORD_STOCK_MOVEMENT: "Stock Adjustment",
  RECORD_INVENTORY_MOVEMENT: "Inventory Movement",
  MANAGE_PRODUCT: "Product Update",
  MANAGE_CUSTOMER: "Customer Update",
  CREATE_VARIANTS: "Create Variants",
  TRANSFER_STOCK: "Stock Transfer",
  TRANSFER_LOCATION: "Location Transfer",
  LEGACY_INSERT: "Record Insert",
  LEGACY_UPDATE: "Record Update",
  LEGACY_DELETE: "Record Delete",
};

/**
 * Popover listing failed operations. Presentational: what is shown depends on
 * the cached role; the actions themselves are server-verified in lib/sync.
 */
export function FailedSyncPanel({
  failed,
  failedItems,
  isOwner,
  busyId,
  onRetryAll,
  onRetryOne,
  onRequestDiscard,
}: {
  failed: number;
  failedItems: FailedSyncItem[];
  isOwner: boolean;
  busyId: string | null;
  onRetryAll: () => void;
  onRetryOne: (id: string) => void;
  onRequestDiscard: (request: DiscardRequest) => void;
}) {
  const ownFailedCount = failedItems.filter((i) => i.isOwn).length;
  const unresolvedStock = failedItems.filter((i) => i.movement).length;
  return (
    <div
      role="dialog"
      aria-label="Failed sync operations"
      className="absolute right-0 mt-3 w-80 sm:w-96 rounded-xl z-50 overflow-hidden"
      style={{
        background: "var(--color-popup-bg, #ffffff)",
        border: "1px solid var(--color-border)",
        boxShadow: "var(--color-popup-shadow, 0 8px 32px rgba(0,0,0,0.18))",
      }}
    >
      <div
        className="px-4 py-3 border-b border-[var(--color-border-subtle)] flex items-center justify-between gap-2"
        style={{ background: "var(--color-popup-header, #f8f9fc)" }}
      >
        <div>
          <p className="text-xs font-bold uppercase tracking-wider text-[var(--color-danger)]">
            Sync Attention Needed ({failed})
          </p>
          <p className="text-[11px] text-[var(--color-ink-secondary)] mt-0.5">
            {isOwner
              ? "Only shop owners can discard. Discarding reverses local stock changes once."
              : "You can retry your own operations. Ask a shop owner to discard."}
          </p>
          {unresolvedStock > 0 && (
            <p
              className="text-[11px] font-semibold text-[var(--color-warning,#b45309)] mt-0.5"
              data-testid="unresolved-stock-summary"
            >
              {unresolvedStock} stock change{unresolvedStock === 1 ? "" : "s"}{" "}
              not confirmed by the server.
            </p>
          )}
        </div>
        {failed > 1 && (
          <div className="flex items-center gap-1.5 flex-shrink-0">
            {ownFailedCount > 0 && (
              <button
                type="button"
                disabled={busyId !== null}
                onClick={onRetryAll}
                className="px-2 py-1 rounded-md text-[11px] font-semibold bg-[var(--color-surface-2)] hover:bg-[var(--color-surface-3)] text-[var(--color-ink-primary)] transition-colors disabled:opacity-50"
              >
                Retry All
              </button>
            )}
            {isOwner && (
              <button
                type="button"
                disabled={busyId !== null}
                onClick={() => onRequestDiscard({ kind: "all" })}
                className="px-2 py-1 rounded-md text-[11px] font-semibold text-[var(--color-danger)] hover:bg-red-500/10 transition-colors disabled:opacity-50"
              >
                Discard All
              </button>
            )}
          </div>
        )}
      </div>

      <div className="max-h-72 overflow-y-auto divide-y divide-[var(--color-border-subtle)]">
        {failedItems.map((item) => {
          const label = COMMAND_LABELS[item.command] ?? item.command;
          const isBusy = busyId === item.id || busyId === "all";
          return (
            <div key={item.id} className="px-4 py-3 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-[var(--color-ink-primary)]">
                  {label}
                </span>
                <span className="text-[10px] font-mono text-[var(--color-ink-muted)]">
                  {new Date(item.created_at).toLocaleTimeString([], {
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                </span>
              </div>

              {item.movement && (
                <div
                  data-testid="failed-movement-detail"
                  className="space-y-0.5"
                >
                  <p className="text-xs font-semibold text-[var(--color-ink-primary)] break-words">
                    {summarizeFailedMovement(item.movement)}
                  </p>
                  {item.movement.outcomeUnknown && (
                    <p
                      data-testid="outcome-unknown"
                      className="text-[11px] font-semibold text-[var(--color-warning,#b45309)] leading-snug"
                    >
                      Outcome unknown: the server may already have recorded
                      this. Retry first &mdash; retrying is safe and cannot
                      record it twice.
                    </p>
                  )}
                  {item.movement.stillCounted && (
                    <p className="text-[11px] text-[var(--color-ink-secondary)] leading-snug">
                      This device still counts this change, so stock here may
                      differ from the server until you retry or discard it.
                    </p>
                  )}
                </div>
              )}

              <p className="text-xs text-[var(--color-danger)] break-words leading-snug">
                {item.error || "Sync rejected by server."}
              </p>

              <div className="flex items-center justify-end gap-2 pt-1">
                {!item.isOwn && (
                  <span className="mr-auto text-[10px] text-[var(--color-ink-muted)]">
                    Created by another team member
                  </span>
                )}
                {item.isOwn && (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => onRetryOne(item.id)}
                    className="px-2.5 py-1 rounded-lg text-xs font-semibold bg-[var(--color-surface-2)] hover:bg-[var(--color-surface-3)] text-[var(--color-ink-primary)] transition-colors disabled:opacity-50"
                  >
                    Retry
                  </button>
                )}
                {isOwner && (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() =>
                      onRequestDiscard({ kind: "one", id: item.id })
                    }
                    className="px-2.5 py-1 rounded-lg text-xs font-semibold border border-red-500/30 text-[var(--color-danger)] hover:bg-red-500/10 transition-colors disabled:opacity-50"
                  >
                    {item.movement?.outcomeUnknown
                      ? "Check server & discard"
                      : "Discard"}
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Confirmation required before any permanent discard. */
export function DiscardConfirmModal({
  request,
  failed,
  busy,
  checksServer = false,
  onCancel,
  onConfirm,
}: {
  request: DiscardRequest;
  failed: number;
  busy: boolean;
  /** Some of what is being discarded has an unknown outcome: the server is asked again first. */
  checksServer?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Modal
      isOpen
      onClose={onCancel}
      title={
        request.kind === "all"
          ? "Discard all failed operations?"
          : "Discard this failed operation?"
      }
    >
      <div className="space-y-4">
        <p className="text-sm text-[var(--color-ink-secondary)]">
          {request.kind === "all"
            ? `This permanently removes ${failed} failed operation${failed === 1 ? "" : "s"} from this device. They will never reach the server, and any sales among them will not be recorded.`
            : "This permanently removes the operation from this device. It will never reach the server, and if it is a sale it will not be recorded."}{" "}
          Local stock changes are reversed once. This cannot be undone.
        </p>
        {checksServer && (
          <p
            data-testid="discard-checks-server"
            className="text-sm text-[var(--color-ink-secondary)]"
          >
            For stock changes whose outcome is unknown, the server is asked
            again first: if it has recorded the change it is kept (nothing is
            reversed), and if it does not give a definite answer the change is
            not discarded.
          </p>
        )}
        <div className="flex gap-2">
          <button
            type="button"
            className="btn btn-secondary btn-sm flex-1"
            onClick={onCancel}
          >
            Keep
          </button>
          <button
            type="button"
            className="btn btn-danger btn-sm flex-1"
            disabled={busy}
            onClick={onConfirm}
          >
            Yes, discard permanently
          </button>
        </div>
      </div>
    </Modal>
  );
}
