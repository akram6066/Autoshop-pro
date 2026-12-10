"use client";

import { useCallback, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { useAuthStore, selectShops } from "@/stores/authStore";
import { Section } from "../_components/Section";
import { ProfileForm } from "../../profile/_components/ProfileForm";
import { SecurityForm } from "../../profile/_components/SecurityForm";

export default function AccountPage() {
  const supabase = createClient();
  const shops = useAuthStore(selectShops);

  // Shops this user owns (could be multiple)
  const ownedShops = shops.filter((s) => s.role === "owner");

  // ── Delete account ────────────────────────────────────────────────────────
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [isDeletingAccount, setIsDeletingAccount] = useState(false);
  const [deleteMsg, setDeleteMsg] = useState("");

  const handleDeleteAccount = useCallback(async () => {
    setIsDeletingAccount(true);
    setDeleteMsg("");
    try {
      const res = await fetch("/api/account/delete", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirm: true }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? "Failed");
      await supabase.auth.signOut();
      window.location.href = "/login";
    } catch (err: unknown) {
      setDeleteMsg(
        (err as { message?: string })?.message ?? "Failed to delete account",
      );
      setIsDeletingAccount(false);
    }
  }, [supabase]);

  return (
    <>
      {/* Same forms as /profile so both pages behave identically */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mb-6">
        <Section title="Profile">
          <ProfileForm />
        </Section>
        <Section title="Security">
          <SecurityForm />
        </Section>
      </div>

      {/* ── Danger zone — full width ─────────────────────────────────── */}
      <Section title="Danger zone" danger>
        {/* Guide user to per-shop deletion when they own shops */}
        {ownedShops.length > 0 && (
          <div
            className="text-sm mb-4 p-3 rounded-lg"
            style={{
              background: "var(--color-surface-1)",
              border: "1px solid var(--color-border)",
              color: "var(--color-ink-secondary)",
            }}
          >
            Want to remove just one shop?{" "}
            <a
              href="/settings/shop"
              className="font-medium underline"
              style={{ color: "var(--color-brand-600)" }}
            >
              Go to Shop Settings → Danger zone
            </a>{" "}
            to delete a single shop without touching your account or other
            shops.
          </div>
        )}

        <p
          className="text-sm mb-4"
          style={{ color: "var(--color-ink-secondary)" }}
        >
          Permanently deletes your account, profile, and login.
          {ownedShops.length > 0 && (
            <>
              {" "}
              This also permanently deletes{" "}
              <strong style={{ color: "var(--color-danger)" }}>
                all {ownedShops.length} shop
                {ownedShops.length !== 1 ? "s" : ""} you own
              </strong>
              , including all their products, sales, and data.
            </>
          )}{" "}
          This cannot be undone.
        </p>
        <button
          type="button"
          onClick={() => setShowDeleteConfirm(true)}
          className="btn btn-danger"
        >
          Delete account
        </button>
      </Section>

      {/* Delete confirm modal */}
      {showDeleteConfirm && (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center p-4 animate-fade-in"
          style={{
            backgroundColor: "rgba(0,0,0,0.6)",
            backdropFilter: "blur(4px)",
          }}
        >
          <div
            className="rounded-2xl w-full max-w-md overflow-hidden animate-fade-in-up p-6"
            style={{
              background: "var(--color-popup-bg, #ffffff)",
              border: "1px solid var(--color-border)",
              boxShadow:
                "var(--color-popup-shadow, 0 8px 32px rgba(0,0,0,0.18))",
            }}
          >
            <h3
              className="text-xl font-semibold mb-2"
              style={{ color: "var(--color-danger)" }}
            >
              Delete Account
            </h3>

            {/* Shops that will be wiped */}
            {ownedShops.length > 0 && (
              <div
                className="mb-4 p-3 rounded-lg text-sm"
                style={{
                  background: "#fef2f2",
                  border: "1px solid #fecaca",
                  color: "#991b1b",
                }}
              >
                <p className="font-semibold mb-1">
                  The following shop{ownedShops.length !== 1 ? "s" : ""} will
                  also be permanently deleted:
                </p>
                <ul
                  style={{
                    listStyle: "none",
                    padding: 0,
                    margin: 0,
                    display: "flex",
                    flexDirection: "column",
                    gap: 2,
                  }}
                >
                  {ownedShops.map((s) => (
                    <li key={s.id} className="font-medium">
                      · {s.name}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <p
              className="text-sm mb-6"
              style={{ color: "var(--color-ink-secondary)" }}
            >
              {ownedShops.length > 0
                ? "Your account, all shops listed above, and every piece of data inside them will be gone forever."
                : "This will permanently delete your account and all your data."}{" "}
              Are you absolutely sure?
            </p>
            {deleteMsg && (
              <p
                className="text-sm mb-4 p-3 rounded"
                style={{
                  backgroundColor: "var(--color-danger-light)",
                  color: "var(--color-danger-dark)",
                }}
              >
                {deleteMsg}
              </p>
            )}
            <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-3">
              <button
                type="button"
                className="btn btn-secondary w-full sm:w-auto"
                onClick={() => {
                  setShowDeleteConfirm(false);
                  setDeleteMsg("");
                }}
                disabled={isDeletingAccount}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-danger w-full sm:w-auto"
                onClick={handleDeleteAccount}
                disabled={isDeletingAccount}
              >
                {isDeletingAccount ? "Deleting…" : "Yes, delete account"}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
