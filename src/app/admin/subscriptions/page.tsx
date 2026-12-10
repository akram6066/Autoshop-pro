import { adminDb } from "@/lib/admin/db";
import { requirePermissionPage } from "@/lib/admin/require-admin";
import {
  AdminPageHeader,
  AdminPageWrapper,
  AdminPagination,
  parseAdminPage,
} from "@/app/admin/_components/AdminUI";
import { SubStatusBadges } from "./_components/SubStatusBadges";
import {
  PlanConfigSection,
  type PlanRow,
} from "./_components/PlanConfigSection";
import { SubsTable, type SubRow } from "./_components/SubsTable";
import { BillingActivitySection } from "./_components/BillingActivitySection";

interface PageProps {
  searchParams: Promise<{ page?: string }>;
}

const PAGE_SIZE = 25;

export default async function AdminSubscriptionsPage({
  searchParams,
}: PageProps) {
  const admin = await requirePermissionPage("billing.view");
  const { page } = await searchParams;
  const pageNum = parseAdminPage(page);

  const db = adminDb();
  const [rpcRes, plansRes] = await Promise.all([
    db.rpc("admin_list_subscriptions", {
      p_admin_id: admin.adminId,
      p_page: pageNum,
      p_page_size: PAGE_SIZE,
    }),
    db
      .from("subscription_plans")
      .select("*")
      .neq("name", "free")
      .order("price_kes"),
  ]);

  const plans = (plansRes.data ?? []) as PlanRow[];
  let subs: SubRow[] = [];
  let total = 0;
  let counts: Record<string, number> = {};
  const profileMap = new Map<string, string>();
  const emailMap = new Map<string, string>();

  if (!rpcRes.error && rpcRes.data) {
    const payload = rpcRes.data as {
      total?: number;
      counts?: Record<string, number>;
      rows?: Array<SubRow & { user_name?: string; user_email?: string }>;
    };
    total = payload.total ?? 0;
    counts = payload.counts ?? {};
    subs = payload.rows ?? [];
    for (const r of payload.rows ?? []) {
      if (r.user_name) profileMap.set(r.user_id, r.user_name);
      if (r.user_email) emailMap.set(r.user_id, r.user_email);
    }
  } else {
    // Paginated PostgREST fallback (limits .in() to <= 25 UUIDs)
    const from = (pageNum - 1) * PAGE_SIZE;
    const to = from + PAGE_SIZE - 1;

    const [subsRes, allStatusesRes] = await Promise.all([
      db
        .from("subscriptions")
        .select(
          `id, user_id, status, trial_ends_at, current_period_end,
           is_admin_override, notes, created_at,
           subscription_plans!subscriptions_plan_id_fkey ( display_name, price_kes )`,
          { count: "exact" },
        )
        .order("created_at", { ascending: false })
        .range(from, to),
      db.from("subscriptions").select("status"),
    ]);

    subs = (subsRes.data ?? []) as unknown as SubRow[];
    total = subsRes.count ?? subs.length;
    counts = (allStatusesRes.data ?? []).reduce<Record<string, number>>(
      (acc, s) => {
        const st = String((s as { status: string }).status);
        acc[st] = (acc[st] ?? 0) + 1;
        return acc;
      },
      {},
    );

    const userIds = [...new Set(subs.map((s) => s.user_id).filter(Boolean))];
    if (userIds.length > 0) {
      const { data: profiles } = await db
        .from("profiles")
        .select("id, full_name")
        .in("id", userIds);
      (profiles ?? []).forEach((p) => {
        profileMap.set(p.id as string, (p.full_name ?? "Unknown") as string);
      });
    }
    // Only the users on this page (at most PAGE_SIZE lookups), not the whole user list.
    const lookups = await Promise.all(
      userIds.map((id) => db.auth.admin.getUserById(id)),
    );
    lookups.forEach((res, i) => {
      emailMap.set(userIds[i], res.data?.user?.email ?? "—");
    });
  }

  const totalPages = Math.ceil(total / PAGE_SIZE);
  const paidPlans = plans
    .filter((p) => p.price_kes > 0)
    .map((p) => ({
      name: p.name,
      display_name: p.display_name,
      price_kes: p.price_kes,
    }));

  return (
    <AdminPageWrapper>
      <AdminPageHeader
        title="Subscriptions"
        description="Manage user plans, grant free access, and configure pricing."
      />
      <SubStatusBadges counts={counts} />
      <PlanConfigSection plans={plans} />
      <BillingActivitySection />
      <SubsTable
        subs={subs}
        profileMap={profileMap}
        emailMap={emailMap}
        paidPlans={paidPlans}
      />
      <AdminPagination
        current={pageNum}
        total={totalPages}
        hrefFn={(p) => `?page=${p}`}
      />
    </AdminPageWrapper>
  );
}
