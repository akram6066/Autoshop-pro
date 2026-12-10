import Link from "next/link";
import { notFound } from "next/navigation";
import { z } from "zod";
import { adminDb } from "@/lib/admin/db";
import { requirePermissionPage } from "@/lib/admin/require-admin";
import {
  ADMIN_ROLE_LABELS,
  hasPermission,
  type AdminRole,
} from "@/lib/admin/permissions";
import { AdminPageWrapper } from "@/app/admin/_components/AdminUI";
import { ChartCard } from "@/app/admin/_components/charts";
import { SuspendUserButton } from "../_components/SuspendUserButton";
import { AdminRoleButton } from "../_components/AdminRoleButton";

export const metadata = { title: "User — Admin" };

interface Profile {
  user: {
    id: string;
    email: string | null;
    fullName: string | null;
    registeredAt: string;
    lastSignInAt: string | null;
    emailConfirmed: boolean;
    suspended: boolean;
  };
  adminRole: {
    role: AdminRole;
    grantedAt: string;
    grantedBy: string | null;
  } | null;
  businesses: Array<{
    id: string;
    name: string;
    role: string;
    joined_at: string;
    plan: string;
    deleted_at: string | null;
    suspended_at: string | null;
    billed_to_user: boolean;
  }>;
  subscription: {
    status: string;
    plan: string | null;
    periodEnd: string | null;
    trialEndsAt: string | null;
  } | null;
  history: Array<{
    action: string;
    reason: string | null;
    severity: string;
    admin_role: string | null;
    created_at: string;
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

export default async function UserProfilePage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const admin = await requirePermissionPage("users.view");
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) notFound();

  const { data, error } = await adminDb().rpc("admin_user_profile", {
    p_admin_id: admin.adminId,
    p_user_id: id,
  });
  if (error?.code === "P0002") notFound();
  if (error || !data) {
    return (
      <AdminPageWrapper>
        <p role="alert" style={{ color: "#dc2626" }}>
          This user could not be loaded. Reload and try again.
        </p>
      </AdminPageWrapper>
    );
  }
  const p = data as Profile;
  const isSelf = p.user.id === admin.adminId;
  const name = p.user.fullName || p.user.email || "Unnamed user";
  const canSuspend =
    hasPermission(admin.role, "users.manage") && !isSelf && !p.adminRole;
  const canRoles = hasPermission(admin.role, "admins.manage");

  return (
    <AdminPageWrapper maxWidth={1100}>
      <Link href="/admin/users" style={{ fontSize: "0.8125rem", ...muted }}>
        ← All users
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
            {name}
          </h1>
          <p style={{ ...muted, fontSize: "0.875rem", margin: "2px 0 0" }}>
            {p.user.email ?? "No email"} ·{" "}
            {p.user.suspended ? "Suspended" : "Active"} ·{" "}
            {p.adminRole
              ? ADMIN_ROLE_LABELS[p.adminRole.role]
              : "Customer account"}
          </p>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {canSuspend && (
            <SuspendUserButton
              userId={p.user.id}
              userName={name}
              suspended={p.user.suspended}
            />
          )}
          {canRoles && (
            <AdminRoleButton
              userId={p.user.id}
              userName={name}
              currentRole={p.adminRole?.role ?? null}
              isSelf={isSelf}
            />
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <ChartCard title="Account">
          <Rows
            empty=""
            items={[
              <span key="r">
                <strong>Registered:</strong> {when(p.user.registeredAt)}
              </span>,
              <span key="l">
                <strong>Last sign-in:</strong> {when(p.user.lastSignInAt)}
              </span>,
              <span key="e">
                <strong>Email confirmed:</strong>{" "}
                {p.user.emailConfirmed ? "Yes" : "No"}
              </span>,
              <span key="s">
                <strong>Status:</strong>{" "}
                {p.user.suspended ? "Suspended (cannot sign in)" : "Active"}
              </span>,
              ...(p.adminRole
                ? [
                    <span key="a">
                      <strong>Platform role:</strong>{" "}
                      {ADMIN_ROLE_LABELS[p.adminRole.role]}{" "}
                      <span style={muted}>
                        · since {when(p.adminRole.grantedAt)}
                      </span>
                    </span>,
                  ]
                : []),
            ]}
          />
        </ChartCard>
        <ChartCard title="Subscription" subtitle="The account's own plan">
          {p.subscription ? (
            <p style={{ fontSize: "0.875rem", margin: 0 }}>
              <strong>{p.subscription.plan ?? "Unknown"}</strong> ·{" "}
              {p.subscription.status}
              <br />
              <span style={muted}>
                {p.subscription.periodEnd
                  ? `Ends ${when(p.subscription.periodEnd)}`
                  : p.subscription.trialEndsAt
                    ? `Trial ends ${when(p.subscription.trialEndsAt)}`
                    : "No end date"}
              </span>
            </p>
          ) : (
            <p style={{ ...muted, margin: 0, fontSize: "0.875rem" }}>
              No subscription.
            </p>
          )}
        </ChartCard>
        <ChartCard
          title="Businesses"
          subtitle={`${p.businesses.length} associated`}
        >
          <Rows
            empty="Not a member of any business."
            items={p.businesses.map((b) => (
              <span key={b.id}>
                {hasPermission(admin.role, "businesses.view") ? (
                  <Link href={`/admin/shops/${b.id}`}>
                    <strong>{b.name}</strong>
                  </Link>
                ) : (
                  <strong>{b.name}</strong>
                )}{" "}
                · {b.role}
                {b.billed_to_user ? " · billed to this user" : ""}
                {b.deleted_at
                  ? " · in trash"
                  : b.suspended_at
                    ? " · suspended"
                    : ""}
                <span style={muted}>
                  {" "}
                  · {b.plan} · joined {when(b.joined_at)}
                </span>
              </span>
            ))}
          />
        </ChartCard>
        {hasPermission(admin.role, "audit.view") && (
          <ChartCard title="Admin actions on this account">
            <Rows
              empty="No admin actions recorded."
              items={p.history.map((h, i) => (
                <span key={i}>
                  <strong>{h.action}</strong>
                  {h.reason ? ` · “${h.reason}”` : ""}{" "}
                  <span style={muted}>
                    · {h.admin_role ?? "admin"} · {when(h.created_at)}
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
