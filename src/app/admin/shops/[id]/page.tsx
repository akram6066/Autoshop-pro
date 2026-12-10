import Link from "next/link";
import { notFound } from "next/navigation";
import { z } from "zod";
import { adminDb } from "@/lib/admin/db";
import { requirePermissionPage } from "@/lib/admin/require-admin";
import { hasPermission } from "@/lib/admin/permissions";
import { AdminPageWrapper } from "@/app/admin/_components/AdminUI";
import { ChartCard, StatTile } from "@/app/admin/_components/charts";
import { SuspendBusinessButton } from "../_components/SuspendBusinessButton";
import { BusinessActions } from "../_components/BusinessActions";

export const metadata = { title: "Business — Admin" };

interface Overview {
  shop: {
    id: string;
    name: string;
    address: string | null;
    plan: string;
    createdAt: string;
    deletedAt: string | null;
    suspendedAt: string | null;
    suspendedReason: string | null;
  };
  owner: {
    id: string | null;
    name: string | null;
    email: string | null;
    lastSignInAt: string | null;
    banned: boolean;
  } | null;
  subscription: {
    status: string;
    plan: string;
    planName: string;
    priceKes: number;
    billingCycle: string;
    currentPeriodEnd: string | null;
    trialEndsAt: string | null;
    adminOverride: boolean;
  } | null;
  counts: {
    members: number;
    staff: number;
    locations: number;
    products: number;
    customers: number;
    salesTotal: number;
    sales30d: number;
  };
  lastActivityAt: string | null;
  contact: { email: string | null; billingPhone: string | null };
  categories: Array<{ category: string; products: number }>;
  inventory: { productLines: number; unitsInStock: number };
  records: {
    products: number;
    sales: number;
    saleItems: number;
    stockMovements: number;
    customers: number;
  };
  recentLogins: Array<{
    user_id: string;
    full_name: string | null;
    email: string | null;
    role: string;
    last_sign_in_at: string;
  }>;
  members: Array<{
    user_id: string;
    role: string;
    full_name: string | null;
    email: string | null;
    last_sign_in_at: string | null;
    banned: boolean;
  }>;
  recentSales: Array<{
    id: string;
    total_amount: number;
    status: string;
    created_at: string;
  }>;
  recentMovements: Array<{
    id: string;
    type: string;
    reason: string | null;
    created_at: string;
  }>;
  payments: Array<{
    id: string;
    status: string;
    amount_kes: number;
    target_plan_name: string | null;
    billing_cycle: string | null;
    receipt: string | null;
    created_at: string;
  }>;
  subscriptionHistory: Array<{
    event_type: string;
    from_status: string | null;
    to_status: string | null;
    actor_type: string | null;
    created_at: string;
  }>;
  adminHistory: Array<{
    action: string;
    reason: string | null;
    severity: string;
    created_at: string;
    admin_role: string | null;
  }>;
}

const when = (iso: string | null) =>
  iso
    ? new Date(iso).toLocaleString("en-KE", {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: "Africa/Nairobi",
      })
    : "Never";
const kes = (n: number) => `KES ${new Intl.NumberFormat("en-KE").format(n)}`;
const muted = { color: "#64748b" } as const;

function Rows({ empty, items }: { empty: string; items: React.ReactNode[] }) {
  if (items.length === 0)
    return <p style={{ ...muted, fontSize: "0.875rem", margin: 0 }}>{empty}</p>;
  return (
    <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
      {items.map((c, i) => (
        <li
          key={i}
          style={{
            padding: "6px 0",
            borderBottom: "1px solid #f1f5f9",
            fontSize: "0.8125rem",
          }}
        >
          {c}
        </li>
      ))}
    </ul>
  );
}

export default async function BusinessDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const admin = await requirePermissionPage("businesses.view");
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) notFound();

  const { data, error } = await adminDb().rpc("admin_business_overview", {
    p_admin_id: admin.adminId,
    p_shop_id: id,
  });
  if (error?.code === "P0002") notFound();
  if (error || !data) {
    return (
      <AdminPageWrapper>
        <p role="alert" style={{ color: "#dc2626" }}>
          This business could not be loaded. Reload and try again.
        </p>
      </AdminPageWrapper>
    );
  }
  const o = data as Overview;
  const canManage = hasPermission(admin.role, "businesses.manage");
  const canPay = hasPermission(admin.role, "payments.view");
  const canBill = hasPermission(admin.role, "billing.view");
  const canAudit = hasPermission(admin.role, "audit.view");
  const { data: planRows } = await adminDb()
    .from("subscription_plans")
    .select("name, display_name")
    .order("price_kes", { ascending: true });
  const plans = (
    (planRows ?? []) as Array<{ name: string; display_name: string }>
  ).map((p) => ({ name: p.name, label: p.display_name }));
  const status = o.shop.deletedAt
    ? "In trash"
    : o.shop.suspendedAt
      ? "Suspended"
      : "Active";

  return (
    <AdminPageWrapper maxWidth={1180}>
      <Link href="/admin/shops" style={{ fontSize: "0.8125rem", ...muted }}>
        ← All businesses
      </Link>
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          justifyContent: "space-between",
          gap: 12,
          alignItems: "center",
          margin: "8px 0 16px",
        }}
      >
        <div>
          <h1 style={{ fontSize: "1.5rem", fontWeight: 700, margin: 0 }}>
            {o.shop.name}
          </h1>
          <p style={{ ...muted, fontSize: "0.875rem", margin: "2px 0 0" }}>
            {status} · registered {when(o.shop.createdAt)}
            {o.shop.address ? ` · ${o.shop.address}` : ""}
          </p>
          {o.shop.suspendedAt && (
            <p
              style={{
                color: "#92400e",
                fontSize: "0.8125rem",
                margin: "4px 0 0",
              }}
            >
              Suspended {when(o.shop.suspendedAt)}: {o.shop.suspendedReason}
            </p>
          )}
        </div>
        {canManage && !o.shop.deletedAt && (
          <SuspendBusinessButton
            shopId={o.shop.id}
            shopName={o.shop.name}
            suspended={!!o.shop.suspendedAt}
          />
        )}
      </div>
      <div style={{ marginBottom: 16 }}>
        <BusinessActions
          shopId={o.shop.id}
          shopName={o.shop.name}
          inTrash={!!o.shop.deletedAt}
          onTrial={o.subscription?.status === "trial"}
          plans={plans}
          currentPlan={o.subscription?.plan ?? null}
          canManage={canManage}
          canBill={hasPermission(admin.role, "billing.manage")}
          ownerEmail={o.owner?.email ?? null}
        />
      </div>

      <div
        className="grid grid-cols-2 lg:grid-cols-4 gap-4"
        style={{ marginBottom: 16 }}
      >
        <StatTile
          label="Plan"
          value={o.subscription?.planName ?? "Unknown"}
          hint={
            o.subscription
              ? `${o.subscription.status}${o.subscription.adminOverride ? " · admin-granted" : ""}`
              : undefined
          }
        />
        <StatTile
          label="Plan ends"
          value={when(
            o.subscription?.currentPeriodEnd ??
              o.subscription?.trialEndsAt ??
              null,
          ).replace("Never", "n/a")}
        />
        <StatTile
          label="Members"
          value={o.counts.members}
          hint={`${o.counts.staff} staff`}
        />
        <StatTile
          label="Last activity"
          value={when(o.lastActivityAt).replace("Never", "None yet")}
        />
        <StatTile label="Locations" value={o.counts.locations} />
        <StatTile label="Products" value={o.counts.products} />
        <StatTile label="Customers" value={o.counts.customers} />
        <StatTile
          label="Sales"
          value={o.counts.salesTotal}
          hint={`${o.counts.sales30d} in the last 30 days`}
        />
        <StatTile
          label="Units in stock"
          value={new Intl.NumberFormat("en-KE").format(
            o.inventory.unitsInStock,
          )}
          hint={`${o.inventory.productLines} product lines`}
        />
        <StatTile
          label="Employees"
          value={o.counts.staff}
          hint="staff members, excluding owners"
        />
      </div>

      <div id="activity" className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <ChartCard title="Owner">
          {o.owner?.id ? (
            <p style={{ fontSize: "0.875rem", margin: 0 }}>
              <strong>{o.owner.name || "Unnamed"}</strong> · {o.owner.email}
              <br />
              <span style={muted}>
                Last sign-in {when(o.owner.lastSignInAt)}
                {o.owner.banned ? " · account suspended" : ""}
              </span>
            </p>
          ) : (
            <p style={{ ...muted, margin: 0, fontSize: "0.875rem" }}>
              No owner found.
            </p>
          )}
        </ChartCard>
        <ChartCard title="Business information">
          <Rows
            empty=""
            items={[
              <span key="t">
                <strong>Type:</strong>{" "}
                {o.categories.length
                  ? `Sells ${o.categories.map((c) => c.category).join(", ")}`
                  : "Not recorded (no product categories yet)"}
              </span>,
              <span key="e">
                <strong>Contact:</strong> {o.contact.email ?? "No email"}
                {o.contact.billingPhone
                  ? ` · ${o.contact.billingPhone}`
                  : " · no phone on file"}
              </span>,
              <span key="r">
                <strong>Registered:</strong> {when(o.shop.createdAt)}
              </span>,
              <span key="s">
                <strong>Status:</strong> {status}
              </span>,
              <span key="p">
                <strong>Subscription:</strong>{" "}
                {o.subscription
                  ? `${o.subscription.planName} (${o.subscription.status}) · ${o.subscription.currentPeriodEnd ? "ends " + when(o.subscription.currentPeriodEnd) : o.subscription.trialEndsAt ? "trial ends " + when(o.subscription.trialEndsAt) : "no end date"}`
                  : "None"}
              </span>,
            ]}
          />
        </ChartCard>
        <ChartCard
          title="Records stored"
          subtitle="Rows held for this business. Storage in bytes is not tracked per business."
        >
          <Rows
            empty=""
            items={[
              <span key="a">
                Products: <strong>{o.records.products}</strong>
              </span>,
              <span key="b">
                Sales: <strong>{o.records.sales}</strong> · sale lines:{" "}
                <strong>{o.records.saleItems}</strong>
              </span>,
              <span key="c">
                Stock movements: <strong>{o.records.stockMovements}</strong>
              </span>,
              <span key="d">
                Customers: <strong>{o.records.customers}</strong>
              </span>,
            ]}
          />
        </ChartCard>
        <ChartCard
          title="Recent sign-ins"
          subtitle="Each member's latest sign-in (the auth system keeps only the latest)"
        >
          <Rows
            empty="No member has signed in yet."
            items={o.recentLogins.map((l) => (
              <span key={l.user_id}>
                <strong>{l.full_name || l.email || "Unnamed"}</strong> ·{" "}
                {l.role} <span style={muted}>· {when(l.last_sign_in_at)}</span>
              </span>
            ))}
          />
        </ChartCard>
        <ChartCard title="Members" subtitle="Up to 50 shown">
          <Rows
            empty="No members."
            items={o.members.map((m) => (
              <span key={m.user_id}>
                <strong>{m.full_name || m.email || "Unnamed"}</strong> ·{" "}
                {m.role}
                {m.banned ? " · suspended" : ""}{" "}
                <span style={muted}>
                  · last sign-in {when(m.last_sign_in_at)}
                </span>
              </span>
            ))}
          />
        </ChartCard>
        <ChartCard title="Recent sales">
          <Rows
            empty="No sales yet."
            items={o.recentSales.map((s) => (
              <span key={s.id}>
                <strong>{kes(s.total_amount)}</strong> · {s.status}{" "}
                <span style={muted}>· {when(s.created_at)}</span>
              </span>
            ))}
          />
        </ChartCard>
        <ChartCard title="Recent stock movements">
          <Rows
            empty="No stock movements yet."
            items={o.recentMovements.map((m) => (
              <span key={m.id}>
                <strong>{m.type}</strong>
                {m.reason ? ` · ${m.reason}` : ""}{" "}
                <span style={muted}>· {when(m.created_at)}</span>
              </span>
            ))}
          />
        </ChartCard>
        {canBill && (
          <ChartCard title="Subscription history">
            <Rows
              empty="No subscription events."
              items={o.subscriptionHistory.map((e, i) => (
                <span key={i}>
                  <strong>{e.event_type.replace(/_/g, " ")}</strong>
                  {e.to_status ? ` → ${e.to_status}` : ""}{" "}
                  <span style={muted}>· {when(e.created_at)}</span>
                </span>
              ))}
            />
          </ChartCard>
        )}
        {canPay && (
          <ChartCard title="Payment history" subtitle="Billed to the owner">
            <Rows
              empty="No payments."
              items={o.payments.map((p) => (
                <span key={p.id}>
                  <strong>{kes(p.amount_kes)}</strong> · {p.status}
                  {p.receipt ? ` · ${p.receipt}` : ""}{" "}
                  <span style={muted}>· {when(p.created_at)}</span>
                </span>
              ))}
            />
          </ChartCard>
        )}
        {canAudit && (
          <ChartCard title="Admin actions on this business">
            <Rows
              empty="No admin actions recorded."
              items={o.adminHistory.map((a, i) => (
                <span key={i}>
                  <strong>{a.action}</strong>
                  {a.reason ? ` · “${a.reason}”` : ""}{" "}
                  <span style={muted}>
                    · {a.admin_role ?? "admin"} · {when(a.created_at)}
                  </span>
                </span>
              ))}
            />
          </ChartCard>
        )}
      </div>
    </AdminPageWrapper>
  );
}
