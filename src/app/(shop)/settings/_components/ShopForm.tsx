"use client";
import { useState, useTransition } from "react";
import { useMounted } from "@/hooks/useMounted";
import { createClient } from "@/lib/supabase/client";
import { useAuthStore, selectShop, selectShopId } from "@/stores/authStore";
import { shopSchema } from "@/lib/validations/domain";
import { friendlyError } from "@/lib/api/errors";
import type { Shop } from "@/types/app";

export function ShopForm() {
  const supabase = createClient();
  const shop = useAuthStore(selectShop);
  const shopId = useAuthStore(selectShopId);
  const setShop = useAuthStore((s) => s.setShop);
  const [isPending, startTransition] = useTransition();
  const mounted = useMounted();
  const [shopName, setShopName] = useState(shop?.name ?? "");
  const [shopAddress, setShopAddress] = useState(shop?.address ?? "");
  const [shopPhone, setShopPhone] = useState(shop?.phone ?? "");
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
      setShop({ ...shop, ...(data as unknown as Shop) } as Shop);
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
            onChange={(e) => setShopName(e.target.value)}
            maxLength={200}
            required
          />
        </div>
        <div>
          <label className="block text-sm font-medium mb-1.5">Address</label>
          <input
            className="input"
            value={shopAddress}
            onChange={(e) => setShopAddress(e.target.value)}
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
            onChange={(e) => setShopPhone(e.target.value)}
            placeholder="Optional, e.g. +254 799 964 428"
            maxLength={20}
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
