import { adminDb } from "@/lib/admin/db";
import { requirePermissionPage } from "@/lib/admin/require-admin";
import {
  AdminPageHeader,
  AdminPageWrapper,
} from "@/app/admin/_components/AdminUI";
import { TrialSettingsCard } from "./_components/TrialSettingsCard";
import { BillingSettingsCard } from "./_components/BillingSettingsCard";

export const metadata = { title: "Settings — Admin" };

export default async function AdminSettingsPage() {
  await requirePermissionPage("settings.view");
  const { data } = await adminDb()
    .from("app_settings")
    .select("value, updated_at")
    .eq("key", "trial")
    .single<{
      value: { enabled: boolean; days: number };
      updated_at: string;
    }>();

  const enabled = data?.value?.enabled ?? true;
  const days = data?.value?.days ?? 30;
  const updatedAt = data?.updated_at ?? null;

  const { data: billing } = await adminDb()
    .from("app_settings")
    .select("value")
    .eq("key", "billing")
    .maybeSingle<{ value: { grace_days?: number } }>();
  // Default matches the database (_billing_grace): 3 days.
  const graceDays = billing?.value?.grace_days ?? 3;

  return (
    <AdminPageWrapper maxWidth={720}>
      <AdminPageHeader
        title="Settings"
        description="Control app-wide behaviour for new shop signups."
      />
      <TrialSettingsCard
        initialEnabled={enabled}
        initialDays={days}
        updatedAt={updatedAt}
      />
      <BillingSettingsCard initialGraceDays={graceDays} />
    </AdminPageWrapper>
  );
}
