import { redirect } from "next/navigation";
import Image from "next/image";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import { adminDb } from "@/lib/admin/db";
import { SELF_SERVICE_PLANS } from "@/lib/plans";
import { PlanCards } from "./_components/PlanCards";

export const metadata = { title: "Choose your plan — Kazivida" };

export default async function ChoosePlanPage({
  searchParams,
}: {
  searchParams: Promise<{ plan?: string; interval?: string }>;
}) {
  const { plan: planParam, interval: intervalParam } = await searchParams;
  const supabase = await createServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  const db = adminDb();
  const [{ data: plans }, { data: trialSetting }] = await Promise.all([
    db
      .from("subscription_plans")
      .select(
        "name, display_name, price_kes, annual_discount_pct, max_shops, max_products_per_shop, max_staff_per_shop, max_sales_per_month",
      )
      .eq("is_active", true)
      .in("name", [...SELF_SERVICE_PLANS])
      .order("price_kes"),
    db
      .from("app_settings")
      .select("value")
      .eq("key", "trial")
      .single<{ value: { enabled: boolean; days: number } }>(),
  ]);

  const trialEnabled = trialSetting?.value?.enabled ?? true;
  const trialDays = trialSetting?.value?.days ?? 30;

  return (
    <div
      style={{
        minHeight: "100vh",
        background: "var(--color-surface-1)",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        padding: "48px 24px",
      }}
    >
      <div style={{ marginBottom: 40 }}>
        <Image
          src="/logo.svg"
          alt="Kazivida"
          width={218}
          height={48}
          className="h-9 w-auto dark:hidden"
          priority
        />
        <Image
          src="/logo-dark.svg"
          alt="Kazivida"
          width={218}
          height={48}
          className="h-9 w-auto hidden dark:block"
          priority
        />
      </div>

      <PlanCards
        plans={plans ?? []}
        trialEnabled={trialEnabled}
        trialDays={trialDays}
        initialPlan={planParam}
        initialInterval={intervalParam}
      />
    </div>
  );
}
