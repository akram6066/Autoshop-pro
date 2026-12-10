"use client";
import { useState, useTransition } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { useMounted } from "@/hooks/useMounted";
import { createClient } from "@/lib/supabase/client";
import {
  useAuthStore,
  selectUser,
  selectShops,
  selectShopId,
} from "@/stores/authStore";
import { useSubscription } from "@/hooks/useSubscription";
import { isUnlimited } from "@/lib/subscription/pricing";
import { shopSchema } from "@/lib/validations/domain";
import { friendlyError } from "@/lib/api/errors";
import type { Shop, ShopWithRole } from "@/types/app";

/**
 * A blank "create another shop" form: name, address and an optional phone number.
 *
 * Creating goes through the create_additional_shop RPC (direct inserts on shops are revoked for
 * signed-in users). The phone is saved with set_shop_phone right after, the same way the setup
 * wizard does it, so a phone problem never blocks the shop from being created.
 */
export function CreateShopForm({
  onCreated,
  onCancel,
}: {
  /** Called once the shop exists and is the active shop. */
  onCreated?: (shop: ShopWithRole) => void;
  onCancel?: () => void;
}) {
  const user = useAuthStore(selectUser);
  const shops = useAuthStore(selectShops);
  const shopId = useAuthStore(selectShopId);
  const setShops = useAuthStore((s) => s.setShops);
  const switchShop = useAuthStore((s) => s.switchShop);
  const { sub } = useSubscription();
  const mounted = useMounted();
  const [isPending, startTransition] = useTransition();
  const [name, setName] = useState("");
  const [address, setAddress] = useState("");
  const [phone, setPhone] = useState("");
  const [error, setError] = useState("");

  const ownedCount = shops.filter((s) => s.role === "owner").length;
  // Only refuse once the plan is known; the database enforces the limit regardless, so an unknown
  // plan (still loading, or failed to load) must not block a paying owner.
  const maxShops = sub?.plan.maxShops ?? 1;
  const atLimit = shopId !== null && sub !== null && ownedCount >= maxShops;
  const limitText = `Your plan allows up to ${maxShops} shop${maxShops !== 1 ? "s" : ""}. Upgrade to add more.`;

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!user) return;
    setError("");

    if (atLimit) {
      setError(limitText);
      return;
    }

    const parsed = shopSchema.safeParse({ name, address, phone });
    if (!parsed.success) {
      setError(parsed.error.issues[0].message);
      return;
    }

    startTransition(async () => {
      const supabase = createClient();
      const { data, error: rpcError } = await supabase.rpc(
        "create_additional_shop",
        { p_name: parsed.data.name, p_address: parsed.data.address ?? null },
      );

      if (rpcError) {
        if (rpcError.message?.includes("shop_limit_reached")) {
          setError(limitText);
        } else if (rpcError.code === "23505") {
          setError("A shop with that name already exists.");
        } else {
          setError(
            friendlyError(
              rpcError,
              "Could not create the shop. Please try again.",
            ),
          );
        }
        return;
      }

      let created: ShopWithRole = {
        ...(data as unknown as Shop),
        role: "owner",
      };

      if (parsed.data.phone) {
        const { error: phoneError } = await supabase.rpc("set_shop_phone", {
          p_shop_id: created.id,
          p_phone: parsed.data.phone,
        });
        if (phoneError) {
          // The shop exists; don't lose it over an optional field.
          toast.error(
            "Your shop was created, but the phone number could not be saved. Add it in Settings.",
          );
        } else {
          created = { ...created, phone: parsed.data.phone };
        }
      }

      setShops([...shops, created]);
      await switchShop(created);
      setName("");
      setAddress("");
      setPhone("");
      onCreated?.(created);
    });
  }

  if (atLimit) {
    return (
      <div
        className="flex items-center justify-between gap-4 rounded-lg p-4"
        style={{
          background: "var(--color-surface-2)",
          border: "1px solid var(--color-border)",
        }}
      >
        <div>
          <p
            className="text-sm font-medium"
            style={{ color: "var(--color-ink-primary)" }}
          >
            Shop limit reached
          </p>
          <p
            className="mt-0.5 text-xs"
            style={{ color: "var(--color-ink-tertiary)" }}
          >
            Your plan allows {isUnlimited(maxShops) ? "unlimited" : maxShops}{" "}
            shop
            {maxShops !== 1 ? "s" : ""}. Upgrade to add more.
          </p>
        </div>
        <Link
          href="/billing?plan=pro"
          className="btn btn-primary btn-sm"
          style={{ whiteSpace: "nowrap" }}
        >
          Upgrade
        </Link>
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <div>
        <label className="mb-1.5 block text-sm font-medium">Shop name</label>
        <input
          className="input"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="e.g. Main Branch"
          maxLength={200}
          required
          autoFocus
        />
      </div>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div>
          <label className="mb-1.5 block text-sm font-medium">Address</label>
          <input
            className="input"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder="Optional"
            maxLength={500}
          />
        </div>
        <div>
          <label className="mb-1.5 block text-sm font-medium">
            Phone number
          </label>
          <input
            className="input"
            type="tel"
            inputMode="tel"
            autoComplete="tel"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            placeholder="Optional, e.g. +254 799 964 428"
            maxLength={30}
          />
        </div>
      </div>

      {error && (
        <p className="text-sm" style={{ color: "var(--color-danger)" }}>
          {error}
        </p>
      )}

      <div className="flex items-center gap-2">
        <button
          type="submit"
          className="btn btn-primary btn-sm"
          disabled={!mounted || isPending || !user}
        >
          {isPending ? "Creating…" : "Create shop"}
        </button>
        {onCancel && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={onCancel}
          >
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}
