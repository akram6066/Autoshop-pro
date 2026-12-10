"use client";

import { useState, useTransition, useEffect } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { createClient } from "@/lib/supabase/client";
import {
  useAuthStore,
  selectShopId,
  selectShop,
  selectShops,
  selectUser,
} from "@/stores/authStore";
import type { Shop, ShopWithRole } from "@/types/app";
import { Section } from "./Section";
import type { SubInfo } from "./PlanUsageSection";
import { useSubscription } from "@/hooks/useSubscription";
import { friendlyError } from "@/lib/api/errors";
import { isUnlimited } from "@/lib/subscription/pricing";

export function MyShopsSection({ sub: externalSub }: { sub?: SubInfo | null }) {
  const { sub: internalSub } = useSubscription();
  const sub = externalSub !== undefined ? externalSub : internalSub;
  const shopId = useAuthStore(selectShopId);
  const shop = useAuthStore(selectShop);
  const shops = useAuthStore(selectShops);
  const user = useAuthStore(selectUser);
  const switchShopFn = useAuthStore((s) => s.switchShop);
  const setShops = useAuthStore((s) => s.setShops);
  const [showForm, setShowForm] = useState(false);
  const [name, setName] = useState("");
  const [address, setAddress] = useState("");
  const [isPending, startTransition] = useTransition();
  const [formError, setFormError] = useState("");

  const ownerShops = shops.filter((s) => s.role === "owner");
  const maxShops = sub?.plan.maxShops ?? 1;
  const atLimit = ownerShops.length >= maxShops;

  const searchParams = useSearchParams();
  useEffect(() => {
    if (searchParams.get("new") === "1" && !atLimit) {
      setTimeout(() => setShowForm(true), 0);
    }
  }, [searchParams, atLimit]);

  const isLoaded = shopId !== null;

  function resetForm() {
    setName("");
    setAddress("");
    setFormError("");
    setShowForm(false);
  }

  function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    if (!user || !name.trim()) return;

    // Client-side limit check before hitting DB
    if (atLimit) {
      setFormError(
        `Your plan allows up to ${maxShops} shop${maxShops !== 1 ? "s" : ""}. Upgrade to add more.`,
      );
      return;
    }

    setFormError("");
    startTransition(async () => {
      const supabase = createClient();
      const { data: newShop, error } = await supabase.rpc(
        "create_additional_shop",
        { p_name: name.trim(), p_address: address.trim() || null },
      );

      if (error) {
        if (error.message?.includes("shop_limit_reached")) {
          setFormError(
            `Your plan allows up to ${maxShops} shop${maxShops !== 1 ? "s" : ""}. Upgrade to add more.`,
          );
        } else if (error.code === "23505") {
          setFormError("A shop with that name already exists.");
        } else {
          setFormError(
            friendlyError(error, "Could not add the shop. Please try again."),
          );
        }
        return;
      }

      const created: ShopWithRole = {
        ...(newShop as unknown as Shop),
        role: "owner",
      };
      setShops([...shops, created]);
      await switchShopFn(created);
      resetForm();
    });
  }

  return (
    <Section title="My Shops">
      {!isLoaded ? (
        <div className="space-y-2">
          {[0, 1].map((i) => (
            <div
              key={i}
              className="h-12 rounded-lg animate-pulse-soft"
              style={{ background: "var(--color-skeleton-subtle)" }}
            />
          ))}
        </div>
      ) : (
        <div>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-x-8">
            {ownerShops.map((s) => (
              <div
                key={s.id}
                className="flex items-center justify-between py-3"
                style={{ borderBottom: "1px solid var(--color-border-subtle)" }}
              >
                <div>
                  <p
                    className="text-sm font-medium"
                    style={{ color: "var(--color-ink-primary)" }}
                  >
                    {s.name}
                  </p>
                  {s.address && (
                    <p
                      className="text-xs mt-0.5"
                      style={{ color: "var(--color-ink-tertiary)" }}
                    >
                      {s.address}
                    </p>
                  )}
                </div>
                {s.id === shop?.id ? (
                  <span className="badge badge-info">Active</span>
                ) : (
                  <button
                    className="btn btn-secondary btn-sm"
                    onClick={() => switchShopFn(s)}
                  >
                    Switch
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Add shop */}
      {showForm ? (
        <form onSubmit={handleCreate} className="mt-4 space-y-3">
          <div>
            <label className="block text-sm font-medium mb-1.5">
              Shop name
            </label>
            <input
              className="input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Main Branch"
              required
            />
          </div>
          <div>
            <label className="block text-sm font-medium mb-1.5">Address</label>
            <input
              className="input"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              placeholder="Optional"
            />
          </div>
          {formError && (
            <p className="text-sm" style={{ color: "var(--color-danger)" }}>
              {formError}
            </p>
          )}
          <div className="flex items-center gap-2">
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={isPending}
            >
              {isPending ? "Creating…" : "Create"}
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={resetForm}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : atLimit ? (
        /* Limit reached — show upgrade prompt */
        <div
          className="mt-4 flex items-center justify-between gap-4 p-3 rounded-lg"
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
              className="text-xs mt-0.5"
              style={{ color: "var(--color-ink-tertiary)" }}
            >
              Your plan allows {maxShops} shop{maxShops !== 1 ? "s" : ""}.
              Upgrade to add more.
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
      ) : (
        <div className="mt-4">
          <button
            className="btn btn-secondary btn-sm"
            onClick={() => setShowForm(true)}
          >
            + Add new shop
          </button>
          {sub && (
            <p
              className="text-xs mt-1.5"
              style={{ color: "var(--color-ink-ghost)" }}
            >
              {ownerShops.length} of{" "}
              {isUnlimited(maxShops) ? "unlimited" : maxShops} shops used
            </p>
          )}
        </div>
      )}
    </Section>
  );
}
