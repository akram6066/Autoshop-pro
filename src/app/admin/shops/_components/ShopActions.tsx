"use client";

import { useTransition, useState } from "react";
import { updateShop, deleteShop } from "../_actions";
import { EditShopModal } from "./EditShopModal";
import { DeleteShopModal } from "./DeleteShopModal";

type Modal = "edit" | "delete" | null;

interface Props {
  shopId: string;
  shopName: string;
  shopAddress: string;
}

export function ShopActions({ shopId, shopName, shopAddress }: Props) {
  const [modal, setModal] = useState<Modal>(null);
  const [name, setName] = useState(shopName);
  const [address, setAddress] = useState(shopAddress);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function openEdit() {
    setName(shopName);
    setAddress(shopAddress);
    setError(null);
    setModal("edit");
  }

  function handleSave() {
    if (!name.trim()) return;
    setError(null);
    startTransition(async () => {
      try {
        const res = await updateShop(shopId, name, address);
        if (res.ok) {
          setModal(null);
        } else {
          setError(res.message);
        }
      } catch {
        setError("Request failed. Reload the page and try again.");
      }
    });
  }

  function handleDelete() {
    setError(null);
    startTransition(async () => {
      try {
        const res = await deleteShop(shopId);
        if (res.ok) {
          setModal(null);
        } else {
          setError(res.message);
        }
      } catch {
        setError("Request failed. Reload the page and try again.");
      }
    });
  }

  return (
    <>
      {/* Row action buttons */}
      <div style={{ display: "flex", gap: 6 }}>
        <button className="btn btn-sm btn-secondary" onClick={openEdit}>
          <svg width="13" height="13" fill="none" viewBox="0 0 24 24">
            <path
              d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          Edit
        </button>
        <button
          className="btn btn-sm"
          onClick={() => setModal("delete")}
          disabled={pending}
          style={{
            background: "#fee2e2",
            color: "#dc2626",
            borderColor: "#fca5a5",
          }}
        >
          <svg width="13" height="13" fill="none" viewBox="0 0 24 24">
            <path
              d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          Delete
        </button>
      </div>

      {modal === "edit" && (
        <EditShopModal
          shopName={shopName}
          name={name}
          address={address}
          pending={pending}
          error={error}
          onNameChange={setName}
          onAddressChange={setAddress}
          onSave={handleSave}
          onClose={() => {
            if (pending) return;
            setError(null);
            setModal(null);
          }}
        />
      )}

      {modal === "delete" && (
        <DeleteShopModal
          shopName={shopName}
          pending={pending}
          error={error}
          onDelete={handleDelete}
          onClose={() => {
            if (pending) return;
            setError(null);
            setModal(null);
          }}
        />
      )}
    </>
  );
}
