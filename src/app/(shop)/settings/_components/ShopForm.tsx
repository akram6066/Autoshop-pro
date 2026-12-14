"use client";
import { useState, useTransition } from "react";
import { useMounted } from "@/hooks/useMounted";
import { createClient } from "@/lib/supabase/client";
import {
  useAuthStore,
  selectShop,
  selectShopId,
  selectShops,
} from "@/stores/authStore";
import { seedShop } from "@/lib/db/instance";
import { shopSchema } from "@/lib/validations/domain";
import { friendlyError } from "@/lib/api/errors";
import type { Shop } from "@/types/app";

interface ShopDraft {
  shopId: string | null;
  name?: string;
  address?: string;
  phone?: string;
}

export function ShopForm() {
  const supabase = createClient();
  const shop = useAuthStore(selectShop);
  const shopId = useAuthStore(selectShopId);
  const shops = useAuthStore(selectShops);
  const setShop = useAuthStore((s) => s.setShop);
  const setShops = useAuthStore((s) => s.setShops);
  const [isPending, startTransition] = useTransition();
  const mounted = useMounted();
  // Keep user edits scoped to the active shop; until a field is edited, show
  // live store values so hydration or switching shops populates the form.
  const [draft, setDraft] = useState<ShopDraft>({ shopId: shop?.id ?? null });
  const activeDraft: ShopDraft =
    draft.shopId === (shop?.id ?? null) ? draft : { shopId: shop?.id ?? null };
  const shopName = activeDraft.name ?? shop?.name ?? "";
  const shopAddress = activeDraft.address ?? shop?.address ?? "";
  const shopPhone = activeDraft.phone ?? shop?.phone ?? "";
  const [msg, setMsg] = useState("");

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!shopId) return;
    setMsg("");

    const parsed = shopSchema.safeParse({
      name: shopName,
      address: shopAddress,
      phone: shopPhone,
    });
    if (!parsed.success) {
      setMsg(parsed.error.issues[0].message);
      return;
    }

    startTransition(async () => {
      // Clients cannot write `shops` directly; this owner-only function saves all three fields.
      const { data, error } = await supabase.rpc("update_shop_details", {
        p_shop_id: shopId,
        p_name: parsed.data.name,
        p_address: parsed.data.address ?? null,
        p_phone: parsed.data.phone ?? null,
      });
      if (error) {
        setMsg(friendlyError(error));
        return;
      }
      // Keep fields the function does not return (plan, purchasing switch...) from the cached shop.
      const updatedShop = { ...shop, ...(data as unknown as Shop) } as Shop;
      setShop(updatedShop);
      setShops(
        shops.map((s) =>
          s.id === updatedShop.id ? { ...s, ...updatedShop } : s,
        ),
      );
      seedShop(updatedShop).catch(() => {});
      setDraft({ shopId: updatedShop.id });
      setMsg("Saved!");
      setTimeout(() => setMsg(""), 2000);
    });
  }

  return (
    <form onSubmit={handleSubmit}>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 mb-4">
        <div>
          <label className="block text-sm font-medium mb-1.5">Shop name</label>
          <input
            className="input"
            value={shopName}
            onChange={(e) => setDraft({ ...activeDraft, name: e.target.value })}
            maxLength={200}
            required
          />
        </div>
        <div>
          <label className="block text-sm font-medium mb-1.5">Address</label>
          <input
            className="input"
            value={shopAddress}
            onChange={(e) =>
              setDraft({ ...activeDraft, address: e.target.value })
            }
            placeholder="Optional"
            maxLength={500}
          />
        </div>
        <div>
          <label className="block text-sm font-medium mb-1.5">
            Phone number
          </label>
          <input
            className="input"
            type="tel"
            inputMode="tel"
            autoComplete="tel"
            value={shopPhone}
            onChange={(e) =>
              setDraft({ ...activeDraft, phone: e.target.value })
            }
            placeholder="Optional, e.g. +254 799 964 428"
            maxLength={30}
          />
        </div>
      </div>
      <div className="flex items-center gap-3">
        <button
          type="submit"
          className="btn btn-primary btn-sm"
          disabled={!mounted || isPending}
        >
          {isPending ? "Saving…" : "Save changes"}
        </button>
        {msg && (
          <span
            className="text-sm"
            style={{
              color:
                msg === "Saved!"
                  ? "var(--color-success)"
                  : "var(--color-danger)",
            }}
          >
            {msg}
          </span>
        )}
      </div>
    </form>
  );
}
