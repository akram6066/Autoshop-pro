"use client";
import { useRouter } from "next/navigation";
import { CreateShopForm } from "../../_components/CreateShopForm";

/** The blank create-shop form shown at /settings/shop?new=1. After creating, go to the new shop. */
export function NewShopPanel() {
  const router = useRouter();
  return (
    <div className="max-w-xl">
      <p
        className="mb-5 text-sm"
        style={{ color: "var(--color-ink-tertiary)" }}
      >
        Add another shop to your account. You can switch between your shops at
        any time from the top bar.
      </p>
      <CreateShopForm
        onCreated={() => router.push("/dashboard")}
        onCancel={() => router.push("/settings/shop")}
      />
    </div>
  );
}
