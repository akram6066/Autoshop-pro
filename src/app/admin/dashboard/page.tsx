import Link from "next/link";
import { adminDb } from "@/lib/admin/db";
import { requirePermissionPage } from "@/lib/admin/require-admin";
import { hasPermission } from "@/lib/admin/permissions";
import { resolveRange } from "@/lib/admin/dateRange";
import {
  annualRecurringRevenue,
  monthlyRecurringRevenue,
  percent,
  type PaidMixRow,
} from "@/lib/admin/revenue";
import {
  AdminPageWrapper,
  AdminPageHeader,
} from "@/app/admin/_components/AdminUI";
import {
  BarChart,
  ChartCard,
  DistributionBar,
  StatTile,
  type Point,
} from "@/app/admin/_components/charts";
import { DateRangeFilter } from "./_components/DateRangeFilter";
import { AdminRecentLogsCard } from "./_components/AdminRecentLogsCard";

export const metadata = { title: "Dashboard — Admin" };

interface Overview {
  range: { from: string; to: string; bucket: "day" | "month" };
  businesses: {
    total: number;
    active: number;
    suspended: number;
    deleted: number;
    newInRange: number;
    newThisMonth: number;
  };
  users: {
    total: number;
    newInRange: number;
    newThisMonth: number;
    active30d: number;
  };
  subscriptions: {
    active: number;
    trial: number;
    free: number;
    expired: number;
    cancelled: number;
    adminOverride: number;
    unbacked: number;
  };
  paidMix: PaidMixRow[];
  planDistribution: Array<{
    plan: string;
    display_name: string;
    count: number;
  }>;
  revenue: {
    total: number;
    inRange: number;
    pendingCount: number;
    pendingAmount: number;
    heldCount: number;
    failedInRange: number;
  };
  revenueByMonth: Array<{ month: string; amount: number; payments: number }>;
  businessGrowth: Array<{ bucket: string; count: number }>;
  userGrowth: Array<{ bucket: string; count: number }>;
  activityTrend: Array<{ bucket: string; count: number }>;
  trialFunnel: { started: number; converted: number };
  churn: { cancelled: number; expired: number };
  recent: {
    businesses: Array<{
      id: string;
      name: string;
      created_at: string;
      suspended_at: string | null;
    }>;
    users: Array<{
      id: string;
      full_name: string | null;
      email: string | null;
      created_at: string;
    }>;
    subscriptions: Array<{
      event_type: string;
      to_status: string | null;
      created_at: string;
      full_name: string | null;
    }>;
    payments: Array<{
      id: string;
      status: string;
      amount_kes: number;
      target_plan_name: string | null;
      created_at: string;
    }>;
    adminActions: Array<{
      action: string;
      target_type: string | null;
      severity: string;
      created_at: string;
      admin_role: string | null;
    }>;
    securityEvents: Array<{
      action: string;
      target_type: string | null;
      severity: string;
      created_at: string;
    }>;
  };
}

const kes = (n: number) => `KES ${new Intl.NumberFormat("en-KE").format(n)}`;

function bucketLabel(iso: string, bucket: "day" | "month"): string {
  const d = new Date(iso);
  return bucket === "month"
    ? d.toLocaleDateString("en-KE", {
        month: "short",
        year: "numeric",
        timeZone: "Africa/Nairobi",
      })
    : d.toLocaleDateString("en-KE", {
        day: "numeric",
        month: "short",
        timeZone: "Africa/Nairobi",
      });
}

const toPoints = (
  rows: Array<{ bucket: string; count: number }>,
  bucket: "day" | "month",
): Point[] =>
  rows.map((r) => ({ label: bucketLabel(r.bucket, bucket), value: r.count }));

const when = (iso: string) =>
  new Date(iso).toLocaleString("en-KE", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Africa/Nairobi",
  });

function RecentList({
  title,
  empty,
  children,
}: {
  title: string;
  empty: string;
  children: React.ReactNode[];
}) {
  return (
    <ChartCard title={title}>
      {children.length === 0 ? (
        <p style={{ fontSize: "0.875rem", color: "#64748b", margin: 0 }}>
          {empty}
        </p>
      ) : (
        <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
          {children.map((c, i) => (
            <li
              key={i}
              style={{
                padding: "7px 0",
                borderBottom: "1px solid #f1f5f9",
                fontSize: "0.8125rem",
              }}
            >
              {c}
            </li>
          ))}
        </ul>
      )}
    </ChartCard>
  );
}

const muted = { color: "#64748b" } as const;

export default async function AdminDashboard({
  searchParams,
}: {
  searchParams: Promise<{ range?: string; from?: string; to?: string }>;
}) {
  const admin = await requirePermissionPage("dashboard.view");
  const sp = await searchParams;
  const range = resolveRange(sp);
  const canSeeMoney = hasPermission(admin.role, "payments.view");
  const canSeeBilling = hasPermission(admin.role, "billing.view");
  const canSeeAudit = hasPermission(admin.role, "audit.view");
  const canSeeSystem = hasPermission(admin.role, "system.view");

  const db = adminDb();
  const [overviewRes, legacyRes] = await Promise.all([
    db.rpc("admin_dashboard_overview", {
      p_admin_id: admin.adminId,
      p_from: range.from.toISOString(),
      p_to: range.to.toISOString(),
    }),
    canSeeSystem
      ? db.rpc("admin_get_dashboard_stats", { p_admin_id: admin.adminId })
      : Promise.resolve({ data: null }),
  ]);

  if (overviewRes.error || !overviewRes.data) {
    return (
      <AdminPageWrapper>
        <AdminPageHeader title="Dashboard" description="Platform overview" />
        <p role="alert" style={{ color: "#dc2626" }}>
          The overview could not be loaded. Check that the latest database
          migrations are applied, then reload.
        </p>
      </AdminPageWrapper>
    );
  }

  const o = overviewRes.data as Overview;
  const legacy = legacyRes.data as {
    errors24h?: number;
    unreadInquiries?: number;
    recentLogs?: unknown[];
  } | null;
  const mrr = monthlyRecurringRevenue(o.paidMix);
  const trialRate = percent(o.trialFunnel.converted, o.trialFunnel.started);
  const dayInput = (d: Date) =>
    new Date(d.getTime() + 3 * 3_600_000).toISOString().slice(0, 10);
  const rangeLabel = `${when(range.from.toISOString())} to ${when(range.to.toISOString())}`;

  return (
    <AdminPageWrapper maxWidth={1280}>
      <AdminPageHeader
        title="Dashboard"
        description="Live platform overview, straight from the database."
      />
      <DateRangeFilter
        active={range}
        fromInput={dayInput(range.from)}
        toInput={dayInput(range.to)}
      />

      <div
        className="grid grid-cols-2 lg:grid-cols-4 gap-4"
        style={{ marginBottom: 16 }}
      >
        <StatTile
          label="Businesses"
          value={o.businesses.total}
          hint={`${o.businesses.active} active`}
        />
        <StatTile
          label="Suspended"
          value={o.businesses.suspended}
          tone={o.businesses.suspended > 0 ? "warning" : "default"}
          hint="can view, cannot change data"
        />
        <StatTile
          label="Users"
          value={o.users.total}
          hint={`${o.users.active30d} signed in (30 days)`}
        />
        <StatTile
          label="New this month"
          value={`${o.businesses.newThisMonth} / ${o.users.newThisMonth}`}
          hint="businesses / users"
        />
      </div>

      {canSeeBilling && (
        <div
          className="grid grid-cols-2 lg:grid-cols-5 gap-4"
          style={{ marginBottom: 16 }}
        >
          <StatTile
            label="Active subscriptions"
            value={o.subscriptions.active}
            hint={`${o.subscriptions.adminOverride} admin-granted${o.subscriptions.unbacked > 0 ? ` · ${o.subscriptions.unbacked} paid plan${o.subscriptions.unbacked === 1 ? "" : "s"} with no payment on record` : ""}`}
          />
          <StatTile label="Trial" value={o.subscriptions.trial} />
          <StatTile label="Free" value={o.subscriptions.free} />
          <StatTile label="Expired" value={o.subscriptions.expired} />
          <StatTile label="Cancelled" value={o.subscriptions.cancelled} />
        </div>
      )}

      {canSeeMoney && (
        <div
          className="grid grid-cols-2 lg:grid-cols-5 gap-4"
          style={{ marginBottom: 24 }}
        >
          <StatTile
            label="MRR"
            value={kes(mrr)}
            hint={
              o.subscriptions.unbacked > 0
                ? `only plans with a verified payment · ${o.subscriptions.unbacked} excluded`
                : "plans with a verified payment, per month"
            }
          />
          <StatTile
            label="ARR"
            value={kes(annualRecurringRevenue(o.paidMix))}
            hint="MRR x 12"
          />
          <StatTile
            label="Collected (all time)"
            value={kes(o.revenue.total)}
            hint="verified M-Pesa payments"
          />
          <StatTile label="Collected (range)" value={kes(o.revenue.inRange)} />
          <StatTile
            label="Pending payments"
            value={kes(o.revenue.pendingAmount)}
            tone={o.revenue.pendingCount > 0 ? "warning" : "default"}
            hint={`${o.revenue.pendingCount} awaiting confirmation · ${o.revenue.heldCount} held`}
          />
        </div>
      )}

      <p style={{ ...muted, fontSize: "0.75rem", margin: "0 0 10px" }}>
        Charts cover {rangeLabel}.
      </p>
      <div
        className="grid grid-cols-1 lg:grid-cols-2 gap-4"
        style={{ marginBottom: 24 }}
      >
        <ChartCard
          title="New businesses"
          subtitle={`${o.businesses.newInRange} in this range`}
        >
          <BarChart
            points={toPoints(o.businessGrowth, o.range.bucket)}
            color="#257de0"
          />
        </ChartCard>
        <ChartCard
          title="New users"
          subtitle={`${o.users.newInRange} in this range`}
        >
          <BarChart
            points={toPoints(o.userGrowth, o.range.bucket)}
            color="#257de0"
          />
        </ChartCard>
        <ChartCard
          title="Sales recorded on the platform"
          subtitle="Business activity trend"
        >
          <BarChart
            points={toPoints(o.activityTrend, o.range.bucket)}
            color="#00b894"
          />
        </ChartCard>
        {canSeeMoney && (
          <ChartCard
            title="Revenue by month"
            subtitle="Verified M-Pesa payments, last 12 months"
          >
            <BarChart
              points={o.revenueByMonth.map((r) => ({
                label: r.month,
                value: r.amount,
              }))}
              color="#257de0"
              valueFormat={(v) => kes(v)}
            />
          </ChartCard>
        )}
        {canSeeBilling && (
          <ChartCard title="Subscriptions by plan">
            <DistributionBar
              items={o.planDistribution.map((p) => ({
                label: p.display_name,
                value: p.count,
              }))}
            />
          </ChartCard>
        )}
        {canSeeBilling && (
          <ChartCard title="Trials and churn" subtitle="For the selected range">
            <dl
              style={{
                margin: 0,
                display: "grid",
                gridTemplateColumns: "1fr auto",
                rowGap: 8,
                fontSize: "0.875rem",
              }}
            >
              <dt style={muted}>Trials started</dt>
              <dd style={{ margin: 0, fontWeight: 600 }}>
                {o.trialFunnel.started}
              </dd>
              <dt style={muted}>Of those, now paying</dt>
              <dd style={{ margin: 0, fontWeight: 600 }}>
                {o.trialFunnel.converted}
              </dd>
              <dt style={muted}>Trial-to-paid conversion</dt>
              <dd style={{ margin: 0, fontWeight: 600 }}>
                {trialRate === null
                  ? "n/a (no trials started)"
                  : `${trialRate}%`}
              </dd>
              <dt style={muted}>Cancellations</dt>
              <dd style={{ margin: 0, fontWeight: 600 }}>
                {o.churn.cancelled}
              </dd>
              <dt style={muted}>Expirations</dt>
              <dd style={{ margin: 0, fontWeight: 600 }}>{o.churn.expired}</dd>
              {canSeeMoney && (
                <>
                  <dt style={muted}>Failed or cancelled payments</dt>
                  <dd style={{ margin: 0, fontWeight: 600 }}>
                    {o.revenue.failedInRange}
                  </dd>
                </>
              )}
            </dl>
          </ChartCard>
        )}
      </div>

      <h2 style={{ fontSize: "1rem", fontWeight: 700, margin: "0 0 12px" }}>
        Recent activity
      </h2>
      <div
        className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4"
        style={{ marginBottom: 24 }}
      >
        <RecentList title="New businesses" empty="No businesses yet.">
          {o.recent.businesses.map((b) => (
            <Link
              key={b.id}
              href={`/admin/shops/${b.id}`}
              style={{ color: "#0f172a", textDecoration: "none" }}
            >
              <strong>{b.name}</strong>{" "}
              <span style={muted}>· {when(b.created_at)}</span>
              {b.suspended_at && (
                <span style={{ color: "#a16207" }}> · suspended</span>
              )}
            </Link>
          ))}
        </RecentList>
        <RecentList title="New users" empty="No users yet.">
          {o.recent.users.map((u) => (
            <span key={u.id}>
              <strong>{u.full_name || u.email || "Unnamed"}</strong>{" "}
              <span style={muted}>· {when(u.created_at)}</span>
            </span>
          ))}
        </RecentList>
        {canSeeBilling && (
          <RecentList
            title="Subscription events"
            empty="No subscription events yet."
          >
            {o.recent.subscriptions.map((s, i) => (
              <span key={i}>
                <strong>{s.event_type.replace(/_/g, " ")}</strong>{" "}
                {s.full_name ? `· ${s.full_name}` : ""}{" "}
                <span style={muted}>· {when(s.created_at)}</span>
              </span>
            ))}
          </RecentList>
        )}
        {canSeeMoney && (
          <RecentList title="Payments" empty="No payments yet.">
            {o.recent.payments.map((p) => (
              <span key={p.id}>
                <strong>{kes(p.amount_kes)}</strong> · {p.status}
                {p.target_plan_name ? ` · ${p.target_plan_name}` : ""}{" "}
                <span style={muted}>· {when(p.created_at)}</span>
              </span>
            ))}
          </RecentList>
        )}
        {canSeeAudit && (
          <RecentList
            title="Admin actions"
            empty="No admin actions recorded yet."
          >
            {o.recent.adminActions.map((a, i) => (
              <span key={i}>
                <strong>{a.action}</strong>{" "}
                <span style={muted}>
                  · {a.admin_role ?? "admin"} · {when(a.created_at)}
                </span>
              </span>
            ))}
          </RecentList>
        )}
        {canSeeAudit && (
          <RecentList
            title="Security events"
            empty="No warnings or critical actions recorded."
          >
            {o.recent.securityEvents.map((a, i) => (
              <span key={i}>
                <strong
                  style={{
                    color: a.severity === "critical" ? "#b91c1c" : "#a16207",
                  }}
                >
                  {a.severity}
                </strong>{" "}
                · {a.action} <span style={muted}>· {when(a.created_at)}</span>
              </span>
            ))}
          </RecentList>
        )}
      </div>

      {canSeeSystem && legacy && (
        <>
          <p style={{ ...muted, fontSize: "0.8125rem", margin: "0 0 10px" }}>
            {legacy.errors24h ?? 0} errors in the last 24 hours ·{" "}
            {legacy.unreadInquiries ?? 0} unread inquiries
          </p>
          <AdminRecentLogsCard logs={(legacy.recentLogs as unknown[]) ?? []} />
        </>
      )}
    </AdminPageWrapper>
  );
}
