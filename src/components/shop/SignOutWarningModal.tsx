"use client";

import { Modal } from "@/components/ui/Modal";

/** Shown before signing out while unsynced operations remain on the device. */
export function SignOutWarningModal({
  warning,
  onStay,
  onSignOut,
}: {
  warning: string;
  onStay: () => void;
  onSignOut: () => void;
}) {
  return (
    <Modal isOpen onClose={onStay} title="Unsynced work on this device">
      <div className="space-y-4">
        <p className="text-sm" style={{ color: "var(--color-ink-secondary)" }}>
          {warning}
        </p>
        <div className="flex gap-2">
          <button
            type="button"
            className="btn btn-secondary btn-sm flex-1"
            onClick={onStay}
          >
            Stay signed in
          </button>
          <button
            type="button"
            className="btn btn-danger btn-sm flex-1"
            onClick={onSignOut}
          >
            Sign out anyway
          </button>
        </div>
      </div>
    </Modal>
  );
}
