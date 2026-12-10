"use client";

import { useState } from "react";
import Link from "next/link";
import {
  useAuthStore,
  selectShopId,
  selectShop,
  selectShops,
} from "@/stores/authStore";
import { Section } from "./Section";
import { CreateShopForm } from "./CreateShopForm";
import type { SubInfo } from "./PlanUsageSection";
import { useSubscription } from "@/hooks/useSubscription";
import { isUnlimited } from "@/lib/subscription/pricing";

export function MyShopsSection({ sub: externalSub }: { sub?: SubInfo | null }) {
  const { sub: internalSub } = useSubscription();
  const sub = externalSub !== undefined ? externalSub : internalSub;
  const shopId = useAuthStore(selectShopId);
  const shop = useAuthStore(selectShop);
  const shops = useAuthStore(selectShops);
  const switchShopFn = useAuthStore((s) => s.switchShop);
  const [showForm, setShowForm] = useState(false);
  const ownerShops = shops.filter((s) => s.role === "owner");
  const maxShops = sub?.plan.maxShops ?? 1;
  const atLimit = ownerShops.length >= maxShops;

  const isLoaded = shopId !== null;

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
        <div className="mt-4">
          <CreateShopForm
            onCreated={() => setShowForm(false)}
            onCancel={() => setShowForm(false)}
          />
        </div>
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
